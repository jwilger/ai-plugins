# Publication review metadata recovery

Use `increment-review-metadata-failure` only for an actual independent publication
review that failed solely on commit metadata. Set `review_kind` to
`independent-publication` and retain the actual JSON review as `receipt_file`:

```json
{
  "verdict": "NEEDS_CHANGES",
  "candidate": "<original full commit OID>",
  "findings": [
    {
      "scope": "commit metadata",
      "title": "Required subject format is missing"
    }
  ]
}
```

Additional report fields are retained through the complete file digest. Every
finding must have that scope and a nonblank title. This validates the caller's
evidence declaration; it does not independently attest the reviewer or turn a
self-review into independent review. Never manufacture a report to pass this gate.

The predecessor must be a verified, committed direct-to-trunk candidate awaiting
`increment-review`, with its typed raw-source receipt. `original_oid` must match
both retained snapshot and delivery commit. `replacement_oid` must be current HEAD;
it may equal the original or identify an already-created sibling amendment. Both
commits must have exactly `tree_oid` and the same sole `parent_oid`. The index,
worktree, untracked source, and committed submodules must be clean, and raw source
must match the predecessor, including changes hidden by clean filters.

The named current branch must equal the full `ref`, and its configured upstream
must equal `remote`/`ref`. The remote must have exactly one push destination with
no embedded URL credentials. Readback of that actual push destination must show
the sole parent at `ref`; neither candidate may have retained publication CI.
This is point-in-time evidence that neither candidate is in the target branch's
current ancestry. It does not prove absence of historical publication or other
refs. Known published commits must not use this recovery. Unknown, moved,
unavailable, or mismatched authority remains a hold; do not reset or change an
upstream to force acceptance. Older receipts did not persist remote authority,
so this operation explicitly binds and retains the configured upstream readback.

The new operation receipt adds `metadata_recovery` with original/replacement,
tree/parent, remote/ref, observed remote OID, review kind, and a SHA-256 digest of
the push URL (never the URL). The immutable task baseline, prior test and hook
evidence, and all CI observations/diagnoses remain. Exact verification is recorded
as failed; increment/final review and terminal CI success credits are cleared.
The live replacement becomes the delivery commit without earning publication credit.

After this transition, repair the metadata through normal signed hook-backed
amendment as required by repository policy. Then `exact-verify-retry` records the
completed repair and requests fresh exact source/message/signature verification.
Run that verification before `exact-verify-pass`, followed by a fresh independent
`increment-review-pass` before push. The recovery itself never amends, verifies,
signs, pushes, or substitutes retained source-bound hook evidence for new identity
checks. Source-changing findings use normal causal remediation instead.

This transition is available only through the typed API; compatibility full-record
proposals cannot mint it. The ordinary CAS, immutable receipt, replay, and crash
recovery rules apply.
