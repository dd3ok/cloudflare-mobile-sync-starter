# Record incarnation: bounded implementation design

Status: schema slice implemented, 2026-09-13; SQL, replay and client integration remain pending.
This follows [ADR 0020](./adr/0020-explicit-record-incarnation.md). Existing v1, experimental v2,
deployment locks and migrations remain unchanged. The behavior below remains required unless
explicitly identified as locally tested.

The opt-in `@cloudflare-mobile-sync/api-contract/recovery-records` entry point now defines strict
single-command apply and pull envelopes, explicit create/update/erase, incarnation-bearing heads
and payload-free pending/mismatch/erased outcomes. Its 14 tests cover malformed inputs, protocol
separation, ownership-field injection, revision overflow, JSON limits and pull-page structure.
Initial collection coverage is exactly `notes-v1`. Required pull fields are numeric cursor/limit
and that collection; they are neither coerced nor defaulted. Active records may contain JSON null;
erased records require null. With `M = Number.MAX_SAFE_INTEGER`, update/recreation preconditions
stop at `M - 2`, live heads at `M - 1`, and erased heads at `M`. This leaves one revision for
deletion. A final erased head remains readable but cannot be recreated at that key.
The future writer must separately reserve change-cursor and storage capacity for erasure;
schema validation cannot enforce those database-wide capacity conditions.

Schema validation is not authorization or replay protection. The future module must verify that
the context belongs to the session, the supplied incarnation/precondition matches stored state,
and operation/target/context in each response match the request. Pull must additionally match
the requested cursor, limit and collection. Structurally valid forged or stale identities are
not proven safe by parsing. The existing transport's erasure coverage rejection remains in place.

## Current gap and smallest scope

`packages/api-contract/src/index.ts` wraps v1 mutations and records in a recovery context.
`packages/client-core/src/recovery.ts` checks generation and client epoch, but has no record
incarnation. `experiments/account-recovery/sync-connection.mjs` permits synthetic note puts/pulls
and rejects erasure coverage. Its SQL puts do not assign the lab's separate record identity.
`erasure.mjs` compacts by revision; that is safe only within its tested synthetic monotonic model.
Do not remove the coverage rejection merely because a request gains an incarnation field.
The existing lab erasure action also accepts fewer record-ID characters than `recordIdSchema`.
Before connecting writes, make the ledger representation round-trip every ID accepted by this
contract, including punctuation; creating a record that its erasure path cannot address is forbidden.

Start with synthetic `notes-v1`, ordinary create/update/delete and the existing durable SQLite
test store. Add no production route, authentication adapter, provider resource or published
migration. Retained tombstones stay explicitly unsupported until their separate cases pass.
Keep the existing account/request-detail replay and local-only product data outside this change.

## Interface and identity

Use one local record module with `apply(context, command)` and `pull(context, query)`.
It owns authorization-derived account scope, identity checks, idempotency, erasure admission,
SQL effects and response construction. Callers cannot obtain an unchecked database callback.
Reuse the existing lab coordinator and witnessed erasure path internally; do not add another
authority abstraction, transport framework or generic repository layer.

The proposed discriminator is `recovery-v2-records-1`, distinct from `recovery-v2`.
All request/response envelopes include that literal plus the existing context identity fields.
Use separate strict schemas and exports; absence/unknown versions are rejected before effects.
Initial transport is local only. Production HTTP route selection remains a later gated task.
Record responses include incarnation; do not strip it to reuse v1 `SyncRecord` or `syncOnce`.

Identity is `(instance, database lineage, account generation, collection, record ID, incarnation)`.
An incarnation is an opaque server-assigned UUID, not an authorization credential. Keep revision
monotonic across lifetimes at the same key and a separate account-scoped change cursor. Never
infer incarnation order from UUID order or use revision alone to select erasure targets.

| Command | Required condition | Result |
| --- | --- | --- |
| `create` | Immutable operation ID, payload, `expectedErased: null`; no live head, reservation or covered erasure at that key | Server assigns incarnation and writes first revision atomically |
| `create` after erasure | Same shape, but `expectedErased: { incarnation, revision }` exactly names the latest completed erased head | Assign a new incarnation; advance revision past the erased head |
| `update` | Operation ID, incarnation, base revision, payload; exact active head | Update that incarnation only |
| `erase` | Operation ID, incarnation, base revision; exact active head | Witness intent, remove payload, publish erased head, complete |

Use current collection/payload limits. Reject duplicate operation IDs within a request, unknown
fields, malformed identities and revision overflow. Begin with one command per apply; do not
introduce partial-success batches with pending erasure semantics in the first slice.
The server derives account identity from its session. No supplied account, incarnation or erased
head can substitute for authorization. Two creates racing at one key cannot both succeed.

## Admission, retries and restoration

Under the same serialized effect reservation: validate context and account, look up the scoped
operation receipt, validate current head/CAS, then apply. Reads and receipt responses also pass
the recovery fence. Never validate identity then call unguarded v1 SQL in a later transaction.

Create/update atomically persist assigned identity, record, change and receipt. A lost response
retries the same immutable command and returns the assigned incarnation without another write.
An operation ID reused for another target, kind or precondition is rejected. Payload equality
for active retries needs a canonical command comparison in the local receipt implementation;
do not add payload or a content fingerprint to the independent Recovery Ledger.

Erase reserves the exact current incarnation and revision before intent/witness, and verifies
the SQL effect before completion. Before durable intent, CAS conflict has no erasure effect.
After intent exists, interruption is `pending`, never an ordinary conflict or reported success.
Retry or internal reconciliation finishes the same intent. Competing updates/recreation cannot
pass the reservation. Witness refusal after intent leaves work pending and fenced.
Start conservatively with the lab's existing fence granularity rather than adding per-key leases.

Client-visible outcomes are explicit: `accepted`, `conflict`, `pending`, `incarnation_mismatch`,
`erased`, or a context/auth/coverage error. A retry of a formerly accepted operation after its
incarnation is erased returns a payload-free `erased` outcome and never executes again.
Do not rebuild its old accepted payload from a receipt, or rewrite its target to the new head.
Same-incarnation revision conflicts may carry only the currently authorized, unerased record;
incarnation mismatch carries no replacement payload for automatic merge.
An ambiguous timeout keeps the exact command pending; use bounded retry/backoff and surface
unresolved status rather than allocating another operation ID or looping indefinitely.

Persist incarnation on record, change and receipt snapshots. Replay scrubs payloads for the exact
erased incarnation in all stores, including saved conflict/retained receipt snapshots and any
stored command payload. Retain only the non-content identity needed to reject old operations.
Account erasure dominates its record erasures. Payload-free erased heads remain discoverable
through pull even after older payload changes are compacted.

Before opening a restored history, reconstruct missing erased heads from witnessed intent even
if the snapshot predates record creation. A missing current row is not proof the key was never
used. A later covered incarnation in the restored snapshot survives an older erasure; an unknown
identity keeps access closed. Rewind and undo each invalidate restored auth and publish a fresh
Recovery Generation. Ordinary new content absent from a snapshot is not reconstructed by erasure
history; preserving such content requires a different backup objective.

No time-based garbage collection of erased identities or operation fences in the first slice.
Their later retirement needs the same restorable-copy coverage proof as ADR 0019, plus bounded
client retry behavior. Quotas may reject new work; they must not silently discard protection.

## Client and retained-marker effects

The host stores offline drafts independently of synchronized record state. A first creation can
be drafted offline, then submitted as explicit `create`; edits while it is in flight remain local
until the assigned incarnation is durably known. Never alter an already dispatched command.
Do not automatically turn old updates/conflicts/quarantined work into creation or recreation.
Product decisions to reuse content remain with the Host Application.

Store schema version, context, epoch, active identities, cursor, pending immutable commands and
quarantined views in one durable transaction. On format upgrade, preserve and quarantine old
generation-less queues; never fill missing incarnations from the latest server row. Reject
unsupported persisted versions without overwriting them. Downgrade cannot reinterpret new state.
Response application verifies context, epoch, operation and incarnation before changing state.
Reauthentication activates fresh state without reattaching old work. A pending erase prevents
further writes to that incarnation until its status is reconciled, including after app restart.

Pull must carry incarnation on every active record and erased head, preserve pagination/cursor
ordering and remove an older active view without rebinding its pending edits. Delayed receipts
from an older incarnation cannot replace a newer head. Local-only drafts remain untouched.
Within one Recovery Generation, an authoritative newer pull cursor may replace a key's head;
UUID comparison may not. Apply the new head and quarantine that key's obsolete pending edits
atomically. An `erased`/`incarnation_mismatch` result stops retries for that record and preserves
its edits for host review; it does not log out the user or quarantine unrelated records. Only
context/auth transitions use the existing account-wide fence. A same-incarnation CAS conflict
remains a normal conflict, never an automatic recreate or a reason to reset the whole store.

Retained-marker support is a later bounded slice: validate the actual approved marker schema
and product-owned lineage independently from server incarnation, bind both to erasure intent,
and prevent a generic update from bypassing the erasure path by writing marker-shaped content.
The transport stays reject-only for those collections until normal and retained delete/recreate
cases pass. Do not generalize the fixture's `lineageId === incarnation` rule to real products.

## Risk checks and acceptance

These integration tests are required before expanding coverage. The completed schema tests cover
only input/output structure; they do not complete any row's SQL-effect or restoration guarantee.

| Scenario | Required observation |
| --- | --- |
| Create response lost, process reopened, same command retried | Same incarnation and one write; changed command with same ID rejected |
| Two initial creates or two recreates race | Exactly one accepted; other conflicts without an extra incarnation |
| Erase versus update; stale CAS | One serialized outcome; rejected CAS creates no erasure intent |
| Crash before/after intent, witness, SQL commit and completion | No premature success, reserved work resumes, old payload cannot be read |
| Recreate B after deleting A; then retry update/delete/receipt from A | B unchanged, no A payload response, old work never becomes a create |
| Restore before A existed, before A deletion, after B; restore undo | A remains erased; covered B survives when present; missing coverage stays closed |
| Old receipt contains a conflict snapshot or command payload | Erasure scrubs every copy; a payload-free retry remains non-executing |
| Pull across deletion/recreation, pagination, compaction | Ordered heads and cursor; no lost erase marker or stale overwrite |
| Generation/account changes during request or response | No cross-account effect; epoch check preserves newer session state |
| Client reopen/upgrade/downgrade, edits during in-flight create | Immutable retries, no inferred incarnation, preserved drafts/quarantine |
| Unknown collection/marker/version, forged identity, exhausted revision | Rejection before SQL effect; no v1 fallback or false erasure coverage |
| Valid record IDs containing punctuation or at maximum length | Creation, receipt lookup, erasure and replay identify exactly the same record |
| Combined account/record/request replay | Account deletion dominates; unrelated accounts and request retention unchanged |

Use real disposable SQLite and actual SQL effects for the joined test, plus crash tests at the
durable boundaries. A mocked transport alone does not meet acceptance. Preserve the existing 241
tests and run the repository's full check. These tests do not prove distributed D1 authority,
real provider authentication or physical-device behavior.

## Small delivery steps

1. Completed locally: strict isolated record schemas and 14 contract tests. No route or coverage change.
2. Add local create/update identity and idempotency, then ordinary erase/recreate through the
   witnessed path. Test crashes, receipts and restoration before enabling local pull coverage.
3. Connect durable client state and the local record transport; test quarantine and retry flow
   end to end. Keep current v2 intact rather than overloading its v1 inner types.
4. Add retained-marker support only after its independent lineage and authorization tests pass.
5. Separately design additive production migration/backfill, exact indexes and query budgets,
   authority serialization, old-writer exclusion and host upgrade. Existing rows need a covered
   baseline; old published migrations and deployment pins are immutable during these local steps.

Production cannot allow unprotected v1 writers alongside protected record erasure. Deployment
must prove writer exclusion, migration coverage and client compatibility before opening access.
Rollback of local experiment code is straightforward because it has no production migration;
after a real cutover, rolling back Worker code cannot reopen v1 or discard erasure history.
Provider topology, fleet rollout and physical-device evidence remain separate release gates.
