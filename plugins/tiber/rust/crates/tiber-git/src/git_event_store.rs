//! EventCore adapter whose transaction boundary is a confirmed Git ref.
//!
//! `eventcore-fs` is a disposable staging engine, not the authority. An append
//! succeeds only after one signed candidate commit containing the immutable
//! transaction is confirmed on its selected semantic authority ref. A conclusive concurrent
//! advance is translated to EventCore's version conflict so pure command logic
//! may rerun with invocation-stable IDs and timestamps. An ambiguous push never
//! reruns domain logic: the exact candidate is retained under Git's common
//! directory and all mutations fail closed until `tiber sync` establishes
//! whether that candidate was published. Repositories without `origin` use a
//! local compare-and-swap on the same ref as their commit boundary.
//!
//! Reads rebuild their disposable file store from the authoritative ref. With
//! an origin they fetch before each operation and fail rather than serving a
//! stale cache. An absent ref is the empty EventStore required by the reusable
//! EventCore backend contract; application-level read commands may still call
//! that state "uninitialized".

use eventcore_fs::{FileEventStore, FsConfig, FsEventStoreError};
use eventcore_types::{
    CommandStateSnapshot, CommandStateSnapshotId, Event, EventFilter, EventPage, EventReader,
    EventStore, EventStoreError, EventStream, EventStreamSlice, Operation, StreamId,
    StreamPosition, StreamVersion, StreamWrites,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;
use tempfile::TempDir;
use tokio::sync::Mutex;
use uuid::Uuid;
use wait_timeout::ChildExt;

/// The default authoritative ref used for every new Tiber event stream.
pub const TIBER_BRANCH: &str = "tiber";
#[cfg(test)]
const REMOTE_REF: &str = "refs/remotes/origin/tiber";
const REMOTE_HEAD: &str = "refs/heads/tiber";
const STORE_DIRECTORY: &str = "eventstore";
const PUBLICATION_RETRIES: usize = 3;
// Loading a new disposable stage can briefly contend with another writer's
// ref update.  This remains deliberately bounded, but is independent from
// publication retries: retrying a read does not replay a domain command.
const STAGE_LOAD_RETRIES: usize = 8;
const GIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const PENDING_VERSION: u32 = 1;
const FALLBACK_GIT_NAME: &str = "Tiber Event Store";
const FALLBACK_GIT_EMAIL: &str = "tiber-event-store@localhost.invalid";

/// A closed set of independent Git authorities supported by this EventCore
/// adapter.  Keeping this an enum rather than accepting ref names from a
/// caller prevents an MCP request from selecting an arbitrary Git ref.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GitEventStoreAuthority {
    Tiber,
    DevelopmentWorkflow,
    PluginAdvisoryFinalReview,
}

#[derive(Clone, Copy, Debug)]
struct AuthorityConfig {
    local_ref: &'static str,
    remote: Option<RemoteAuthorityConfig>,
    state_directory: &'static str,
    commit_message: &'static str,
}

#[derive(Clone, Copy, Debug)]
struct RemoteAuthorityConfig {
    tracking_ref: &'static str,
    head: &'static str,
}

impl GitEventStoreAuthority {
    fn config(self) -> AuthorityConfig {
        match self {
            Self::Tiber => AuthorityConfig {
                local_ref: REMOTE_HEAD,
                remote: Some(RemoteAuthorityConfig {
                    tracking_ref: "refs/remotes/origin/tiber",
                    head: REMOTE_HEAD,
                }),
                state_directory: "tiber",
                commit_message: "tiber event transaction",
            },
            Self::DevelopmentWorkflow => AuthorityConfig {
                local_ref: "refs/heads/development-workflow",
                remote: Some(RemoteAuthorityConfig {
                    tracking_ref: "refs/remotes/origin/development-workflow",
                    head: "refs/heads/development-workflow",
                }),
                state_directory: "development-workflow",
                commit_message: "development workflow event transaction",
            },
            Self::PluginAdvisoryFinalReview => AuthorityConfig {
                local_ref: "refs/tiber/plugin-advisory-final-review",
                remote: None,
                state_directory: "plugin-advisory-final-review",
                commit_message: "plugin advisory final review event transaction",
            },
        }
    }
}

/// Failure to open or refresh the Git-backed store.
#[derive(Debug, thiserror::Error)]
pub enum GitEventStoreOpenError {
    #[error(transparent)]
    FileStore(#[from] FsEventStoreError),
    #[error("Git event store operation failed: {0}")]
    Git(String),
    #[error("Git command timed out")]
    Timeout,
    #[error("Git failed to sign the event transaction")]
    Signing,
    #[error("Git publication failed: {0:?}")]
    Publication(PublicationFailure),
    #[error("Earlier Git publication remains pending: {0:?}")]
    EarlierPublication(PublicationFailure),
    #[error("A Tiber publication hold requires reconciliation")]
    ReadPublicationHold,
    #[error("The authoritative remote Tiber revision is missing")]
    MissingRemoteRevision,
    #[error("The observed Tiber revision or origin changed; reconcile before retrying")]
    RemoteFenceChanged,
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PublicationPhase {
    Push,
    ConfirmRemote,
    Reconcile,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PublicationCause {
    Authentication,
    LocalHook,
    RemoteRejected,
    Timeout,
    Unknown,
}

/// Only fixed values cross the Tiber error boundary or reach recovery markers.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct PublicationFailure {
    pub phase: PublicationPhase,
    pub cause: PublicationCause,
}

impl PublicationFailure {
    fn new(phase: PublicationPhase, cause: PublicationCause) -> Self {
        Self { phase, cause }
    }

    fn from_git_error(phase: PublicationPhase, error: &GitEventStoreOpenError) -> Self {
        let cause = match error {
            GitEventStoreOpenError::Timeout => PublicationCause::Timeout,
            GitEventStoreOpenError::Git(message) if is_authentication_failure(message) => {
                PublicationCause::Authentication
            }
            _ => PublicationCause::Unknown,
        };
        Self::new(phase, cause)
    }
}

pub(crate) const PUBLICATION_REQUIRED_ACTION: &str =
    "address the reported cause and run tiber.sync to reconcile the pending transaction";
pub(crate) const RETRY_DISCARDED_ACTION: &str =
    "address the reported cause and run tiber.sync to reconcile the pending transaction; reissue the change only if sync reports it was discarded";
pub(crate) const RETRY_UNSTAGED_ACTION: &str =
    "the requested change was not staged; address the reported cause and reconcile the earlier transaction with tiber.sync before retrying the requested change";

#[derive(Debug)]
struct Stage {
    _directory: TempDir,
    work_tree: PathBuf,
    store: FileEventStore,
    base: Option<String>,
    has_remote_authority: bool,
}

/// EventCore store whose successful append means the candidate is confirmed
/// on its selected semantic authority ref.
#[derive(Clone, Debug)]
pub struct GitEventStore {
    repository: PathBuf,
    common_directory: PathBuf,
    authority: GitEventStoreAuthority,
    stage: Arc<Mutex<Stage>>,
    operation: Arc<Mutex<()>>,
    append_failure: Arc<Mutex<Option<GitEventStoreOpenError>>>,
    remote_fence: Option<RemoteTiberFence>,
}

#[derive(Clone, Debug)]
struct RemoteTiberFence {
    origin: String,
    revision: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SynchronizeOutcome {
    Current,
    PublishedPending,
    DiscardedUnpublished,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PendingPublication {
    version: u32,
    candidate: String,
    base: Option<String>,
    authority: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fenced_origin_sha256: Option<String>,
}

/// A bounded, local recovery marker. This is deliberately not an event-store
/// fact: the authoritative append is either confirmed on the selected Git ref
/// or unresolved. Synchronization re-derives and removes this marker only
/// after resolving that authority.
#[derive(Debug, Deserialize, Serialize)]
struct PublicationBlocker<'a> {
    schema_version: u8,
    kind: &'a str,
    error_code: &'a str,
    required_action: &'a str,
    created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    publication: Option<PublicationFailure>,
}

/// Serializes Git ref updates for stores that share one Git common directory.
/// Remote compare-and-swap remains the cross-clone authority boundary; this
/// lock only prevents two cooperative local store instances from racing over
/// the shared remote-tracking ref while they perform fetch/push reconciliation.
struct EventStoreOperationLock {
    _file: fs::File,
}

impl EventStoreOperationLock {
    fn acquire(
        common_directory: &Path,
        authority: GitEventStoreAuthority,
    ) -> Result<Self, GitEventStoreOpenError> {
        let directory = common_directory.join(authority.config().state_directory);
        fs::create_dir_all(&directory)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(directory.join("eventstore-operation.lock"))
            .map_err(|error| GitEventStoreOpenError::Git(format!(
                "phase=authority_lock path={} retryable=after_path_permission_repair source={error}",
                directory.join("eventstore-operation.lock").display()
            )))?;
        file.lock()?;
        Ok(Self { _file: file })
    }
}

impl GitEventStore {
    /// Opens a repository-backed store. An absent branch is an empty store.
    pub fn open(repository: impl AsRef<Path>) -> Result<Self, GitEventStoreOpenError> {
        Self::open_for_authority(repository, GitEventStoreAuthority::Tiber)
    }

    /// Opens a store for one fixed semantic authority.  Authorities never
    /// share refs, replica IDs, pending-publication receipts, or state paths.
    pub fn open_for_authority(
        repository: impl AsRef<Path>,
        authority: GitEventStoreAuthority,
    ) -> Result<Self, GitEventStoreOpenError> {
        let repository = repository.as_ref().to_path_buf();
        let common_directory = git_common_directory(&repository)?;
        let stage = load_stage(&repository, &common_directory, authority)?;
        Ok(Self {
            repository,
            common_directory,
            authority,
            stage: Arc::new(Mutex::new(stage)),
            operation: Arc::new(Mutex::new(())),
            append_failure: Arc::new(Mutex::new(None)),
            remote_fence: None,
        })
    }

    pub(crate) fn open_fenced_tiber(
        repository: &Path,
        origin: &str,
        revision: &str,
    ) -> Result<Self, GitEventStoreOpenError> {
        let mut store = Self::open(repository)?;
        let fence = RemoteTiberFence {
            origin: origin.into(),
            revision: revision.into(),
        };
        fence.require_origin(repository)?;
        fence.require_stage(&store.stage.try_lock().expect("new store is not shared"))?;
        store.remote_fence = Some(fence);
        Ok(store)
    }

    pub(crate) async fn take_append_failure(&self) -> Option<GitEventStoreOpenError> {
        self.append_failure.lock().await.take()
    }

    fn state_directory(&self) -> PathBuf {
        self.common_directory
            .join(self.authority.config().state_directory)
    }

    fn pending_publication_path(&self) -> PathBuf {
        self.state_directory().join("pending-publication")
    }

    fn publication_blocker_path(&self) -> PathBuf {
        self.state_directory().join("workflow-blocker.json")
    }

    fn command_state_snapshot_path(&self, snapshot_id: &CommandStateSnapshotId) -> PathBuf {
        let encoded = snapshot_id
            .as_ref()
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        self.common_directory
            .join(self.authority.config().state_directory)
            .join("command-state-snapshots")
            .join(encoded)
    }

    async fn lock_common_operation(
        &self,
    ) -> Result<EventStoreOperationLock, GitEventStoreOpenError> {
        let common_directory = self.common_directory.clone();
        let authority = self.authority;
        tokio::task::spawn_blocking(move || {
            EventStoreOperationLock::acquire(&common_directory, authority)
        })
        .await
        .map_err(|error| GitEventStoreOpenError::Git(format!("operation lock failed: {error}")))?
    }

    async fn refresh(&self, operation: Operation) -> Result<(), EventStoreError> {
        let refreshed = load_stage(&self.repository, &self.common_directory, self.authority)
            .map_err(|_| store_failure(operation))?;
        if let Some(fence) = &self.remote_fence {
            fence
                .require_origin(&self.repository)
                .and_then(|()| fence.require_stage(&refreshed))
                .map_err(|_| store_failure(operation))?;
        }
        *self.stage.lock().await = refreshed;
        Ok(())
    }

    pub async fn synchronize(&self) -> Result<SynchronizeOutcome, GitEventStoreOpenError> {
        let _operation = self.operation.lock().await;
        let _common_operation = self.lock_common_operation().await?;
        synchronize_authority(&self.repository, &self.common_directory, self.authority)
    }
}

fn git_common_directory(repository: &Path) -> Result<PathBuf, GitEventStoreOpenError> {
    let path = git_path(repository, ["rev-parse", "--git-common-dir"])?;
    Ok(repository.join(path))
}

/// Recover without an initial remote refresh that could hide a pending
/// publication failure before reconciliation starts.
pub(crate) fn synchronize_repository(
    repository: &Path,
) -> Result<SynchronizeOutcome, GitEventStoreOpenError> {
    let authority = GitEventStoreAuthority::Tiber;
    let common_directory = git_common_directory(repository)?;
    let _operation = EventStoreOperationLock::acquire(&common_directory, authority)?;
    synchronize_authority(repository, &common_directory, authority)
}

fn synchronize_authority(
    repository: &Path,
    common_directory: &Path,
    authority: GitEventStoreAuthority,
) -> Result<SynchronizeOutcome, GitEventStoreOpenError> {
    let state_directory = common_directory.join(authority.config().state_directory);
    let path = state_directory.join("pending-publication");
    let blocker = state_directory.join("workflow-blocker.json");
    if !path.exists() {
        load_stage(repository, common_directory, authority)?;
        clear_publication_failure(&blocker)?;
        return Ok(SynchronizeOutcome::Current);
    }
    let outcome = reconcile_pending(repository, authority, &path).map_err(|error| {
        let failure = match error {
            GitEventStoreOpenError::Publication(failure) => failure,
            error => PublicationFailure::from_git_error(PublicationPhase::Reconcile, &error),
        };
        let _ = record_publication_failure(&blocker, authority, Some(failure));
        GitEventStoreOpenError::Publication(failure)
    })?;
    remove_pending(&path)?;
    clear_publication_failure(&blocker)?;
    Ok(outcome)
}

fn reconcile_pending(
    repository: &Path,
    authority: GitEventStoreAuthority,
    path: &Path,
) -> Result<SynchronizeOutcome, GitEventStoreOpenError> {
    let pending = read_pending(path)?;
    validate_pending(repository, &pending)?;
    let has_remote_authority = remote_authority_is_available(repository, authority);
    let expected_authority = if has_remote_authority {
        "origin"
    } else {
        "local"
    };
    if pending.authority != expected_authority {
        return Err(GitEventStoreOpenError::Git(
            "pending publication authority changed".into(),
        ));
    }
    if let Some(expected) = pending.fenced_origin_sha256.as_deref() {
        let origin = output_text(require_success(git(
            repository,
            ["remote", "get-url", "--all", "origin"],
        )?)?);
        let base = pending
            .base
            .ok_or(GitEventStoreOpenError::RemoteFenceChanged)?;
        if origin_digest(&origin) != expected {
            return Err(GitEventStoreOpenError::RemoteFenceChanged);
        }
        let fence = RemoteTiberFence {
            origin,
            revision: base,
        };
        let head = fence.confirm_head(repository)?;
        return if contains_candidate(repository, Some(&head), &pending.candidate)? {
            Ok(SynchronizeOutcome::PublishedPending)
        } else if head != fence.revision
            && contains_candidate(repository, Some(&head), &fence.revision)?
        {
            // An advance on the append-only board excludes the candidate and
            // prevents any outstanding push with the old lease from landing.
            Ok(SynchronizeOutcome::DiscardedUnpublished)
        } else {
            Err(GitEventStoreOpenError::ReadPublicationHold)
        };
    }
    let head = if has_remote_authority {
        confirm_remote(repository, authority)?
    } else {
        resolve_optional_ref(repository, authority.config().local_ref)?
    };
    let pending_is_noop = if let Some(base) = pending.base.as_deref() {
        commit_tree_id(repository, &pending.candidate)? == commit_tree_id(repository, base)?
    } else {
        false
    };
    let outcome = if pending_is_noop {
        SynchronizeOutcome::Current
    } else if contains_candidate(repository, head.as_deref(), &pending.candidate)? {
        SynchronizeOutcome::PublishedPending
    } else if head == pending.base {
        match if has_remote_authority {
            publish_remote(
                repository,
                &pending.candidate,
                pending.base.as_deref(),
                authority,
            )?
        } else {
            publish_local(
                repository,
                &pending.candidate,
                pending.base.as_deref(),
                authority,
            )?
        } {
            Publication::Confirmed => SynchronizeOutcome::PublishedPending,
            Publication::Conflict => SynchronizeOutcome::DiscardedUnpublished,
        }
    } else {
        SynchronizeOutcome::DiscardedUnpublished
    };
    Ok(outcome)
}

impl EventStore for GitEventStore {
    async fn read_stream<E: Event>(
        &self,
        stream_id: StreamId,
    ) -> Result<EventStream<E>, EventStoreError> {
        let _operation = self.operation.lock().await;
        let _common_operation = self
            .lock_common_operation()
            .await
            .map_err(|_| store_failure(Operation::ReadStream))?;
        self.refresh(Operation::ReadStream).await?;
        self.stage.lock().await.store.read_stream(stream_id).await
    }

    async fn append_events(
        &self,
        writes: StreamWrites,
    ) -> Result<EventStreamSlice, EventStoreError> {
        let _operation = self.operation.lock().await;
        let _common_operation = self
            .lock_common_operation()
            .await
            .map_err(|error| diagnosed_store_failure(Operation::AppendEvents, &error))?;
        let mut failure = self.append_failure.lock().await;
        *failure = None;
        if self.pending_publication_path().exists() {
            let recorded = fs::read_to_string(self.publication_blocker_path())
                .ok()
                .and_then(|body| {
                    serde_json::from_str::<PublicationBlocker<'_>>(&body)
                        .ok()
                        .and_then(|marker| marker.publication)
                });
            *failure = Some(GitEventStoreOpenError::EarlierPublication(
                recorded.unwrap_or(PublicationFailure::new(
                    PublicationPhase::Reconcile,
                    PublicationCause::Unknown,
                )),
            ));
            return Err(store_failure(Operation::AppendEvents));
        }

        let expected_versions = writes
            .expected_versions()
            .iter()
            .map(|(stream_id, version)| (stream_id.clone(), *version))
            .collect::<Vec<_>>();
        let stage = load_stage_with_retry(&self.repository, &self.common_directory, self.authority)
            .map_err(|error| diagnosed_store_failure(Operation::AppendEvents, &error))?;
        if let Some(fence) = &self.remote_fence {
            require_no_publication_markers(&self.state_directory())
                .and_then(|()| fence.require_origin(&self.repository))
                .and_then(|()| fence.require_stage(&stage))
                .map_err(|error| record_append_failure(&mut failure, error))?;
        }
        let appended = stage.store.append_events(writes).await?;
        let Some(candidate) = create_candidate(&self.repository, &stage, self.authority)
            .map_err(|error| record_append_failure(&mut failure, error))?
        else {
            return Ok(appended);
        };
        #[cfg(test)]
        run_publish_hook(&BEFORE_INITIAL_PUBLISH_HOOK, &self.repository);

        let publication = if let Some(fence) = &self.remote_fence {
            fence
                .require_origin(&self.repository)
                .map_err(|error| record_append_failure(&mut failure, error))?;
            persist_pending(
                &self.pending_publication_path(),
                &pending_for(self, &candidate, &stage),
            )
            .map_err(|error| record_append_failure(&mut failure, error.into()))?;
            publish_fenced_remote(&self.repository, &candidate, fence)
        } else if stage.has_remote_authority {
            publish_remote(
                &self.repository,
                &candidate,
                stage.base.as_deref(),
                self.authority,
            )
        } else {
            publish_local(
                &self.repository,
                &candidate,
                stage.base.as_deref(),
                self.authority,
            )
        };

        match publication {
            Ok(Publication::Confirmed) => {
                if self.remote_fence.is_some() {
                    remove_pending(&self.pending_publication_path())
                        .map_err(|error| record_append_failure(&mut failure, error.into()))?;
                }
                *self.stage.lock().await = stage;
                Ok(appended)
            }
            Ok(Publication::Conflict) if self.remote_fence.is_some() => {
                remove_pending(&self.pending_publication_path())
                    .map_err(|error| record_append_failure(&mut failure, error.into()))?;
                Err(record_append_failure(
                    &mut failure,
                    GitEventStoreOpenError::RemoteFenceChanged,
                ))
            }
            Ok(Publication::Conflict) => {
                let mut refreshed =
                    load_stage(&self.repository, &self.common_directory, self.authority)
                        .map_err(|_| store_failure(Operation::AppendEvents))?;
                for _ in 0..PUBLICATION_RETRIES {
                    match actual_conflict(&refreshed.store, &expected_versions).await {
                        Ok(conflict) => {
                            *self.stage.lock().await = refreshed;
                            return Err(conflict);
                        }
                        Err(EventStoreError::StoreFailure { .. }) => {}
                        Err(error) => return Err(error),
                    }
                    // The conflict probe intentionally appends to its disposable stage.
                    // Reload the exact authority that will be unioned, and repeat the
                    // version check if authority moved between the probe and reload.
                    let merge_base =
                        load_stage(&self.repository, &self.common_directory, self.authority)
                            .map_err(|_| store_failure(Operation::AppendEvents))?;
                    if merge_base.base != refreshed.base {
                        refreshed = merge_base;
                        continue;
                    }
                    let merged = merge_disjoint_stage(
                        &self.common_directory,
                        merge_base,
                        &stage,
                        self.authority,
                    )
                    .map_err(|_| store_failure(Operation::AppendEvents))?;
                    let Some(rebased_candidate) =
                        create_candidate(&self.repository, &merged, self.authority)
                            .map_err(|error| record_append_failure(&mut failure, error))?
                    else {
                        *self.stage.lock().await = merged;
                        return Ok(appended);
                    };
                    #[cfg(test)]
                    run_publish_hook(&BEFORE_REBASED_PUBLISH_HOOK, &self.repository);
                    match if merged.has_remote_authority {
                        publish_remote(
                            &self.repository,
                            &rebased_candidate,
                            merged.base.as_deref(),
                            self.authority,
                        )
                    } else {
                        publish_local(
                            &self.repository,
                            &rebased_candidate,
                            merged.base.as_deref(),
                            self.authority,
                        )
                    } {
                        Ok(Publication::Confirmed) => {
                            *self.stage.lock().await = merged;
                            return Ok(appended);
                        }
                        Ok(Publication::Conflict) => {
                            refreshed = load_stage(
                                &self.repository,
                                &self.common_directory,
                                self.authority,
                            )
                            .map_err(|_| store_failure(Operation::AppendEvents))?;
                        }
                        Err(error) => {
                            return Err(persist_indeterminate(
                                self,
                                &rebased_candidate,
                                &merged,
                                error,
                                &mut failure,
                            ));
                        }
                    }
                }
                Err(store_failure(Operation::AppendEvents))
            }
            Err(error) => Err(persist_indeterminate(
                self,
                &candidate,
                &stage,
                error,
                &mut failure,
            )),
        }
    }

    async fn load_command_state_snapshot(
        &self,
        snapshot_id: CommandStateSnapshotId,
    ) -> Result<Option<CommandStateSnapshot>, EventStoreError> {
        let _operation = self.operation.lock().await;
        let _common_operation = self
            .lock_common_operation()
            .await
            .map_err(|_| store_failure(Operation::ReadStream))?;
        let path = self.command_state_snapshot_path(&snapshot_id);
        match fs::read_to_string(path) {
            Ok(body) => match serde_json::from_str(&body) {
                Ok(snapshot) => Ok(Some(snapshot)),
                Err(_) => Ok(None),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(store_failure(Operation::ReadStream)),
        }
    }

    async fn save_command_state_snapshot(
        &self,
        snapshot_id: CommandStateSnapshotId,
        snapshot: CommandStateSnapshot,
    ) -> Result<(), EventStoreError> {
        let _operation = self.operation.lock().await;
        let _common_operation = self
            .lock_common_operation()
            .await
            .map_err(|_| store_failure(Operation::AppendEvents))?;
        let path = self.command_state_snapshot_path(&snapshot_id);
        if let Ok(body) = fs::read_to_string(&path) {
            if let Ok(stored) = serde_json::from_str::<CommandStateSnapshot>(&body) {
                if !snapshot.covers(&stored) {
                    return Ok(());
                }
            }
        }
        let parent = path
            .parent()
            .ok_or_else(|| store_failure(Operation::AppendEvents))?;
        fs::create_dir_all(parent).map_err(|_| store_failure(Operation::AppendEvents))?;
        let snapshot_name = path
            .file_name()
            .and_then(std::ffi::OsStr::to_str)
            .ok_or_else(|| store_failure(Operation::AppendEvents))?;
        let temporary = parent.join(format!(".{snapshot_name}.staging"));
        let body =
            serde_json::to_vec(&snapshot).map_err(|_| store_failure(Operation::AppendEvents))?;
        fs::write(&temporary, body).map_err(|_| store_failure(Operation::AppendEvents))?;
        fs::rename(&temporary, path).map_err(|_| store_failure(Operation::AppendEvents))
    }
}

// A fixture may only inject callbacks into publishes for its own repository.
#[cfg(test)]
type PublishHooks = std::sync::Mutex<std::collections::BTreeMap<PathBuf, Box<dyn FnOnce() + Send>>>;

#[cfg(test)]
static BEFORE_INITIAL_PUBLISH_HOOK: PublishHooks =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

#[cfg(test)]
static BEFORE_REBASED_PUBLISH_HOOK: PublishHooks =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

#[cfg(test)]
fn run_publish_hook(hooks: &PublishHooks, repository: &Path) {
    let hook = hooks.lock().unwrap().remove(repository);
    if let Some(hook) = hook {
        hook();
    }
}

impl EventReader for GitEventStore {
    type Error = EventStoreError;

    async fn read_events<E: Event>(
        &self,
        filter: EventFilter,
        page: EventPage,
    ) -> Result<Vec<(E, StreamPosition)>, Self::Error> {
        let _operation = self.operation.lock().await;
        let _common_operation = self
            .lock_common_operation()
            .await
            .map_err(|_| store_failure(Operation::ReadStream))?;
        self.refresh(Operation::ReadStream).await?;
        self.stage
            .lock()
            .await
            .store
            .read_events(filter, page)
            .await
    }
}

#[derive(Debug, Eq, PartialEq)]
enum Publication {
    Confirmed,
    Conflict,
}

/// Disposable read-only view of one observed remote ref. Its pages cannot
/// refresh independently, and opening it never reconciles or publishes writes.
pub(crate) struct RemoteTiberSnapshot {
    stage: Stage,
    pub(crate) revision: String,
}

impl RemoteTiberSnapshot {
    pub(crate) fn open(
        repository: &Path,
        expected_origin: &str,
    ) -> Result<Self, GitEventStoreOpenError> {
        let authority = GitEventStoreAuthority::Tiber;
        let common_directory = git_common_directory(repository)?;
        let _lock = EventStoreOperationLock::acquire(&common_directory, authority)?;
        let directory = common_directory.join(authority.config().state_directory);
        require_no_publication_markers(&directory)?;
        let output = git(repository, ["remote", "get-url", "origin"])?;
        if !output.status.success() {
            return Err(GitEventStoreOpenError::MissingRemoteRevision);
        }
        let origin = output_text(output);
        if expected_origin != origin {
            return Err(GitEventStoreOpenError::MissingRemoteRevision);
        }
        let head = authority
            .config()
            .remote
            .expect("Tiber has a remote ref")
            .head;
        let revision = fetch_observed_remote_head(repository, head)?;
        let stage = stage_at_revision(
            repository,
            &common_directory,
            authority,
            Some(revision.clone()),
            true,
        )?;
        if output_text(require_success(git(
            repository,
            ["remote", "get-url", "origin"],
        )?)?)
            != origin
        {
            return Err(GitEventStoreOpenError::MissingRemoteRevision);
        }
        Ok(Self { stage, revision })
    }
}

fn require_no_publication_markers(directory: &Path) -> Result<(), GitEventStoreOpenError> {
    for marker in ["pending-publication", "workflow-blocker.json"] {
        match fs::symlink_metadata(directory.join(marker)) {
            Ok(_) => return Err(GitEventStoreOpenError::ReadPublicationHold),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

impl RemoteTiberFence {
    fn require_origin(&self, repository: &Path) -> Result<(), GitEventStoreOpenError> {
        for args in [
            ["remote", "get-url", "--all", "origin"].as_slice(),
            &["remote", "get-url", "--push", "--all", "origin"],
        ] {
            let output = git(repository, args.iter().copied())?;
            if !output.status.success() || output_text(output) != self.origin {
                return Err(GitEventStoreOpenError::RemoteFenceChanged);
            }
        }
        Ok(())
    }

    fn require_stage(&self, stage: &Stage) -> Result<(), GitEventStoreOpenError> {
        if !stage.has_remote_authority || stage.base.as_deref() != Some(self.revision.as_str()) {
            return Err(GitEventStoreOpenError::RemoteFenceChanged);
        }
        Ok(())
    }

    fn confirm_head(&self, repository: &Path) -> Result<String, GitEventStoreOpenError> {
        self.require_origin(repository)?;
        let revision = fetch_observed_remote_head(repository, REMOTE_HEAD)?;
        self.require_origin(repository)?;
        Ok(revision)
    }
}

fn fetch_observed_remote_head(
    repository: &Path,
    head: &str,
) -> Result<String, GitEventStoreOpenError> {
    let output = git(repository, ["ls-remote", "--exit-code", "origin", head])?;
    if output.status.code() == Some(2) {
        return Err(GitEventStoreOpenError::MissingRemoteRevision);
    }
    let advertised = output_text(require_success(output)?);
    let (oid, name) = advertised
        .split_once('\t')
        .ok_or(GitEventStoreOpenError::MissingRemoteRevision)?;
    if name != head
        || !matches!(oid.len(), 40 | 64)
        || !oid.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(GitEventStoreOpenError::MissingRemoteRevision);
    }
    // Fetch the advertised object itself, which does not rely on a shared
    // tracking ref that other callers may update.
    require_success(git(
        repository,
        [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            "origin",
            oid,
        ],
    )?)?;
    Ok(oid.to_owned())
}

impl EventReader for RemoteTiberSnapshot {
    type Error = EventStoreError;

    async fn read_events<E: Event>(
        &self,
        filter: EventFilter,
        page: EventPage,
    ) -> Result<Vec<(E, StreamPosition)>, Self::Error> {
        self.stage.store.read_events(filter, page).await
    }
}

fn remote_authority_is_available(repository: &Path, authority: GitEventStoreAuthority) -> bool {
    authority.config().remote.is_some()
        && git(repository, ["remote", "get-url", "origin"])
            .is_ok_and(|output| output.status.success())
}

fn load_stage(
    repository: &Path,
    common_directory: &Path,
    authority: GitEventStoreAuthority,
) -> Result<Stage, GitEventStoreOpenError> {
    let has_remote_authority = remote_authority_is_available(repository, authority);
    let base = if has_remote_authority {
        refresh_remote(repository, authority)?
    } else {
        resolve_optional_ref(repository, authority.config().local_ref)?
    };

    stage_at_revision(
        repository,
        common_directory,
        authority,
        base,
        has_remote_authority,
    )
}

fn stage_at_revision(
    repository: &Path,
    common_directory: &Path,
    authority: GitEventStoreAuthority,
    base: Option<String>,
    has_remote_authority: bool,
) -> Result<Stage, GitEventStoreOpenError> {
    let directory = TempDir::new()?;
    let work_tree = directory.path().join("work-tree");
    fs::create_dir_all(&work_tree)?;
    if let Some(commit) = &base {
        checkout_tree(repository, commit, &work_tree)?;
    }
    let store = FileEventStore::open_with_config(
        FsConfig::new(work_tree.join(STORE_DIRECTORY))
            .with_replica_id(load_or_create_replica_id(common_directory, authority)?),
    )?;
    Ok(Stage {
        _directory: directory,
        work_tree,
        store,
        base,
        has_remote_authority,
    })
}

fn load_stage_with_retry(
    repository: &Path,
    common_directory: &Path,
    authority: GitEventStoreAuthority,
) -> Result<Stage, GitEventStoreOpenError> {
    let mut last = None;
    for _ in 0..STAGE_LOAD_RETRIES {
        match load_stage(repository, common_directory, authority) {
            Ok(stage) => return Ok(stage),
            Err(error) => {
                last = Some(error);
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
    }
    Err(last.expect("retry loop always records an error"))
}

fn merge_disjoint_stage(
    common_directory: &Path,
    refreshed: Stage,
    original: &Stage,
    authority: GitEventStoreAuthority,
) -> Result<Stage, GitEventStoreOpenError> {
    let source = original.work_tree.join(STORE_DIRECTORY).join("events");
    let destination = refreshed.work_tree.join(STORE_DIRECTORY).join("events");
    fs::create_dir_all(&destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            let target = destination.join(entry.file_name());
            if !target.exists() {
                fs::copy(entry.path(), target)?;
            }
        }
    }
    let Stage {
        _directory,
        work_tree,
        store,
        base,
        has_remote_authority,
    } = refreshed;
    drop(store);
    let store = FileEventStore::open_with_config(
        FsConfig::new(work_tree.join(STORE_DIRECTORY))
            .with_replica_id(load_or_create_replica_id(common_directory, authority)?),
    )?;
    Ok(Stage {
        _directory,
        work_tree,
        store,
        base,
        has_remote_authority,
    })
}

fn origin_digest(origin: &str) -> String {
    Sha256::digest(origin.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn pending_for(store: &GitEventStore, candidate: &str, stage: &Stage) -> PendingPublication {
    PendingPublication {
        version: PENDING_VERSION,
        candidate: candidate.to_owned(),
        base: stage.base.clone(),
        authority: if stage.has_remote_authority {
            "origin"
        } else {
            "local"
        }
        .to_owned(),
        fenced_origin_sha256: store
            .remote_fence
            .as_ref()
            .map(|fence| origin_digest(&fence.origin)),
    }
}

fn persist_indeterminate(
    event_store: &GitEventStore,
    candidate: &str,
    stage: &Stage,
    error: GitEventStoreOpenError,
    append_failure: &mut Option<GitEventStoreOpenError>,
) -> EventStoreError {
    if event_store.authority == GitEventStoreAuthority::PluginAdvisoryFinalReview {
        // Advisory review's opt-in diagnostic identifies denied local Git paths.
        // Only the classified failure below goes into the recovery marker.
        let _ = diagnosed_store_failure(Operation::AppendEvents, &error);
    }
    let failure = match error {
        GitEventStoreOpenError::Publication(failure) => failure,
        error => PublicationFailure::from_git_error(PublicationPhase::Reconcile, &error),
    };
    let persisted = if event_store.remote_fence.is_none() {
        persist_pending(
            &event_store.pending_publication_path(),
            &pending_for(event_store, candidate, stage),
        )
    } else {
        Ok(())
    };
    if let Err(error) = persisted {
        return record_append_failure(append_failure, error.into());
    }
    // The pending receipt owns recovery even if the diagnostic marker fails.
    let _ = record_publication_failure(
        &event_store.publication_blocker_path(),
        event_store.authority,
        Some(failure),
    );
    record_append_failure(append_failure, GitEventStoreOpenError::Publication(failure))
}

fn record_append_failure(
    slot: &mut Option<GitEventStoreOpenError>,
    error: GitEventStoreOpenError,
) -> EventStoreError {
    let result = diagnosed_store_failure(Operation::AppendEvents, &error);
    *slot = Some(error);
    result
}

fn record_publication_failure(
    path: &Path,
    authority: GitEventStoreAuthority,
    publication: Option<PublicationFailure>,
) -> Result<(), GitEventStoreOpenError> {
    let (error_code, required_action) = match authority {
        GitEventStoreAuthority::Tiber => ("tiber.publication_failed", PUBLICATION_REQUIRED_ACTION),
        GitEventStoreAuthority::DevelopmentWorkflow => (
            "development_workflow.publication_failed",
            "synchronize Development Workflow until authoritative publication is resolved",
        ),
        GitEventStoreAuthority::PluginAdvisoryFinalReview => (
            "plugin_advisory_final_review.publication_failed",
            "synchronize plugin advisory final review until local publication is resolved",
        ),
    };
    let marker = PublicationBlocker {
        schema_version: 1,
        kind: "publication_failed",
        error_code,
        required_action,
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(std::io::Error::other)?
            .as_secs(),
        publication,
    };
    let parent = path.parent().ok_or_else(|| {
        GitEventStoreOpenError::Git("publication blocker has no parent directory".to_owned())
    })?;
    fs::create_dir_all(parent)?;
    let temporary = path.with_extension("tmp");
    fs::write(
        &temporary,
        serde_json::to_vec(&marker).map_err(std::io::Error::other)?,
    )?;
    fs::rename(temporary, path)?;
    Ok(())
}

fn clear_publication_failure(path: &Path) -> Result<(), GitEventStoreOpenError> {
    let contents = match fs::read(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let kind = serde_json::from_slice::<serde_json::Value>(&contents)
        .ok()
        .and_then(|value| {
            value
                .get("kind")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
    if kind.as_deref() == Some("publication_failed") {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn refresh_remote(
    repository: &Path,
    authority: GitEventStoreAuthority,
) -> Result<Option<String>, GitEventStoreOpenError> {
    let authority = authority.config().remote.ok_or_else(|| {
        GitEventStoreOpenError::Git("selected authority has no remote publication ref".to_owned())
    })?;
    let advertised = git(
        repository,
        ["ls-remote", "--exit-code", "origin", authority.head],
    )?;
    match advertised.status.code() {
        Some(0) => {
            require_success(git(
                repository,
                [
                    "fetch",
                    "--no-tags",
                    "origin",
                    &format!("+{}:{}", authority.head, authority.tracking_ref),
                ],
            )?)?;
            resolve_optional_ref(repository, authority.tracking_ref)?
                .map(Some)
                .ok_or_else(|| {
                    GitEventStoreOpenError::Git("fetched tracking ref is missing".into())
                })
        }
        Some(2) => Ok(None),
        _ => Err(git_error("refresh authoritative tiber ref", &advertised)),
    }
}

fn confirm_remote(
    repository: &Path,
    authority: GitEventStoreAuthority,
) -> Result<Option<String>, GitEventStoreOpenError> {
    refresh_remote(repository, authority)
        .map_err(|error| publication_error(PublicationPhase::ConfirmRemote, &error))
}

fn publication_error(
    phase: PublicationPhase,
    error: &GitEventStoreOpenError,
) -> GitEventStoreOpenError {
    GitEventStoreOpenError::Publication(PublicationFailure::from_git_error(phase, error))
}

fn checkout_tree(
    repository: &Path,
    commit: &str,
    work_tree: &Path,
) -> Result<(), GitEventStoreOpenError> {
    let index = work_tree.join("git-index");
    require_success(git_with(
        repository,
        None,
        [("GIT_INDEX_FILE", index.as_os_str())],
        ["read-tree", commit],
    )?)?;
    require_success(git_with(
        repository,
        Some(work_tree),
        [("GIT_INDEX_FILE", index.as_os_str())],
        ["checkout-index", "--all", "--force"],
    )?)?;
    let _ = fs::remove_file(index);
    Ok(())
}

fn create_candidate(
    repository: &Path,
    stage: &Stage,
    authority: GitEventStoreAuthority,
) -> Result<Option<String>, GitEventStoreOpenError> {
    let index = stage.work_tree.join("candidate-index");
    let index_env = [("GIT_INDEX_FILE", index.as_os_str())];
    if let Some(base) = &stage.base {
        require_success(git_with(repository, None, index_env, ["read-tree", base])?)?;
    } else {
        require_success(git_with(
            repository,
            None,
            index_env,
            ["read-tree", "--empty"],
        )?)?;
    }
    let baseline_tree = output_text(require_success(git_with(
        repository,
        None,
        index_env,
        ["write-tree"],
    )?)?);
    require_success(git_with(
        repository,
        Some(&stage.work_tree),
        index_env,
        ["add", "--all", "--", &format!("{STORE_DIRECTORY}/events")],
    )?)?;
    let tree = output_text(require_success(git_with(
        repository,
        None,
        index_env,
        ["write-tree"],
    )?)?);
    if tree == baseline_tree {
        let _ = fs::remove_file(index);
        return Ok(None);
    }
    let signing = git(repository, ["config", "--bool", "commit.gpgsign"])?;
    let mut arguments = vec!["commit-tree", tree.as_str()];
    if signing.status.success() && output_text(signing) == "true" {
        arguments.push("-S");
    }
    arguments.extend(["-m", authority.config().commit_message]);
    if let Some(base) = &stage.base {
        arguments.extend(["-p", base.as_str()]);
    }
    let author_identity = git(repository, ["var", "GIT_AUTHOR_IDENT"])?;
    let committer_identity = git(repository, ["var", "GIT_COMMITTER_IDENT"])?;
    let mut commit_environment = vec![("GIT_INDEX_FILE", index.as_os_str())];
    if !author_identity.status.success() {
        commit_environment.extend([
            ("GIT_AUTHOR_NAME", OsStr::new(FALLBACK_GIT_NAME)),
            ("GIT_AUTHOR_EMAIL", OsStr::new(FALLBACK_GIT_EMAIL)),
        ]);
    }
    if !committer_identity.status.success() {
        commit_environment.extend([
            ("GIT_COMMITTER_NAME", OsStr::new(FALLBACK_GIT_NAME)),
            ("GIT_COMMITTER_EMAIL", OsStr::new(FALLBACK_GIT_EMAIL)),
        ]);
    }
    let output = git_with(repository, None, commit_environment, &arguments)?;
    if arguments.contains(&"-S")
        && !output.status.success()
        && String::from_utf8_lossy(&output.stderr).lines().any(|line| {
            line == "error: gpg failed to sign the data"
                || line.starts_with("error: Couldn't get agent socket?")
                || line.starts_with("error: Load key ")
        })
    {
        return Err(GitEventStoreOpenError::Signing);
    }
    let candidate = output_text(require_success(output)?);
    let _ = fs::remove_file(index);
    Ok(Some(candidate))
}

fn commit_tree_id(repository: &Path, commit: &str) -> Result<String, GitEventStoreOpenError> {
    let tree_expression = format!("{commit}^{{tree}}");
    Ok(output_text(require_success(git(
        repository,
        ["rev-parse", "--verify", tree_expression.as_str()],
    )?)?))
}

fn publish_remote(
    repository: &Path,
    candidate: &str,
    base: Option<&str>,
    authority: GitEventStoreAuthority,
) -> Result<Publication, GitEventStoreOpenError> {
    let authority_config = authority.config().remote.ok_or_else(|| {
        GitEventStoreOpenError::Git("selected authority has no remote publication ref".to_owned())
    })?;
    let mut failure = PublicationFailure::new(PublicationPhase::Push, PublicationCause::Unknown);
    for _ in 0..PUBLICATION_RETRIES {
        let push = git(
            repository,
            [
                "push",
                "--porcelain",
                "origin",
                &format!("{candidate}:{}", authority_config.head),
            ],
        );
        let remote = confirm_remote(repository, authority)?;
        if contains_candidate(repository, remote.as_deref(), candidate)
            .map_err(|error| publication_error(PublicationPhase::ConfirmRemote, &error))?
        {
            return Ok(Publication::Confirmed);
        }
        if remote.as_deref() != base {
            return Ok(Publication::Conflict);
        }
        match push {
            Ok(output) if output.status.success() => {
                failure = PublicationFailure::new(
                    PublicationPhase::ConfirmRemote,
                    PublicationCause::Unknown,
                );
                break;
            }
            Ok(output) => {
                failure =
                    PublicationFailure::new(PublicationPhase::Push, push_failure_cause(&output));
            }
            Err(error) => {
                failure = PublicationFailure::from_git_error(PublicationPhase::Push, &error);
                break;
            }
        }
    }
    Err(GitEventStoreOpenError::Publication(failure))
}

fn publish_fenced_remote(
    repository: &Path,
    candidate: &str,
    fence: &RemoteTiberFence,
) -> Result<Publication, GitEventStoreOpenError> {
    if fence.require_origin(repository).is_err() {
        return Ok(Publication::Conflict);
    }
    let head = REMOTE_HEAD;
    let refspec = format!("{candidate}:{head}");
    let push = git(
        repository,
        [
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &format!("--force-with-lease={head}:{}", fence.revision),
            "--",
            "origin",
            &refspec,
        ],
    );
    let remote = fence
        .confirm_head(repository)
        .map_err(|error| publication_error(PublicationPhase::ConfirmRemote, &error))?;
    if contains_candidate(repository, Some(&remote), candidate)
        .map_err(|error| publication_error(PublicationPhase::ConfirmRemote, &error))?
    {
        return Ok(Publication::Confirmed);
    }
    let stale_lease = format!("!\t{refspec}\t[rejected] (stale info)");
    if push.as_ref().is_ok_and(|output| {
        !output.status.success()
            && String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(|line| line == stale_lease)
    }) {
        return Ok(Publication::Conflict);
    }
    // Hold other indeterminate responses for explicit reconciliation.
    let failure = match push {
        Ok(output) if !output.status.success() => {
            PublicationFailure::new(PublicationPhase::Push, push_failure_cause(&output))
        }
        Ok(_) => {
            PublicationFailure::new(PublicationPhase::ConfirmRemote, PublicationCause::Unknown)
        }
        Err(error) => PublicationFailure::from_git_error(PublicationPhase::Push, &error),
    };
    Err(GitEventStoreOpenError::Publication(failure))
}

fn push_failure_cause(output: &Output) -> PublicationCause {
    let stderr = String::from_utf8_lossy(&output.stderr);
    if String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        line.strip_prefix("!\t")
            .and_then(|row| row.split_once('\t'))
            .is_some_and(|(_, summary)| summary.starts_with("[remote rejected]"))
    }) {
        PublicationCause::RemoteRejected
    } else if is_authentication_failure(&stderr) {
        PublicationCause::Authentication
    } else if stderr.lines().any(|line| {
        line.starts_with("error: pre-push hook ")
            || line.starts_with("fatal: cannot run .git/hooks/pre-push")
    }) {
        PublicationCause::LocalHook
    } else {
        PublicationCause::Unknown
    }
}

fn is_authentication_failure(message: &str) -> bool {
    message.lines().any(|line| {
        let line = line
            .strip_prefix("execute Git command: ")
            .or_else(|| line.strip_prefix("refresh authoritative tiber ref: "))
            .unwrap_or(line);
        line.starts_with("fatal: Authentication failed for ")
            || line.starts_with("fatal: could not read Username for ")
            || line.starts_with("fatal: could not read Password for ")
            || (line.contains(": Permission denied (publickey") && !line.starts_with("remote:"))
    })
}

fn publish_local(
    repository: &Path,
    candidate: &str,
    base: Option<&str>,
    authority: GitEventStoreAuthority,
) -> Result<Publication, GitEventStoreOpenError> {
    let authority = authority.config();
    let expected = base.unwrap_or("0000000000000000000000000000000000000000");
    let update = git(
        repository,
        ["update-ref", authority.local_ref, candidate, expected],
    )?;
    if update.status.success() {
        return Ok(Publication::Confirmed);
    }
    let current = resolve_optional_ref(repository, authority.local_ref)?;
    if contains_candidate(repository, current.as_deref(), candidate)? {
        Ok(Publication::Confirmed)
    } else if current.as_deref() == base {
        // Keep the local ref diagnostic available to advisory final review.
        // The event-store adapter reports it only with diagnostics enabled.
        Err(git_error("publish local authority", &update))
    } else {
        Ok(Publication::Conflict)
    }
}

fn contains_candidate(
    repository: &Path,
    head: Option<&str>,
    candidate: &str,
) -> Result<bool, GitEventStoreOpenError> {
    let Some(head) = head else {
        return Ok(false);
    };
    let output = git(
        repository,
        [
            "--no-replace-objects",
            "merge-base",
            "--is-ancestor",
            candidate,
            head,
        ],
    )?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(git_error("check publication ancestry", &output)),
    }
}

fn resolve_optional_ref(
    repository: &Path,
    reference: &str,
) -> Result<Option<String>, GitEventStoreOpenError> {
    let output = git(repository, ["rev-parse", "--verify", "--quiet", reference])?;
    match output.status.code() {
        Some(0) => Ok(Some(output_text(output))),
        Some(1) => Ok(None),
        _ => Err(git_error("resolve publication ref", &output)),
    }
}

fn persist_pending(path: &Path, pending: &PendingPublication) -> Result<(), std::io::Error> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("pending publication path has no parent"))?;
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let encoded = serde_json::to_vec(pending).map_err(std::io::Error::other)?;
    temporary.write_all(&encoded)?;
    temporary.as_file().sync_all()?;
    temporary
        .persist_noclobber(path)
        .map_err(|error| error.error)?;
    fs::File::open(parent)?.sync_all()
}

fn read_pending(path: &Path) -> Result<PendingPublication, GitEventStoreOpenError> {
    let pending: PendingPublication =
        serde_json::from_slice(&fs::read(path)?).map_err(|error| {
            GitEventStoreOpenError::Git(format!("pending publication is invalid: {error}"))
        })?;
    if pending.version != PENDING_VERSION {
        return Err(GitEventStoreOpenError::Git(format!(
            "unsupported pending publication version {}",
            pending.version
        )));
    }
    Ok(pending)
}

fn validate_pending(
    repository: &Path,
    pending: &PendingPublication,
) -> Result<(), GitEventStoreOpenError> {
    if !is_full_object_id(&pending.candidate)
        || pending
            .base
            .as_deref()
            .is_some_and(|base| !is_full_object_id(base))
    {
        return Err(GitEventStoreOpenError::Git(
            "pending publication contains an invalid object id".into(),
        ));
    }
    let object = format!("{}^{{commit}}", pending.candidate);
    require_success(git(repository, ["cat-file", "-e", &object])?)?;
    let parents = output_text(require_success(git(
        repository,
        ["rev-list", "--parents", "-n", "1", &pending.candidate],
    )?)?);
    let fields = parents.split_whitespace().collect::<Vec<_>>();
    if fields.is_empty() || fields.len() > 2 || fields.get(1).copied() != pending.base.as_deref() {
        return Err(GitEventStoreOpenError::Git(
            "pending publication parent mismatch".into(),
        ));
    }
    Ok(())
}

fn is_full_object_id(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn remove_pending(path: &Path) -> Result<(), std::io::Error> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn load_or_create_replica_id(
    common_directory: &Path,
    authority: GitEventStoreAuthority,
) -> Result<Uuid, GitEventStoreOpenError> {
    let directory = common_directory.join(authority.config().state_directory);
    fs::create_dir_all(&directory)?;
    let path = directory.join("replica-id");
    if let Ok(value) = fs::read_to_string(&path) {
        return Uuid::parse_str(value.trim()).map_err(|error| {
            GitEventStoreOpenError::Git(format!("invalid replica identity: {error}"))
        });
    }
    let replica_id = Uuid::now_v7();
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            use std::io::Write;
            writeln!(file, "{replica_id}")?;
            file.sync_all()?;
            Ok(replica_id)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let value = fs::read_to_string(path)?;
            Uuid::parse_str(value.trim()).map_err(|source| {
                GitEventStoreOpenError::Git(format!("invalid replica identity: {source}"))
            })
        }
        Err(error) => Err(error.into()),
    }
}

async fn actual_conflict(
    store: &FileEventStore,
    expected_versions: &[(StreamId, StreamVersion)],
) -> Result<EventStoreError, EventStoreError> {
    for (stream_id, expected) in expected_versions {
        let probe = StreamWrites::new()
            .register_stream(stream_id.clone(), *expected)?
            .append(ConflictProbe {
                stream_id: stream_id.clone(),
            })?;
        match store.append_events(probe).await {
            Err(conflict @ EventStoreError::VersionConflict { .. }) => return Ok(conflict),
            Err(error) => return Err(error),
            Ok(_) => {}
        }
    }
    Err(store_failure(Operation::AppendEvents))
}

#[derive(Clone, Deserialize, Serialize)]
struct ConflictProbe {
    stream_id: StreamId,
}

impl Event for ConflictProbe {
    fn stream_id(&self) -> &StreamId {
        &self.stream_id
    }
    fn event_type_name() -> &'static str {
        "tiber.git_event_store.conflict_probe"
    }
}

fn git_path<const N: usize>(
    repository: &Path,
    arguments: [&str; N],
) -> Result<PathBuf, GitEventStoreOpenError> {
    Ok(PathBuf::from(output_text(require_success(git(
        repository, arguments,
    )?)?)))
}

fn git<I, S>(repository: &Path, arguments: I) -> Result<Output, GitEventStoreOpenError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_with(
        repository,
        None,
        std::iter::empty::<(&str, &OsStr)>(),
        arguments,
    )
}

fn git_with<I, S, E, K, V>(
    repository: &Path,
    work_tree: Option<&Path>,
    environment: E,
    arguments: I,
) -> Result<Output, GitEventStoreOpenError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
    E: IntoIterator<Item = (K, V)>,
    K: AsRef<OsStr>,
    V: AsRef<OsStr>,
{
    let arguments = arguments
        .into_iter()
        .map(|value| value.as_ref().to_os_string())
        .collect::<Vec<_>>();
    let mut command = Command::new("git");
    command.arg("-C").arg(repository);
    if let Some(work_tree) = work_tree {
        command.arg(format!("--work-tree={}", work_tree.display()));
    }
    command
        .envs(environment)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(&arguments);
    let mut child = command.spawn()?;
    match child.wait_timeout(GIT_TIMEOUT)? {
        Some(_) => {
            let mut output = child.wait_with_output()?;
            if !output.status.success() {
                if let Some(context) = git_write_failure_context(repository, &arguments) {
                    let mut stderr = format!("{context}\n").into_bytes();
                    stderr.extend_from_slice(&output.stderr);
                    output.stderr = stderr;
                }
            }
            Ok(output)
        }
        None => {
            child.kill()?;
            let _ = child.wait();
            Err(GitEventStoreOpenError::Timeout)
        }
    }
}

fn git_write_failure_context(
    repository: &Path,
    arguments: &[std::ffi::OsString],
) -> Option<String> {
    let operation = arguments.first()?.to_str()?;
    let (phase, suffix, retry) = match operation {
        "add" | "write-tree" => ("objects", "objects", "after_path_permission_repair"),
        "commit-tree" if arguments.iter().any(|arg| arg == "-S") => (
            "signing",
            "objects",
            "after_signing_configuration_or_agent_repair",
        ),
        "commit-tree" => ("commit_object", "objects", "after_path_permission_repair"),
        "update-ref" => (
            "ref_publication",
            arguments.get(1)?.to_str()?,
            "reconcile_authority_before_retry",
        ),
        _ => return None,
    };
    let output = Command::new("git")
        .arg("-C")
        .arg(repository)
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let directory = String::from_utf8(output.stdout).ok()?;
    let common = Path::new(directory.strip_suffix('\n').unwrap_or(&directory));
    Some(format!(
        "phase={phase} path={}{} retryable={retry}",
        common.join(suffix).display(),
        if operation == "update-ref" {
            format!(
                " reflog_path={}",
                common.join("logs").join(suffix).display()
            )
        } else {
            String::new()
        }
    ))
}

fn require_success(output: Output) -> Result<Output, GitEventStoreOpenError> {
    if output.status.success() {
        Ok(output)
    } else {
        Err(git_error("execute Git command", &output))
    }
}

fn git_error(operation: &str, output: &Output) -> GitEventStoreOpenError {
    GitEventStoreOpenError::Git(format!(
        "{operation}: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

fn output_text(output: Output) -> String {
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn store_failure(operation: Operation) -> EventStoreError {
    EventStoreError::StoreFailure { operation }
}

fn diagnosed_store_failure(
    operation: Operation,
    error: &GitEventStoreOpenError,
) -> EventStoreError {
    if std::env::var_os("TIBER_EVENT_STORE_DIAGNOSTICS").is_some() {
        eprintln!("tiber_git.event_store_failure operation={operation:?} source={error}");
    }
    store_failure(operation)
}

#[cfg(test)]
mod tests {
    use super::*;
    use eventcore_types::collect_events;

    static TEST_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[derive(Clone, Deserialize, Serialize)]
    struct TestEvent {
        stream_id: StreamId,
    }

    impl Event for TestEvent {
        fn stream_id(&self) -> &StreamId {
            &self.stream_id
        }

        fn event_type_name() -> &'static str {
            "tiber.git_event_store.test"
        }
    }

    fn writes(stream: &StreamId) -> StreamWrites {
        StreamWrites::new()
            .register_stream(stream.clone(), StreamVersion::new(0))
            .unwrap()
            .append(TestEvent {
                stream_id: stream.clone(),
            })
            .unwrap()
    }

    fn empty_writes(stream: &StreamId) -> StreamWrites {
        StreamWrites::new()
            .register_stream(stream.clone(), StreamVersion::new(0))
            .unwrap()
    }

    fn require_git(repository: &Path, arguments: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(repository)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        if arguments.first() == Some(&"init") {
            let initialized = arguments
                .last()
                .filter(|argument| !argument.starts_with('-') && **argument != "init")
                .expect("test repository path");
            let configured = Command::new("git")
                .arg("-C")
                .arg(initialized)
                .args(["config", "commit.gpgsign", "false"])
                .output()
                .expect("disable inherited signing in test repository");
            assert!(
                configured.status.success(),
                "{}",
                String::from_utf8_lossy(&configured.stderr)
            );
        }
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    #[tokio::test]
    async fn delivery_snapshot_pins_the_remote_and_never_clears_a_hold() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        let remote = directory.path().join("remote");
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(
            directory.path(),
            &["init", "--bare", remote.to_str().unwrap()],
        );
        let origin = remote.to_str().unwrap();
        assert!(matches!(
            RemoteTiberSnapshot::open(&repository, origin),
            Err(GitEventStoreOpenError::MissingRemoteRevision)
        ));
        require_git(&repository, &["remote", "add", "origin", origin]);
        assert!(matches!(
            RemoteTiberSnapshot::open(&repository, origin),
            Err(GitEventStoreOpenError::MissingRemoteRevision)
        ));
        let store = GitEventStore::open(&repository).unwrap();
        let first = StreamId::try_new("tiber:task:first").unwrap();
        store.append_events(writes(&first)).await.unwrap();
        assert!(matches!(
            RemoteTiberSnapshot::open(&repository, "wrong-origin"),
            Err(GitEventStoreOpenError::MissingRemoteRevision)
        ));
        let pinned = RemoteTiberSnapshot::open(&repository, origin).unwrap();
        let second = StreamId::try_new("tiber:task:second").unwrap();
        store.append_events(writes(&second)).await.unwrap();
        let refreshed = RemoteTiberSnapshot::open(&repository, origin).unwrap();
        assert_ne!(pinned.revision, refreshed.revision);
        let page = EventPage::first(eventcore_types::BatchSize::new(1));
        let first_page = pinned
            .read_events::<TestEvent>(EventFilter::all(), page)
            .await
            .unwrap();
        assert_eq!(first_page[0].0.stream_id, first);
        let next = page.next(first_page[0].1);
        assert!(pinned
            .read_events::<TestEvent>(EventFilter::all(), next)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            refreshed
                .read_events::<TestEvent>(EventFilter::all(), next)
                .await
                .unwrap()[0]
                .0
                .stream_id,
            second
        );
        for marker in [
            store.pending_publication_path(),
            store.publication_blocker_path(),
        ] {
            fs::write(&marker, "fixture hold").unwrap();
            assert!(matches!(
                RemoteTiberSnapshot::open(&repository, origin),
                Err(GitEventStoreOpenError::ReadPublicationHold)
            ));
            assert_eq!(fs::read_to_string(&marker).unwrap(), "fixture hold");
            fs::remove_file(marker).unwrap();
        }
        assert_eq!(
            require_git(&remote, &["rev-parse", "refs/heads/tiber"]),
            refreshed.revision
        );
    }

    #[tokio::test]
    async fn fenced_stale_lease_clears_the_pending_candidate_without_rebasing() {
        let _serial = TEST_SERIAL.lock().await;
        let (directory, repository, origin, base) = fenced_test_repositories().await;
        let origin_url = origin.to_str().unwrap();
        let alternate = directory.path().join("alternate.git");
        let alternate_url = alternate.to_str().unwrap();
        require_git(directory.path(), &["init", "--bare", alternate_url]);
        require_git(
            &repository,
            &["push", alternate_url, &format!("{base}:{REMOTE_HEAD}")],
        );
        require_git(
            &repository,
            &["config", "remote.origin.pushurl", origin_url],
        );
        require_git(
            &repository,
            &[
                "config",
                &format!("url.{alternate_url}.pushInsteadOf"),
                origin_url,
            ],
        );
        let winner = commit_same_tree(&repository, &base, "competing advance");
        let hook_winner = winner.clone();
        let hook_repository = repository.clone();
        BEFORE_INITIAL_PUBLISH_HOOK.lock().unwrap().insert(
            repository.clone(),
            Box::new(move || {
                require_git(
                    &hook_repository,
                    &["push", "origin", &format!("{hook_winner}:{REMOTE_HEAD}")],
                );
            }),
        );
        let fenced = GitEventStore::open_fenced_tiber(&repository, origin_url, &base).unwrap();
        let losing = StreamId::try_new("tiber:task:fenced-losing").unwrap();
        assert!(fenced.append_events(writes(&losing)).await.is_err());
        assert!(matches!(
            fenced.take_append_failure().await,
            Some(GitEventStoreOpenError::RemoteFenceChanged)
        ));
        assert!(!fenced.pending_publication_path().exists());
        assert_eq!(require_git(&origin, &["rev-parse", REMOTE_HEAD]), winner);
        assert_eq!(require_git(&alternate, &["rev-parse", REMOTE_HEAD]), base);
    }

    #[tokio::test]
    async fn fenced_sync_clears_only_reconciled_candidates() {
        let _serial = TEST_SERIAL.lock().await;
        let (_directory, repository, origin, base) = fenced_test_repositories().await;
        let origin_url = origin.to_str().unwrap();
        let fenced = GitEventStore::open_fenced_tiber(&repository, origin_url, &base).unwrap();
        let marker = fenced.pending_publication_path();
        let abandoned = commit_same_tree(&repository, &base, "interrupted candidate");
        let winner = commit_same_tree(&repository, &base, "competing advance");
        let unrelated = require_git(
            &repository,
            &[
                "commit-tree",
                &format!("{base}^{{tree}}"),
                "-m",
                "unrelated history",
            ],
        );
        let pending = |candidate: &str, base: &str| PendingPublication {
            version: PENDING_VERSION,
            candidate: candidate.into(),
            base: Some(base.into()),
            authority: "origin".into(),
            fenced_origin_sha256: Some(origin_digest(origin_url)),
        };

        persist_pending(&marker, &pending(&abandoned, &base)).unwrap();
        assert!(synchronize_repository(&repository).is_err());
        assert!(marker.exists());

        require_git(
            &repository,
            &["push", origin_url, &format!("+{unrelated}:{REMOTE_HEAD}")],
        );
        assert!(synchronize_repository(&repository).is_err());
        assert!(marker.exists());

        require_git(
            &repository,
            &["push", origin_url, &format!("+{winner}:{REMOTE_HEAD}")],
        );
        assert_eq!(
            synchronize_repository(&repository).unwrap(),
            SynchronizeOutcome::DiscardedUnpublished
        );
        assert!(!marker.exists());
        assert!(!fenced.publication_blocker_path().exists());
        assert_eq!(require_git(&origin, &["rev-parse", REMOTE_HEAD]), winner);

        let published = commit_same_tree(&repository, &winner, "published candidate");
        persist_pending(&marker, &pending(&published, &winner)).unwrap();
        let later = commit_same_tree(&repository, &published, "subsequent advance");
        require_git(
            &repository,
            &["push", origin_url, &format!("{later}:{REMOTE_HEAD}")],
        );
        assert_eq!(
            synchronize_repository(&repository).unwrap(),
            SynchronizeOutcome::PublishedPending
        );
        assert!(!marker.exists());
        assert_eq!(require_git(&origin, &["rev-parse", REMOTE_HEAD]), later);
    }

    async fn fenced_test_repositories() -> (TempDir, PathBuf, PathBuf, String) {
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        let origin = directory.path().join("origin.git");
        require_git(
            directory.path(),
            &["init", "--bare", origin.to_str().unwrap()],
        );
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Tiber Test"]);
        require_git(
            &repository,
            &["config", "user.email", "tiber@example.invalid"],
        );
        require_git(
            &repository,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );
        let stream = StreamId::try_new("tiber:task:fenced-base").unwrap();
        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&stream))
            .await
            .unwrap();
        let base = require_git(&origin, &["rev-parse", REMOTE_HEAD]);
        (directory, repository, origin, base)
    }

    fn commit_same_tree(repository: &Path, parent: &str, message: &str) -> String {
        require_git(
            repository,
            &[
                "commit-tree",
                &format!("{parent}^{{tree}}"),
                "-p",
                parent,
                "-m",
                message,
            ],
        )
    }

    #[tokio::test]
    async fn event_transactions_use_the_repository_git_identity() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Verified Owner"]);
        require_git(
            &repository,
            &["config", "user.email", "verified-owner@example.com"],
        );

        let stream = StreamId::try_new("tiber:task:adapter-identity").unwrap();
        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&stream))
            .await
            .unwrap();

        let expected_author_name =
            std::env::var("GIT_AUTHOR_NAME").unwrap_or_else(|_| "Verified Owner".to_owned());
        let expected_author_email = std::env::var("GIT_AUTHOR_EMAIL")
            .unwrap_or_else(|_| "verified-owner@example.com".to_owned());
        assert_eq!(
            require_git(
                &repository,
                &[
                    "show",
                    "--no-patch",
                    "--no-show-signature",
                    "--format=%an <%ae>|%cn <%ce>",
                    "refs/heads/tiber",
                ],
            ),
            format!(
                "{expected_author_name} <{expected_author_email}>|\
                 Verified Owner <verified-owner@example.com>"
            )
        );
    }

    #[tokio::test]
    async fn second_same_stream_advance_is_reprobed_before_rebased_publication() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        let origin = directory.path().join("origin.git");
        require_git(
            directory.path(),
            &["init", "--bare", origin.to_str().unwrap()],
        );
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Tiber Test"]);
        require_git(
            &repository,
            &["config", "user.email", "tiber@example.invalid"],
        );
        require_git(
            &repository,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );

        let disjoint_stream = StreamId::try_new("tiber:task:disjoint").unwrap();
        let contested_stream = StreamId::try_new("tiber:task:contested").unwrap();
        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&disjoint_stream))
            .await
            .unwrap();
        let disjoint_head = require_git(&repository, &["rev-parse", REMOTE_REF]);

        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&contested_stream))
            .await
            .unwrap();
        let winner_head = require_git(&repository, &["rev-parse", REMOTE_REF]);
        require_git(&origin, &["update-ref", "-d", REMOTE_HEAD, &winner_head]);

        let initial_origin = origin.clone();
        let initial_disjoint = disjoint_head.clone();
        BEFORE_INITIAL_PUBLISH_HOOK.lock().unwrap().insert(
            repository.clone(),
            Box::new(move || {
                require_git(
                    &initial_origin,
                    &["update-ref", REMOTE_HEAD, &initial_disjoint],
                );
            }),
        );

        let hook_origin = origin.clone();
        let hook_winner = winner_head.clone();
        let hook_expected = disjoint_head.clone();
        BEFORE_REBASED_PUBLISH_HOOK.lock().unwrap().insert(
            repository.clone(),
            Box::new(move || {
                require_git(
                    &hook_origin,
                    &["update-ref", REMOTE_HEAD, &hook_winner, &hook_expected],
                );
            }),
        );

        let result = GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&contested_stream))
            .await;
        assert!(matches!(
            result,
            Err(EventStoreError::VersionConflict { .. })
        ));
        let reopened = GitEventStore::open(&repository).unwrap();
        assert_eq!(
            collect_events(
                reopened
                    .read_stream::<TestEvent>(contested_stream)
                    .await
                    .unwrap()
            )
            .await
            .unwrap()
            .len(),
            1,
            "the losing candidate must not create an eventcore-fs fork"
        );
        assert_eq!(
            collect_events(
                reopened
                    .read_stream::<TestEvent>(disjoint_stream)
                    .await
                    .unwrap()
            )
            .await
            .unwrap()
            .len(),
            1
        );
    }

    #[tokio::test]
    async fn ambiguous_rebased_publication_persists_the_exact_candidate() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        let origin = directory.path().join("origin.git");
        require_git(
            directory.path(),
            &["init", "--bare", origin.to_str().unwrap()],
        );
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Tiber Test"]);
        require_git(
            &repository,
            &["config", "user.email", "tiber@example.invalid"],
        );
        require_git(
            &repository,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );

        let authority_stream = StreamId::try_new("tiber:task:authority").unwrap();
        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&authority_stream))
            .await
            .unwrap();
        let authority = require_git(&repository, &["rev-parse", REMOTE_REF]);
        require_git(&origin, &["update-ref", "-d", REMOTE_HEAD, &authority]);

        let initial_origin = origin.clone();
        let initial_authority = authority.clone();
        BEFORE_INITIAL_PUBLISH_HOOK.lock().unwrap().insert(
            repository.clone(),
            Box::new(move || {
                require_git(
                    &initial_origin,
                    &["update-ref", REMOTE_HEAD, &initial_authority],
                );
            }),
        );
        let receive_hook = origin.join("hooks/pre-receive");
        fs::write(&receive_hook, "#!/bin/sh\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&receive_hook, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let pending_stream = StreamId::try_new("tiber:task:pending").unwrap();
        assert!(GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&pending_stream))
            .await
            .is_err());

        let marker: PendingPublication = serde_json::from_slice(
            &fs::read(repository.join(".git/tiber/pending-publication")).unwrap(),
        )
        .unwrap();
        assert_eq!(marker.base.as_deref(), Some(authority.as_str()));
        let parent = require_git(
            &repository,
            &["rev-parse", &format!("{}^", marker.candidate)],
        );
        assert_eq!(parent, authority);
        assert!(repository.join(".git/tiber/workflow-blocker.json").exists());
    }

    #[tokio::test]
    async fn no_op_append_does_not_create_an_empty_authority() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Tiber Test"]);
        require_git(
            &repository,
            &["config", "user.email", "tiber@example.invalid"],
        );
        require_git(&repository, &["config", "commit.gpgsign", "false"]);

        let stream = StreamId::try_new("tiber:task:no-op").unwrap();
        let store = GitEventStore::open(&repository).unwrap();
        store.append_events(empty_writes(&stream)).await.unwrap();
        assert!(!require_git(
            &repository,
            &[
                "cat-file",
                "--batch-all-objects",
                "--batch-check=%(objecttype)"
            ]
        )
        .lines()
        .any(|object_type| object_type == "commit"));
        assert!(!git(
            &repository,
            ["show-ref", "--verify", store.authority.config().local_ref]
        )
        .unwrap()
        .status
        .success());
        assert!(!store.pending_publication_path().exists());
        assert!(!store.publication_blocker_path().exists());
    }

    #[tokio::test]
    async fn synchronize_clears_a_legacy_pending_candidate_with_an_unchanged_tree() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Tiber Test"]);
        require_git(
            &repository,
            &["config", "user.email", "tiber@example.invalid"],
        );
        require_git(&repository, &["config", "commit.gpgsign", "false"]);

        let stream = StreamId::try_new("tiber:task:authority").unwrap();
        let store = GitEventStore::open(&repository).unwrap();
        store.append_events(writes(&stream)).await.unwrap();
        let local_ref = store.authority.config().local_ref;
        let authority = require_git(&repository, &["rev-parse", local_ref]);
        let tree = require_git(
            &repository,
            &["rev-parse", &format!("{authority}^{{tree}}")],
        );
        let candidate = require_git(
            &repository,
            &[
                "commit-tree",
                &tree,
                "-p",
                &authority,
                "-m",
                "legacy no-op candidate",
            ],
        );
        persist_pending(
            &store.pending_publication_path(),
            &PendingPublication {
                version: PENDING_VERSION,
                candidate,
                base: Some(authority.clone()),
                authority: "local".to_owned(),
                fenced_origin_sha256: None,
            },
        )
        .unwrap();
        record_publication_failure(&store.publication_blocker_path(), store.authority, None)
            .unwrap();

        assert_eq!(
            store.synchronize().await.unwrap(),
            SynchronizeOutcome::Current
        );
        assert_eq!(
            require_git(&repository, &["rev-parse", local_ref]),
            authority
        );
        assert!(!store.pending_publication_path().exists());
        assert!(!store.publication_blocker_path().exists());
    }

    #[tokio::test]
    async fn authorities_keep_refs_replica_state_and_streams_independent() {
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Event Store Test"]);
        require_git(
            &repository,
            &["config", "user.email", "event-store@example.invalid"],
        );

        let stream = StreamId::try_new("workflow:shared-stream-name").unwrap();
        GitEventStore::open(&repository)
            .unwrap()
            .append_events(writes(&stream))
            .await
            .unwrap();
        GitEventStore::open_for_authority(&repository, GitEventStoreAuthority::DevelopmentWorkflow)
            .unwrap()
            .append_events(writes(&stream))
            .await
            .unwrap();

        assert!(!require_git(&repository, &["rev-parse", "refs/heads/tiber"]).is_empty());
        assert!(!require_git(
            &repository,
            &["rev-parse", "refs/heads/development-workflow"],
        )
        .is_empty());
        assert!(repository.join(".git/tiber/replica-id").exists());
        assert!(repository
            .join(".git/development-workflow/replica-id")
            .exists());

        let workflow_blocker = repository.join(".git/development-workflow/workflow-blocker.json");
        record_publication_failure(
            &workflow_blocker,
            GitEventStoreAuthority::DevelopmentWorkflow,
            None,
        )
        .unwrap();
        assert!(workflow_blocker.exists());
        assert!(!repository.join(".git/tiber/workflow-blocker.json").exists());
        clear_publication_failure(&workflow_blocker).unwrap();
        assert!(!workflow_blocker.exists());

        let development_workflow = GitEventStore::open_for_authority(
            &repository,
            GitEventStoreAuthority::DevelopmentWorkflow,
        )
        .unwrap();
        assert_eq!(
            collect_events(
                development_workflow
                    .read_stream::<TestEvent>(stream)
                    .await
                    .unwrap()
            )
            .await
            .unwrap()
            .len(),
            1
        );
    }

    #[tokio::test]
    async fn plugin_advisory_final_review_stays_local_while_workflow_publishes() {
        let _serial = TEST_SERIAL.lock().await;
        let directory = TempDir::new().unwrap();
        let repository = directory.path().join("repository");
        let origin = directory.path().join("origin.git");
        require_git(
            directory.path(),
            &["init", "--bare", origin.to_str().unwrap()],
        );
        require_git(directory.path(), &["init", repository.to_str().unwrap()]);
        require_git(&repository, &["config", "user.name", "Event Store Test"]);
        require_git(
            &repository,
            &["config", "user.email", "event-store@example.invalid"],
        );
        require_git(
            &repository,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );

        let advisory_stream = StreamId::try_new("review:plugin-advisory").unwrap();
        GitEventStore::open_for_authority(
            &repository,
            GitEventStoreAuthority::PluginAdvisoryFinalReview,
        )
        .unwrap()
        .append_events(writes(&advisory_stream))
        .await
        .unwrap();

        assert!(!require_git(
            &repository,
            &["rev-parse", "refs/tiber/plugin-advisory-final-review"],
        )
        .is_empty());
        assert!(
            git(&origin, ["show-ref"]).unwrap().stdout.is_empty(),
            "advisory review must not publish any remote ref"
        );
        assert!(repository
            .join(".git/plugin-advisory-final-review/replica-id")
            .exists());
        assert!(!repository
            .join(".git/development-workflow/replica-id")
            .exists());

        let workflow_stream = StreamId::try_new("workflow:remote-authority").unwrap();
        GitEventStore::open_for_authority(&repository, GitEventStoreAuthority::DevelopmentWorkflow)
            .unwrap()
            .append_events(writes(&workflow_stream))
            .await
            .unwrap();

        assert!(
            !require_git(&origin, &["rev-parse", "refs/heads/development-workflow"],).is_empty()
        );
        assert!(!require_git(
            &repository,
            &["rev-parse", "refs/remotes/origin/development-workflow"],
        )
        .is_empty());
        assert!(repository
            .join(".git/development-workflow/replica-id")
            .exists());

        let advisory = GitEventStore::open_for_authority(
            &repository,
            GitEventStoreAuthority::PluginAdvisoryFinalReview,
        )
        .unwrap();
        assert_eq!(
            collect_events(
                advisory
                    .read_stream::<TestEvent>(advisory_stream)
                    .await
                    .unwrap(),
            )
            .await
            .unwrap()
            .len(),
            1
        );
        assert_eq!(
            collect_events(
                advisory
                    .read_stream::<TestEvent>(workflow_stream)
                    .await
                    .unwrap(),
            )
            .await
            .unwrap()
            .len(),
            0
        );
    }
}
