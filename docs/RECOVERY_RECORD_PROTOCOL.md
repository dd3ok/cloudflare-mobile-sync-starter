# Record incarnation: bounded implementation design

Current decision (2026-09-15): **expansion paused; design and tests preserved**.
Follow [the delivery status](./RECOVERY_DELIVERY.md) before treating the steps below as active work.

Status: schemas, local record SQL/replay, portable durable client integration and the fixed
synthetic retained-marker slice implemented, 2026-09-14. Real product policy/codec integration,
physical host adapters and production integration remain pending.
This follows [ADR 0020](./adr/0020-explicit-record-incarnation.md). Existing v1, experimental v2,
deployment locks and migrations remain unchanged. The behavior below remains required unless
explicitly identified as locally tested.

The opt-in `@cloudflare-mobile-sync/api-contract/recovery-records` entry point now defines strict
single-command apply and pull envelopes, explicit create/update/erase/retain, incarnation-bearing heads
and payload-free pending/mismatch/erased outcomes. Its 14 tests cover malformed inputs, protocol
separation, ownership-field injection, revision overflow, JSON limits and pull-page structure.
Initial collection coverage is exactly `notes-v1`. Required pull fields are numeric cursor/limit
and that collection; they are neither coerced nor defaulted. Active records may contain JSON null;
erased records require null, with a separate optional strict `marker` for retained erasure.
With `M = Number.MAX_SAFE_INTEGER`, update/recreation preconditions
stop at `M - 2`, live heads at `M - 1`, and erased heads at `M`. This leaves one revision for
deletion. A final erased head remains readable but cannot be recreated at that key.
The local writer also reserves one future change cursor for every live record. Production
storage-capacity planning remains pending; schema validation cannot enforce database-wide limits.

Schema validation is not authorization or replay protection. The local module checks the selected
synthetic session, exact context, stored incarnation and precondition under the lab lock. It
bounds pull by account, collection, cursor and limit. The portable client correlates responses in
the separate record protocol. Production authentication remains pending; the existing v2
transport's coverage rejection stays in place.

## Completed local record slice

`RecoveryLab.connectRecords(sessionId)` exposes `context()`, `apply({context,command})` and
`pull({context,query})`. Session selection is privileged synthetic setup, not real authentication.
The `record-store.mjs` implementation owns five APP_DB tables: current heads, changes, receipts,
lifetime ancestry and cursor watermarks. They are created only in new disposable labs; an older
lab is never silently upgraded. Existing signed snapshot/hash verification and the five-file
recovery layout are reused. No published migration or Worker SQL implementation was changed.

Create/update atomically save the server-assigned incarnation, payload, change and receipt.
An active retry compares canonical JSON including payload. Erasure scrubs command and result
payloads in receipts; after scrubbing, changed non-content parameters still fail but a payload
change on the same erased request can only return `erased`, never execute again.
Erasure actions bind the complete payload-free erase command, creation revision and predecessor
in the existing witnessed history. `erase` returns `erased` after verified application and
completion, or `pending` after a durable intent whose processing was interrupted. Reads/writes
are conservatively fenced across the local record module while any record erasure is pending.
The exact request or internal `resume` can reconcile it; expired authentication is not renewed.

Replay reconstructs missing erased heads in lifetime order, preserves proven descendants and
scrubs only the erased incarnation. Every active receipt/SQL change is checked against coverage
before being served. Account deletion cascades through all five tables. Old `putNote`/v2 SQL and
the new store cannot be mixed for one account. The new action discriminator accepts the same
punctuation/length limits as the new contract without widening legacy erasure actions.

The 36 new SQLite tests cover lost responses and actual process exits during create/update,
eight erasure boundaries, four restore boundaries, two-process create/recreate and update/erase
races, repeated lifetime replay, restore undo, isolation, immutable retries, suppressed SQL
effects, missing coverage, expired-session reconciliation and capacity limits. A repeated-lifetime
restore regression failed before the ancestor-advancement fix and passed afterward. Erasure
assertions concern logical SQL contents and replay, not physical overwriting of SQLite pages.

Validation for this slice: full `pnpm check` passed on Node 24.18.0 (291 tests, typecheck,
lint, builds and secret scan). The 36 new record tests also passed on Node 22.16.0.

## Completed portable client slice

The separate `@cloudflare-mobile-sync/client-core/recovery-records` export provides
`createRecordSyncState`, `parseRecordSyncState`, `activateRecordSession`, `suspendRecordSync`,
`enqueueRecordCommand` and `syncRecordOnce`. Its port takes the same context/apply/pull envelopes
as the local record module. It introduces no HTTP routes, dependencies or changes to v1/v2 types.
The existing client ESM links now include `.js` so the compiled opt-in subpath loads in Node.

One call checks context before selecting uploads, persists an immutable command's attempted flag,
attempts at most one command, then fetches at most one page. A `pending` erase returns without a
pull or retry loop; the host owns retry scheduling/backoff. Ambiguous failures and cancellation
leave the same operation ID pending. Only authoritative context/auth failures quarantine the whole
view; coverage, witness and network failures retain it. A stale operation's response cannot alter
or quarantine a later session, including fresh activation of the same account.

The host supplies atomic, serialized durable transactions and calls `parseRecordSyncState` on load
and before commit. `record-sync-1` persists context, epoch, command history, records, conflicts,
cursor, retired identities, per-key watermarks and quarantine. Retired identities and watermarks
contain no payload; they prevent delayed active responses from resurrecting erased data while a
payload-free acknowledgment is waiting for its authoritative pull marker. Same-cursor responses
must agree with cached content. Unknown formats and inconsistent active identities fail without
rewriting the store. The optional explicit legacy JSON import preserves the original bytes in
`legacyArchive`; it does not upgrade or activate the legacy queue. Use a separate store key/file
for this opt-in format so older v2 hosts cannot read it as their unversioned state.

Keep one immutable command per key in flight; further edits remain in host-owned drafts until
the server identity is known. Obsolete commands and conflicts are quarantined for host review,
never turned into a create. Quarantine is local preservation, not secure deletion of offline
copies. There is no automatic garbage collection of command IDs, retired identities or quarantine;
storage limits and any later retirement policy must preserve these fences.

The joined `record-client-connection.test.mjs` tests use the actual local record server and a
separate persistent SQLite client file. Its test-only adapter translates exact session/context
errors to `RecoveryRequiredError`; it is not a shipped authentication or mobile storage adapter.
The 50 cases cover response loss/reopen, create/update/erase/recreate, snapshot restore, account
isolation, delayed responses and handshakes, concurrent retry/pull, pending erasure, conflict
retirement, malformed envelopes/pages, pagination, cancellation, version/corruption rejection and
preserved drafts. Existing server process-exit tests remain part of the full check; client tests
reopen the real SQLite file and simulate delayed/lost responses rather than claiming device crashes.
One regression first failed when a concurrent pull erased a just-created incarnation before its
accepted response arrived: the command disappeared instead of reaching quarantine. The client now
preserves that command for review while retaining the erased head; the regression passes.

Validation for the client slice: full `pnpm check` passed on Node 24.18.0 (341 tests,
typecheck, lint, Worker dry-run, Expo web export and secret scan). All 50 new joined tests also
passed on Node 22.16.0. A compiled package-export probe passed on both versions and verified
that the new API is available only through its opt-in subpath. `git diff --check` passed.

## Existing protocol gap and scope boundary

`packages/api-contract/src/index.ts` wraps v1 mutations and records in a recovery context.
`packages/client-core/src/recovery.ts` checks generation and client epoch, but has no record
incarnation. `experiments/account-recovery/sync-connection.mjs` permits synthetic note puts/pulls
and rejects erasure coverage. Its SQL puts do not assign the lab's separate record identity.
`erasure.mjs` compacts by revision; that is safe only within its tested synthetic monotonic model.
Do not remove the coverage rejection merely because a request gains an incarnation field.
The legacy lab erasure action accepts fewer record-ID characters than `recordIdSchema`; the new
`record-incarnation` action resolves this for the separate local record store. Legacy mixed writes
remain rejected rather than trying to infer a shared baseline.

Start with synthetic `notes-v1`, ordinary create/update/delete and the existing durable SQLite
test store. Add no production route, authentication adapter, provider resource or published
migration. Retained support is limited to the fixed synthetic target described below.
Keep the existing account/request-detail replay and local-only product data outside this change.

## Completed synthetic retained-marker slice

`retain` carries the same operation ID, incarnation and CAS revision as `erase`, plus `marker`.
It reuses the existing `retainedLineageTombstoneSchema` and rejects self ancestry. The marker
contains only the reviewed version, account-slot key, lineage/version IDs, ancestors, canonical
timestamp, `{state:"deleted"}` and null consent. Unknown fields, content and consent values fail.
Its completion/retry returns payload-free `erased`; the exact marker is delivered by pull on a
`deleted:true`, `payload:null` head. It is never an ordinary active payload. The client persists
that marker through the existing command, quarantine and cursor machinery without a new loop.

`retained-record-policy.mjs` owns one fixed local baseline: `notes-v1` / `retained-lineage`,
namespace `synthetic`, schema `synthetic-lineage-v1`, envelope version 1. Its synthetic active
codec models an active value and consent for erasure tests; it is not a real product codec.
The account-slot key must match SHA-256 of `synthetic:<authenticated account generation>`.
No caller or environment variable can register targets or substitute schema/namespace/version.
Other retained targets stay rejected. Ordinary note erasures remain unchanged; this reserved
target requires `retain` so ordinary erase cannot discard its product-lineage marker.

Create/update at that target require an active envelope; generic marker-shaped puts fail.
Update and retain must preserve the current product lineage, use a fresh version and name the
current version as an ancestor. Product lineage and server incarnation are checked independently;
the marker may not use a server incarnation in place of the stored lineage. Previously observed
versions evidenced by stored active heads or retained marker heads/ancestry cannot be reused,
including across incarnations. Initial creation requires an empty ancestry. Recreation needs
both the exact erased server head and the same product lineage, with that marker's deleted
version in the candidate's bounded ancestry (at most 64). It creates a new server incarnation.
Missing ancestry is rejected, never extended or silently rebased. This does not claim an unlimited
registry of versions whose evidence was already scrubbed or dropped from bounded ancestry.
The host still owns decisions about drafting/reusing content; no automatic reattachment is added.

Target/account/schema policy is checked before receipt lookup; lineage transitions run after CAS
matches and before intent. A conflict creates no erasure. The existing witnessed action binds
the complete retain command, including its exact marker, server incarnation and lifetime ancestry.
Interrupted work uses the same pending/retry/internal-reconciliation path as ordinary erasure.
Replay verifies that policy and marker without inventing a new timestamp or product lineage,
removes obsolete payloads and preserves proven later incarnations. Receipts keep no former
content, while their immutable non-content metadata binds the original marker. Account erasure
still dominates all record state. No expiry or garbage collection of these fences is introduced.

New disposable labs add a nullable `marker` column to their record heads and changes, separate
from content. An older lab lacking these columns is rejected at the record boundary; there is
no silent upgrade or production migration. Preserve earlier labs and use their source revision
to inspect them. The existing v1/v2 contracts are unchanged. This extends the unshipped opt-in
record schema: earlier strict record readers reject retain commands/marker heads. Keep the
dedicated record store and matched adapter revision; it is not a rolling-upgrade compatibility
claim. Published migrations, deployment pins and mounted HTTP routes remain unchanged.

Five new contract tests, 33 server SQLite tests and seven joined client tests cover strict marker
shape, independent lineage, account/target authorization, rejected CAS, generic-write bypass,
version/lineage reuse, all eight process-exit boundaries, cross-process retain/update races,
old-format rejection, marker corruption, repeated lifetime restore/undo and account dominance.
The client cases cover persistent marker/recreation, lost completion responses, pending/reopen,
delayed old markers, restore quarantine, malformed pull and rejected generic marker uploads.
These are synthetic local results; they do not establish real product, provider or device evidence.

The same-lineage follow-up adds 24 server tests (57 retained server tests total): all context
fields before effects and receipt replay, erased incarnation/revision mismatches, exact receipt
retry after reopen, changed consent under one ID, 64-version ancestry bounds, known historical
version reuse, IGNORE/ABORT at every record write table, two-process recreation with identical
and different operation IDs, and process death before/after the record commit. IGNORE of the
head update leaves zero affected rows; verification throws and rolls back lifetime, change,
cursor and receipt effects together. A stale expected head may record a rejected receipt but
never creates a live head or lifetime. The lab's SQLite transaction and coordinator prove this
local behavior; they are not a distributed D1 CAS or authenticated HTTP implementation.

Same-lineage follow-up validation: Node 24.18.0 `pnpm check` passed with 410 tests,
typecheck, lint, Worker dry-run, Expo web export and secret scan. No package contract,
dependency lock, published migration or production HTTP route was changed.

Validation for this slice: full `pnpm check` passed on Node 24.18.0 (386 tests, typecheck,
lint, Worker dry-run, Expo web export and secret scan). The 33 new server tests and seven new
joined client cases also passed on Node 22.16.0. `git diff --check` passed. The existing page
fixture's timeout is now 15 seconds because it performs 53 independently durable server writes;
its page-size, cursor and reopen assertions are unchanged. An initial concurrent validation run
hit the former five-second test timeout; the complete final check passed after this adjustment.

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
| `retain` | Same CAS/identity, plus the exact allowed marker and authorized product lineage transition | Same witnessed erasure, with the immutable marker attached to the erased head |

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

The local retained slice above now validates the existing approved marker envelope and synthetic
product lineage independently from server incarnation, binds both to erasure intent, and rejects
generic marker writes at its target. Real product codecs/policies and production transport remain
unimplemented. Do not generalize either legacy fixture equality or the new synthetic active codec
to real products. Each real target still needs its own approved lineage and authorization evidence.

## Risk checks and acceptance

These cases remain the expansion criteria. Local record tests now cover SQL, retries, races and
ordinary-erasure replay described above; the joined client tests cover durable transitions.
The synthetic retained-marker cases above also pass; real product marker integration remains
pending. None of these local cases establishes production authority or device evidence.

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

### Explicit target wire shapes

`createScopedRecordRecoverySchemas({ collection, recordId })` from the existing
`api-contract/recovery-records` entry point builds the same strict request and response schemas
for exactly one target. Supply the target from trusted deployment configuration, never request
parameters. Configuration is validated and copied; changing the caller's object cannot widen it.
Existing exports retain their `notes-v1` literal type and behavior. No Worker route, client state,
store or default target is changed by constructing these schemas.

This factory validates wire shape only. A parsed context is not an authenticated or expected
context; a parsed response is not correlated with a pending operation. Generic active payloads
still require the host codec, and retained targets require their own marker, consent, lineage,
ordinary-erase exclusion and authorization policy before any effect. The synthetic store/client
cannot accept a real target merely because this factory accepts its shape. Deployment and product
integration remain separate gates, with no cast to the default synthetic command types.

Six contract tests cover exact command/result/pull targets, existing default behavior, invalid or
mutable configuration, strict envelopes, revision bounds, marker privacy and cursor constraints.

### Delivery status

1. Completed locally: strict isolated record schemas and 14 contract tests. No route or coverage change.
2. Completed locally: create/update identity and idempotency, ordinary erase/recreate through
   witnessed history, local pull, process-exit/restore tests and old-writer exclusion.
3. Completed locally: separate durable record-client state and local transport connection, with
   quarantine, immutable retry and stale-response tests against real SQLite. Current v2 stays intact.
4. Completed locally: fixed synthetic retained target, actual strict marker envelope, independent
   lineage/authorization, server replay and durable client tests. Real product integration is gated.
5. Separately design additive production migration/backfill, exact indexes and query budgets,
   authority serialization, old-writer exclusion and host upgrade. Existing rows need a covered
   baseline; old published migrations and deployment pins are immutable during these local steps.

Production cannot allow unprotected v1 writers alongside protected record erasure. Deployment
must prove writer exclusion, migration coverage and client compatibility before opening access.
Rollback of local experiment code is straightforward because it has no production migration;
after a real cutover, rolling back Worker code cannot reopen v1 or discard erasure history.
Provider topology, fleet rollout and physical-device evidence remain separate release gates.
