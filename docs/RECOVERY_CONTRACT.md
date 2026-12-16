# Account and sync recovery contract

Design baseline: ADR 0019. No production recovery implementation exists yet. This document fixes
the intended invariants and delivery sequence; the current v1 runtime remains unchanged.

The first local implementation now exists in
[`experiments/account-recovery`](../experiments/account-recovery/README.md): persistent account
intent/witness storage, crash recovery, exact-generation replay, auth invalidation and local
admission fencing. The expanded lab also covers record/retained-marker and request-detail replay;
the portable client now has opt-in v2 quarantine and stale-response fencing. These remain bounded
local implementations: production authority, authenticated ingress, incarnation-aware mutation
transport and the physical Host Application adapter below remain requirements. See the
[delivery plan](./RECOVERY_DELIVERY.md) and [lab boundaries](../experiments/account-recovery/README.md).

## Evidence and scope

`account.ts` stores caller receipts in APP_DB for seven days. Native deletion in `app.ts` and web
deletion in `request-cases.ts` call that same deletion function, but no independent account
recovery ledger exists. `syncOnce` in client-core uploads pending mutations before pulling.
`pullChanges` retains an ahead cursor when no later rows exist. The nine local recovery tests
verify the account replay hypothesis and characterize remaining gaps; they do not establish
durability or remote restore safety.

Account Generation identifies the exact server-created, never-reused user lifetime. It is not
a Google subject, email or Recovery Generation. Keep a stable database lineage identifier across
restores; assign a fresh Recovery Generation for every reopened history, including undo of a
restore. Do not scope old deletions only to the newly assigned generation and thereby skip them.

## Independent state and coverage

The proposed recovery store serves only one Deployment Instance. It stores authorized intent,
completion and a service fence; it is outside APP_DB and REQUEST_DB restores. Use its primary
consistency path for admission decisions, not a potentially stale replica or cached flag.
Normal runtime credentials may append and read the permitted records but cannot update or
delete erasure history; recovery/retention administration is separately controlled. SQL triggers
are defense in depth, not protection against an administrator who can drop them.
These are required capabilities of a constrained recovery authority, not permissions provided
by an unrestricted D1 binding. Production wiring must expose narrow authenticated operations
instead of arbitrary SQL; a direct application binding plus triggers does not satisfy this gate.

Minimum intent fields are schema version, exact instance and database lineage, monotonic committed
sequence, a non-bearer idempotency identifier, action kind, protected target-generation locator,
authorization-policy version and acceptance time. No provider subject, email, token or deleted
payload belongs in the ledger. A stable target locator is still sensitive, pseudonymous security
metadata and must stay outside Git and public evidence. A keyed locator may be chosen only with
an explicit restore-time matching/key-retention design; do not substitute an irreversible digest
and then claim it can reconstruct a missing target identifier.

The same idempotency identifier with changed scope, action or target is rejected. Retried identical
intent resolves to the same committed sequence. Only fully authenticated, authorized application
operations may create an intent; request text, stale portal cases and operator guesses cannot.

Recovery Coverage includes the eligible baseline, ledger schema/version, all action categories,
the committed sequence chain through a terminal fence, and an independently retained authenticated
checkpoint. That checkpoint binds instance, database lineage, baseline, terminal sequence and
content digest. It is produced from the authoritative committed head after writers are drained;
it cannot be accepted merely because it accompanies the archive being checked. Verify the ordered
contents, duplicates, gaps, truncation and target schemas against it. A checksum of an incomplete
list proves only that incomplete list's identity. Missing or stale coverage keeps service closed.

An independently witnessed checkpoint must survive recovery-store loss or rollback and be
compared with the store before reopening. This design does not claim resilience to simultaneous
compromise of the store and witness. The implementation must define witness durability and
acknowledgment before it can claim recovery coverage; a manually copied checksum is insufficient.
For every intent, durably acknowledge its committed prefix at the independent witness before
APP_DB deletion and before final success. An unwitnessed intent remains pending and may not cause
destructive work. The witness accepts only monotonic prefix extension; a lower, conflicting or
unverifiable store head closes admission. The final drained checkpoint is an additional barrier,
not the first time successful deletions become independently witnessed. A digest witness detects
missing ledger content but cannot reconstruct it: lost content keeps recovery blocked.

## Account deletion ordering

Both native and web entry points must converge on the following sequence:

1. Authenticate using the existing authoritative path; validate fresh authorization, request
   capability and the exact Account Generation. A web case retains its original target binding.
2. Under the current recovery admission fence, durably append authorized deletion intent in the
   recovery store and independently witness its committed prefix. Once committed, intent is irrevocable; a timeout means unknown/pending, not
   permission to cancel it or select a replacement account. Reconcile through its idempotency key.
3. Deny further access and writes for that generation while the intent remains unapplied. The
   implementation must serialize/drain already admitted operations before claiming this fence;
   a read of a boolean flag followed by a write is insufficient. New account creation may never
   reuse the target's generation identifier.
4. Delete that generation and create the existing caller receipt in one APP_DB batch. Verify
   the target and its dependent rows are absent; abort the entire batch if any target survives.
   Do not identify a target anew through the provider subject during retry or recovery.
5. Append independently durable completion after verification. Only then report final success or
   close a web case. Recovery replays committed intent even if completion was never written.

| Failure point | Required outcome |
| --- | --- |
| Before intent commits | No deletion and no success; safe retry with the same authorization/key |
| Intent append times out | Query the same key; no APP_DB deletion until durable acceptance is known |
| Independent witness fails or its acknowledgment is lost | Keep intent pending; verify the same prefix before any APP_DB deletion |
| After intent, before APP_DB work | Pending intent fences the old generation; reconciler retries it |
| APP_DB batch aborts or silently skips a target | Entire batch rolls back; intent remains pending |
| After APP_DB commit, before completion | Verify absence/receipt and finish; never delete a replacement account |
| Completion response is lost | Idempotent status returns the committed result within the caller capability policy |
| Receipt expires while reconciliation is pending | Internal intent still drives completion; expired public capability remains expired |
| Recovery store cannot be read | Do not admit protected auth/data operations or report deletion success |

This requires explicit pending/retry semantics in a versioned API. Do not return the current
`serverDataDeleted: true` before all required durable steps, or silently extend the lifetime of
an expired public deletion capability. The recovery ledger itself is never a public status API.
Existing v1 receipts are not retroactively upgraded into this protocol.

## Record erasures and old uploads

Whole-account replay cannot repair a restored record on a surviving account. Every deletion
category that can remove sensitive live history must therefore be covered: accepted ordinary
deletes, accepted retained-tombstone erasures and whole-account deletion. A conflict/rejected
mutation must not create an effective erasure that would later delete data during recovery.

For record operations, establish CAS/reservation under an admission fence before durable intent,
then append intent and apply the erasure. Pending reservation blocks conflicting writes to that
record until reconciliation; failures before durable intent may release it. After acceptance,
the operation cannot later be reported as a harmless conflict. This multi-step protocol and its
schema are not implemented by the current single-batch v1 mutation endpoint.

Record intent must bind the Account Generation, collection, stable record incarnation/lineage,
and a payload-free erasure boundary. A later legitimate incarnation is preserved. If the current
collection contract cannot distinguish incarnations (including retained-profile recreation), its
restoration is blocked until that contract is specified and tested. Do not replay a current
timestamped marker over an unrelated new record or infer payload semantics in Platform Source.

Ledger replay removes obsolete payloads from records, changes and mutation receipt snapshots,
then produces the approved non-sensitive deletion state for propagation. Test the real allowed
retained-marker schema as well as a generic note; the existing note fixture alone is insufficient.

## Reopening a restored history

1. From the private deployment task, obtain authorization for the exact instance, both affected
   database lineages and restore point. Record the rollback bookmark and every background writer.
   Close all public/auth/data ingress, scheduled/queue writers and administrative writes, drain
   in-flight work, then seal coverage through the committed head. Provider callbacks, old Worker
   versions and direct database scripts must not bypass the fence.
2. Verify the independent witness, restore baseline eligibility, complete ledger and pinned tool
   identity before mutating a database. Restore only APP_DB/REQUEST_DB as explicitly selected;
   never restore the recovery store and witness as part of the same procedure.
3. While closed, reapply covered account and record erasures in bounded resumable batches and
   verify absence of prohibited data. Account erasure dominates that account's record erasures.
   Recovery progress may resume safely after a crash; the public fence remains closed until the
   final full verification. Never claim cross-database atomicity from a D1 batch.
4. Remove all restored sessions, native auth attempts, legacy handoffs and other enumerated
   one-shot auth verification state for this instance, including surviving accounts. Verify no
   pre-recovery session or proof can be reused. Identity-provider configuration and signing
   secrets are unchanged; fresh authentication is required. Any alternate token/session path
   lacking authoritative revocation keeps the gate closed.
5. An APP_DB restore also rewinds its request-purge ledger. Therefore reconcile REQUEST_DB
   privacy state against independently covered request-detail erasures before allowing portal
   access. ADR 0017's APP_DB ledger remains sufficient only for its narrower REQUEST_DB-only
   restore scenario. Do not reopen the portal from that ledger after an APP_DB rollback alone.
6. Allocate a fresh Recovery Generation in the independent store. Verify exact running source,
   migration compatibility, bindings, zero prohibited targets, authentication invalidation and
   client compatibility. Reopen by a conditional fence transition tied to that generation and
   the verified coverage head. Any failure or unexpected writer leaves the instance closed.

Undoing a restore repeats this sequence and replays all applicable erasures. Restoring the
pre-operation bookmark is not permission to reintroduce deleted data or reuse an earlier generation.

## Client contract and local data

The new contract must establish Recovery Generation before reading a pending upload queue.
Every push, pull, retained-tombstone and result application must be bound to that generation and
the authenticated Account Generation. The server validates both at the data-effect boundary;
an initial client handshake alone does not fence a request that crosses a later restore.

On mismatch, cancel/fence outstanding sync responses, quarantine old pending uploads and derived
server state, and require fresh authentication. For a surviving account, atomically start a new
server-derived view at cursor zero only after deletion replay is verified. Keep local-only work
separate and intact. Reattachment of quarantined work requires a Host Application policy that
checks deletion lineage; neither automatic re-upload nor silent local-data destruction is allowed.
Responses from the old generation may not mutate the new view. A newly created account cannot
inherit the old generation's queue even if it uses the same Google subject.

A generation-less v1 client must be rejected on the recovered service until upgraded. This is
a deliberate recovery compatibility gate, not an optional response property. A normal, unrelated
deployment does not by itself advance Recovery Generation or authorize a reset.

## Retention, ownership and rollout

The deployment owner inventories Time Travel, exports, copied databases and offline backups.
Keep erasure records, matching keys and witness checkpoints until every copy that could contain
the erased state has been verifiably retired, plus the documented verification/retry interval.
Unknown copy retention means retirement cannot yet be certified. The recovery store's own history
must also be included in its access/retention inventory. These are operational prerequisites,
not permission to retain raw personal data in evidence.

The private deployment record must name the recovery operator, backup custodian, independent
witness location, access boundaries, backup/restore horizon and retirement evidence. No actual
account IDs, database IDs, credentials or retention promises are selected in this public document.

Delivery order:

1. Build an isolated local recovery-store prototype with idempotent intent, independent checkpoint,
   admission fencing and fault injection. Test rollback/truncation, duplicate-key mismatch,
   concurrent deletion/new account, and crashes at every transition.
2. Wire both native/web deletion and all relevant record erasure paths; add explicit pending
   semantics, request-detail erasure coverage and the incarnation contract. Test real retained
   markers, not just synthetic account deletion.
3. Implement the versioned generation-aware portable client/Worker contract, then Host Application
   quarantine and stale-response fencing. Test old clients and push-before-pull resurrection.
4. Establish a new covered baseline after writer drain and reconciliation. Earlier restore points
   require independently proven coverage; do not backfill missing history from current rows.
5. From the private repository, provision only after exact authorization and perform a synthetic
   remote restore/undo rehearsal. Host physical-device evidence remains a separate release gate.

## References checked 2026-09-11

Cloudflare documents [D1 batch transactions](https://developers.cloudflare.com/d1/worker-api/d1-database/)
on a database binding and [Time Travel restoration](https://developers.cloudflare.com/d1/reference/time-travel/)
as an in-place database overwrite. This design treats different database bindings as separate
failure domains; it does not infer a distributed transaction from batch support. Time Travel's
window does not establish the retention of externally exported copies.
