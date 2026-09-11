# Local account recovery engine

This is executable local recovery code for synthetic data, not a deployed feature. It uses
four persistent SQLite files and the real APP_DB migrations. No Worker route, provider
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
The four files model distinct commit/failure roles in this local experiment; they are not a
prescribed four-database production topology. Full-history verification is deliberately bounded
to small synthetic datasets and must not be copied into a production request path as-is.

Next, validate one account-deletion integration path before adding web deletion, record erasure
or client recovery. Each change must name its observable outcome and its failure test. Keep the
existing crash, integrity and new-account protection tests; reduce duplicate implementation,
not the checks that prevent data loss.

## Implemented behavior

`RecoveryLab` exposes `requestDeletion`, internal `resume`, `snapshot`, `recoverSnapshot`,
generation-checked synthetic `putNote`, aggregate `status` and `close`. `createRecoveryLab`
requires a new directory; missing components during reopening are errors, not bootstrap requests.

- `app.sqlite` uses every existing APP_DB migration without changing published migration files.
- `history.sqlite` stores append-only account deletion intents and idempotent completion records.
- `witness.sqlite` holds a separately committed prefix checkpoint, the lab-only HMAC key,
  registered snapshot hashes, the recovery generation and a persistent admission fence.
- `coordination.sqlite` provides a SQLite writer lock held across each complete lab admission
  and effect. Separate processes use the same lock. A process termination releases the lock
  without rolling back previously committed intent/witness/application steps.

An intent binds the instance, database lineage, baseline, sequence, operation ID and exact user
generation. Chained hashes and keyed authentication detect content alteration; the independently
stored prefix detects truncation/rollback. Authorized but not-yet-witnessed intent is recoverable,
but cannot cause APP_DB deletion. Identical retries do not append a second intent. A changed
target for the same key is rejected.

Normal deletion creates the caller receipt and removes the exact user in one local transaction.
Surviving user or dependent rows abort that transaction. The receipt's original expiry is retained
on retry; account replay during snapshot recovery creates no new caller receipt. Provider
disconnect remains unconfirmed. An unfinished intent prevents that generation's further writes;
unwitnessed history conservatively prevents all lab note writes.

Snapshot recovery commits its closed fence before any restore work, validates the full history
and registered snapshot, restores only APP_DB, replays all accepted account intents, clears all
sessions/native attempts/legacy handoffs/verification rows, then opens the lab with a fresh
generation. Failed or interrupted recovery stays closed. A retained authority object refreshes
its APP_DB connection under the lock so it cannot serve cached pre-restore state.

## Verification

The 28 tests include actual child-process termination (exit 86 without cleanup) at eight deletion
and four recovery boundaries; SQL ABORT and IGNORE failures; witness outage; wrong scope/target,
missing/stale authorization; altered/truncated/gapped history; altered snapshots; concurrent
reconciliation by four processes; snapshot restore and restore-undo; new account generation
preservation; stale generation/session rejection; and receipt expiry stability.

These are behavior and persistence checks, not mocks of the storage interface. Fixtures and fault
injection helpers are separate from the engine. The demo is an additional end-to-end local run.
`pnpm test` includes these tests, so the required `pnpm check` runs them automatically.

## Existing account function connection

`account-connection.mjs` now calls the actual Worker `deleteAccountData` and
`readAccountDeletionReceipt` functions. `connectAccountDeletion(lab)` supplies
asynchronous `request` and privileged `resume` operations under the same local coordination lock.
It validates operation IDs with the existing contract before recording intent and reuses
the existing intent, witness and completion implementation; it does not duplicate
the Worker's deletion SQL. The small SQLite wrapper supports only the D1 calls used by account.ts.

`pnpm test:recovery:connection` runs nine integration tests through the existing Vitest toolchain
(which loads the Worker's TypeScript). They cover validated receipts, witness failure before
deletion, SQL ABORT/IGNORE rollback, lost response/retry with a replacement account, rejected
authorization/invalid operation IDs, expired receipts and an overlapping call while the first operation awaits.
Package builds must be available; `pnpm check` builds them before running these tests.

This connects the server-side deletion function in the local experiment, not its HTTP route or
real authentication adapter. An expired or missing caller receipt is not silently replaced by
this connection; the existing function rejects that retry and the intent remains for separate
recovery reconciliation. The original 28 tests still exercise the broader local recovery model.

## Boundaries that remain unimplemented

- **Authentication adapter:** session IDs select synthetic authenticated sessions locally. They
  are not bearer credentials and must never become a public endpoint's authentication scheme.
  `resume` is privileged recovery authority, not an unauthenticated deletion/status API. Real
  native/web ingress and pending-response semantics are not connected.
- **Production authority:** the four files share one filesystem. Their separation tests independent
  commits and rollback detection, not offsite durability or independently administered access.
  Simultaneously restoring history and witness, stealing the HMAC key, bypassing the lab lock,
  host power loss or a torn filesystem copy are outside the proven fault model. No claim of
  distributed D1 transactions or Worker concurrency protection is made.
- **Coverage:** the lab establishes a synthetic baseline and records only whole-account deletion.
  Record incarnation/retained-marker replay and independently preserved request-detail erasures
  are not implemented. The local `open` status must not be used to reopen a real service.
- **Client recovery:** server-side lab generation checks reject stale uploads. Actual versioned
  transport, client pending-queue quarantine, local-only data preservation and Host Application
  stale-response fencing still need integration tests. No existing client behavior changed.
- **Deployment:** real restore points, retention owners, protected witness service, remote synthetic
  rehearsal and physical-device evidence remain deployment/product tasks. Existing v1 recovery
  gates in ADR 0019 remain in force.

See [the recovery contract](../../docs/RECOVERY_CONTRACT.md) for the full intended scope.
The persistence implementation uses Node's built-in
[SQLite API](https://nodejs.org/api/sqlite.html); it is not a substitute for the D1 adapter and
remote failure tests required before deployment.
