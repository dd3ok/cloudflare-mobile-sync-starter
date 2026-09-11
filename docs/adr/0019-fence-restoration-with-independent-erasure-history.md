# ADR 0019: Fence restoration with independent erasure history

Status: accepted design direction, 2026-09-11; implementation and deployment remain gated.

The synthetic recovery experiment showed that restoring APP_DB can revive deleted accounts,
records and authentication state while leaving clients ahead of the restored cursor. Preserve
authorized erasure intent outside both restorable databases before destructive work, and keep
service access closed until replay, authentication invalidation and a new Recovery Generation
are verified. Prefer reduced availability during uncertainty to reopening an incompletely
reconciled history.

## Decisions and trade-offs

- Introduce one dedicated, per-Deployment Instance recovery store, independent of APP_DB and
  REQUEST_DB restoration. The initial implementation target is a separate D1 database with its
  own migration set and restore permissions, plus an independently retained coverage checkpoint.
  No binding or resource is created by this decision. A separate database alone is not sufficient
  if the same operator can silently rewind it and its checkpoint together.
- Native and web account deletion must share one authorized intent path. Persist irrevocable
  intent before deleting the exact Account Generation, then record completion after local
  transactional verification. Reconcile incomplete intent after a crash. Preserve the existing
  seven-day caller receipt as a separate mechanism; neither that receipt nor an APP_DB outbox
  alone can survive an APP_DB rewind.
- Make a Recovery Generation mandatory on a future versioned sync contract, including push,
  pull and retained-tombstone requests. Reject absent or stale generations before any data
  effect. A restored v1 server stays closed: cursor comparison cannot detect every rewind and
  v1 clients push before pulling. Do not silently add optional protection to v1.
- Preserve the Host Application's local-only data. Quarantine old server-derived state and
  pending mutations during recovery; do not automatically upload or reattach them to a new
  Account Generation. Product conflict resolution remains in the Host Application.
- Record erasures of individual records separately from whole-account erasures. Until a record
  incarnation or equivalent reviewed lineage contract distinguishes deleted and newly created
  content, refuse recovery for that collection rather than guessing from a reused record ID.
- Invalidate all restored session and one-shot authentication state while access is closed.
  Require fresh authentication after recovery; do not rely only on cascades from deleted users
  or on secret rotation. This does not change the provider flow in ADR 0014.
- Retain recovery information for every still-restorable copy's lifetime, with a deployment-owned
  safety interval and verified retirement of expired restore points. Do not choose seven or
  thirty days solely because another mechanism uses that duration.

An external append-first operation adds a failure boundary and may leave an authorized deletion
pending instead of immediately successful. An APP_DB-only journal is simpler but is lost in the
failure scenario it must repair; asynchronous export after reporting deletion also leaves an
uncovered interval. The explicit pending state and independent coverage are intentional costs.

The detailed sequence, failure outcomes and implementation gates are in
[the recovery contract](../RECOVERY_CONTRACT.md). This decision supplements ADRs 0011, 0012 and
0017 without rewriting their historical behavior. It does not establish retroactive recovery
coverage for existing deployments.
