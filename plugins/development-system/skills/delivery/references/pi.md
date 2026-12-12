# Bound Pi delivery

- For a new PR, use `pre-open-review` for the signed pushed candidate with exact push CI. After it completes, use `open` to create and link a ready PR only. Wait for linked PR CI and then follow the normal `review` flow; pre-open review does not clear terminal review. If creation is uncertain, preserve the original private request and journal for readback; never open a second PR.
- For a linked repair, use `repair-push` at the canonical `push` gate with the signed replacement and exact previous PR head. If an active incident owns a causal repair, follow `ci-failure-follow-up` and use `ci-recovery-push` only as its current owner, with the exact incident and epoch. If protection, ownership, or the push result cannot be confirmed, stop and reconcile; never resend a replacement already visible remotely. Record the canonical push readback, register replacement CI, and get fresh terminal review before arming or merging. A recovery push does not release the incident.
- Use `review` for one independent step at a time. Follow the coordinator's next
  action; use `finalize` only after the tool reports coordinator review complete.
- For an existing legacy draft use `ready` only after finalization and only
  when authorized to deliver it as ready. Once ready,
  use `arm` when exact CI and eligible approval are available. Do not request
  direct merge unless the tool explicitly offers `squash` after the clean
  auto-merge rejection; that action requires separate confirmation.
- Use `verify` to monitor landing and exact trunk CI. `WAITING_FOR_MERGE` and
  `WAITING_FOR_TRUNK_CI` are expected read-only results, not holds. Recheck
  with `verify` after a sensible interval or on the next operator turn; avoid
  rapid polling. After a restart with auto-merge already armed, resume with
  `verify`, not `arm`. Use `close` only when verify explicitly confirms both
  the signed landing and successful required trunk CI. Stop on declined
  confirmation, changed evidence, failed CI, or unresolved publication. Do not
  loop on a hold or repeat an uncertain write. On failed CI, stop ordinary
  delivery and load [CI failure follow-up](../../../components/development-discipline/skills/ci-failure-follow-up/SKILL.md).
  Use the canonical checkpoint and Tiber incident authorities; a new successful
  run alone never releases a recovery hold.
