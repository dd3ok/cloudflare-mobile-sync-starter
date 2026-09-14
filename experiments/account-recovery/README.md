# Local account recovery engine

Current decision (2026-09-15): **expansion paused; experiment preserved**.
See [the delivery status](../../docs/RECOVERY_DELIVERY.md) for the boundary on further integration.

This is executable local recovery code for synthetic data, not a deployed feature. It uses
five persistent SQLite files and the real APP_DB/REQUEST_DB migrations. No Worker route, provider
configuration, D1 binding or client package imports it.

Run with the pinned pnpm and supported Node (validated with Node 24.18.0):

```sh
pnpm recovery:demo
pnpm test:recovery
pnpm test:recovery:connection
pnpm check
```

The demo creates a fresh directory under `.work/recovery-lab-demo-*`, seeds two fake accounts,
interrupts deletion after independently recording its intent, reopens the files, resumes deletion,
restores an older application snapshot and reapplies the deletion. The result should report one
remaining control account, zero restored sessions and a changed recovery generation. It never
opens an existing production database. Generated files remain local and ignored by Git.

## Keep the next changes small

Keep the engine in one module until a concrete second caller needs a separate implementation.
Do not add a generic storage framework, queue or new dependency for anticipated future needs.
The files model distinct commit/failure roles in this local experiment; they are not a
prescribed production topology. Full-history verification is deliberately bounded
to small synthetic datasets and must not be copied into a production request path as-is.

The account connection, local erasure replay and opt-in portable client now have separate
behavior tests. Each further change must name its observable outcome and failure test. Keep the
existing crash, integrity and new-account protection tests; reduce duplicate implementation,
not the checks that prevent data loss.

The opt-in record client (`client-core/recovery-records`) is connected to `connectRecords` by the
test-only `record-client-connection.test.mjs` adapter. Its 57 tests use a separate real SQLite
client file, immutable commands and explicit format validation to check reopen/retry, quarantine,
restore, delayed responses and preserved drafts. The host owns the production durable store and
authenticated port. One call attempts one command and one page; pending erasures require host
backoff. See [the record protocol status](../../docs/RECOVERY_RECORD_PROTOCOL.md).

The new fixed synthetic `notes-v1` / `retained-lineage` target reuses the strict retained marker
envelope and validates its product lineage separately from server incarnation. Only `retain`
may delete that target; ordinary notes keep their existing erase path. The lab's active envelope
codec is synthetic and must not be copied into a real product. Thirty-three additional server
tests cover authorization, bypass/reuse rejection, eight process-exit points, concurrent writers,
restore/undo, corruption and account dominance; seven of the joined client tests cover markers.
New labs have separate marker columns. Earlier lab files stay preserved and require their earlier
source revision for inspection, because no automatic schema migration is performed.

The same-lineage follow-up keeps the product lineage through intentional recreation while
assigning a new server incarnation. It requires the exact erased head and that deletion version
in the candidate's bounded ancestry. Twenty-four more server tests (57 retained tests total)
cover recreation races, exact retries, context mismatches, write rollback and process death.
This remains the synthetic target, not a real product codec or consent-confirmation adapter.

## Implemented behavior

`RecoveryLab` exposes `requestDeletion`, internal `resume`, `snapshot`, `recoverSnapshot`,
generation-checked synthetic `putNote`, `eraseRecord`, privileged `purgeRequest`, aggregate `status`
and `close`. `createRecoveryLab`
requires a new directory; missing components during reopening are errors, not bootstrap requests.

- `app.sqlite` uses every existing APP_DB migration without changing published migration files.
- `requests.sqlite` applies the existing REQUEST_DB migrations in an isolated synthetic database.
- `history.sqlite` stores append-only account/record/request-detail erasure intents and completion.
- `witness.sqlite` holds a separately committed prefix checkpoint, the lab-only HMAC key,
  registered snapshot hashes, the recovery generation and a persistent admission fence.
- `coordination.sqlite` provides a SQLite writer lock held across each complete lab admission
  and effect. Separate processes use the same lock. A process termination releases the lock
  without rolling back previously committed intent/witness/application steps.

An intent binds the instance, both database lineages, baseline, sequence, operation ID, action and
exact target generation. Chained hashes and keyed authentication detect content alteration; the independently
stored prefix detects truncation/rollback. Authorized but not-yet-witnessed intent is recoverable,
but cannot cause APP_DB deletion. Identical retries do not append a second intent. A changed
target for the same key is rejected.

Normal deletion creates the caller receipt and removes the exact user in one local transaction.
Surviving user or dependent rows abort that transaction. The receipt's original expiry is retained
on retry; account replay during snapshot recovery creates no new caller receipt. Provider
disconnect remains unconfirmed. An unfinished intent prevents that generation's further writes;
unwitnessed history conservatively prevents all lab note writes.

Snapshot recovery commits its closed fence before any restore work, validates the full history
and registered snapshots, restores APP_DB, REQUEST_DB or both, replays all accepted erasure intents, clears all
sessions/native attempts/legacy handoffs/verification rows, then opens the lab with a fresh
generation. Failed or interrupted recovery stays closed. A retained authority object refreshes
its database connections under the lock so it cannot serve cached pre-restore state.

This expanded lab uses a new five-file format and action-authenticated history. It never upgrades
the earlier four-file fixtures in place. Preserve those fixtures and use source commit `65ff382`
to inspect them; create a fresh directory for the new format. There is no production migration.

## Verification

The 28 base-engine tests include actual child-process termination (exit 86 without cleanup) at eight deletion
and four recovery boundaries; SQL ABORT and IGNORE failures; witness outage; wrong scope/target,
missing/stale authorization; altered/truncated/gapped history; altered snapshots; concurrent
reconciliation by four processes; snapshot restore and restore-undo; new account generation
preservation; stale generation/session rejection; and receipt expiry stability.

Thirty-six additional erasure tests exercise the same eight termination points for record deletion
and request purging, plus interrupted request restore, CAS and authorization failures, witness
outage, retained-marker validation, later incarnation preservation, SQL ABORT/IGNORE, retention
eligibility, and APP_DB-only/REQUEST_DB-only/combined restore and undo.
They also cover snapshots older than the accepted erasure revision, snapshots before record
creation, mutation ABORT/IGNORE rollback and action-kind tampering. Replay emits the deletion
marker above the accepted revision boundary, and missing restored identity never permits an
erased key to allocate a replacement incarnation implicitly.

These are behavior and persistence checks, not mocks of the storage interface. Fixtures and fault
injection helpers are separate from the engine. The demo is an additional end-to-end local run.
`pnpm test` includes these tests, so the required `pnpm check` runs them automatically.

## Existing account function connection

`account-connection.mjs` now calls the actual Worker `deleteAccountData` and
`readAccountDeletionReceipt` functions. `connectAccountDeletion(lab)` supplies
asynchronous `request` and privileged `resume` operations under the same local coordination lock.
It validates operation IDs with the existing contract before recording intent and reuses
the existing intent, witness and completion implementation; it does not duplicate
the Worker's deletion SQL. The small SQLite wrapper supports the SELECT/run/batch calls used by
account.ts and sync-repository.ts; it does not emulate every D1 operation.

`pnpm test:recovery:connection` runs the account and sync integration tests through the existing Vitest toolchain
(which loads the Worker's TypeScript). They cover validated receipts, witness failure before
deletion, SQL ABORT/IGNORE rollback, lost response/retry with a replacement account, rejected
authorization/invalid operation IDs, expired receipts and an overlapping call while the first operation awaits.
The actual asynchronous account connection also terminates a child process at all eight deletion
boundaries, reopens in another process, verifies unchanged receipts and replays a pre-deletion snapshot.
The connection rejects a record-erasure operation ID rather than interpreting it as account deletion.
Package builds must be available; `pnpm check` builds them before running these tests.

This connects the server-side deletion function in the local experiment, not its HTTP route or
real authentication adapter. An expired or missing caller receipt is not silently replaced by
this connection; the existing function rejects that retry and the intent remains for separate
recovery reconciliation. The original 28 tests still exercise the broader local recovery model.

## Record, request and client behavior

Record erasure validates the exact synthetic account, stored incarnation and CAS revision before
appending intent. Writes to an erased incarnation are denied. Replay removes old record/change/
receipt payloads while preserving a deliberately seeded later incarnation. Retained markers use
the actual strict API schema and a synthetic namespace/lineage binding; this is not validation of
a product-specific recreation policy. The lab keeps revisions monotonic across incarnations.
It has no public operation that lets an old upload allocate a new incarnation.

Request purge derives eligibility from persisted terminal status and purge time, independently
records intent, deletes request details and updates retained evidence in one request transaction.
The original request-purge ledger in APP_DB is not the authority for this replay. Automatic
expiry/closure of pending portal cases remains owned by the existing production request module.

`packages/client-core/src/recovery.ts` implements opt-in v2 transport, durable host-store
transactions, context checks before pending uploads, quarantine, fresh-session activation and
atomic response-epoch checks. Tests use a real persistent SQLite host adapter, including reopen,
local-only data preservation, stale handshake/push/pull/retained results, cancellation and conflicts.
The production host must still implement and verify that durable adapter on a device.

`sync-connection.mjs` connects that transport to the actual Worker sync SQL under the local lab
lock. It accepts synthetic note puts and pulls, rejects missing/stale context and checks account
isolation. It rejects record erasures and accounts with record-erasure history until the
incarnation-aware transport is implemented. It does not mount production HTTP routes.

## Boundaries that remain unimplemented

- **Authentication adapter:** session IDs select synthetic authenticated sessions locally. They
  are not bearer credentials and must never become a public endpoint's authentication scheme.
  `resume` is privileged recovery authority, not an unauthenticated deletion/status API. Real
  native/web ingress and pending-response semantics are not connected.
- **Production authority:** the files share one filesystem. Their separation tests independent
  commits and rollback detection, not offsite durability or independently administered access.
  Simultaneously restoring history and witness, stealing the HMAC key, bypassing the lab lock,
  host power loss or a torn filesystem copy are outside the proven fault model. No claim of
  distributed D1 transactions or Worker concurrency protection is made.
- **Coverage:** the lab establishes a fresh synthetic baseline. Production collection incarnation
  assignment, actual retained-profile recreation and live portal purge integration remain gated.
  The local `open` status must not be used to reopen a real service.
- **Client recovery:** portable behavior and a local transport/store adapter are tested. The actual
  authenticated HTTP adapter, incarnation-aware mutation contract and physical Host Application
  adapter remain unimplemented. Existing v1 clients do not opt in automatically.
- **Deployment:** real restore points, retention owners, protected witness service, remote synthetic
  rehearsal and physical-device evidence remain deployment/product tasks. Existing v1 recovery
  gates in ADR 0019 remain in force.

See [the recovery contract](../../docs/RECOVERY_CONTRACT.md) for the full intended scope.
The [delivery plan](../../docs/RECOVERY_DELIVERY.md) records remaining interfaces and acceptance gates.
The persistence implementation uses Node's built-in
[SQLite API](https://nodejs.org/api/sqlite.html); it is not a substitute for the D1 adapter and
remote failure tests required before deployment.
