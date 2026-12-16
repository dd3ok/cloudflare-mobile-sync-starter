# Recovery delivery plan and acceptance criteria

## Current decision, 2026-09-15

**Expansion paused; implementation and evidence preserved.** Keep existing v1 deletion safeguards
and repair confirmed defects in their owning paths. The remaining recovery integration below is
conditional design reference, not the next required implementation or a requirement to replace v1.
Resume only for a concrete host or operational recovery requirement with an explicitly selected
scope. Existing deployment and restore/reopening gates remain applicable; this pause does not
waive them. Keep the local experiment separate from deployed routes and default host integration.

This plan tracks the complete follow-up to ADR 0019. It does not authorize a deployment.
The existing v1 Worker remains unchanged and must stay closed after an APP_DB restore.
Completion of local experiments is not completion of this plan.

## Implementation status, 2026-09-14

| Area | Implemented and locally tested | Still required for production |
| --- | --- | --- |
| Account connection | Actual account.ts, process-exit recovery at eight boundaries, expired-receipt internal reconciliation | Authenticated native/web pending protocol |
| Erasure replay | Shared witnessed account/record/request-detail history; strict synthetic marker; independent request snapshots | Reviewed production incarnation migration/assignment and actual portal wiring |
| Client | Explicit v2 schemas/transport plus isolated incarnation-aware durable orchestration, immutable commands, quarantine and response fences | Physical host adapter, bounded storage policy and authenticated production transport |
| Sync connection | Actual Worker note put/pull SQL under the lab lock, stale context rejection; durable client queue stays quarantined across restore, reopen and fresh sync | Production authority and mounted authenticated HTTP routes |
| Record protocol | Separate local create/update/erase/retain/recreate SQL, scoped receipts and witnessed replay; 36 ordinary + 33 retained server tests, 57 joined durable-client tests | Real product marker codec/policy, production migration/authority |
| Deployment | Interfaces, failure matrix and release sequence below | Exact target, independent custody, approved plan, remote rehearsal and signed-device evidence |

The lab intentionally returns an unsupported-coverage error for record erasures over its sync
transport. It does not pretend the unversioned v1 mutation shape identifies a record incarnation.
The local `eraseRecord` path takes an explicit stored incarnation; privileged fixture recreation
is not a production endpoint. Existing deployment locks, published migrations and v1 defaults
are unchanged.

## 1. Account deletion connection

Keep the actual `account.ts` deletion and receipt implementation. Authenticate and validate the
exact target before persisting intent; acknowledge the independent witness before invoking it.
Persist completion only after target absence is verified. The independent intent survives receipt
expiry; internal reconciliation never renews an expired public capability.

Acceptance: restart the actual asynchronous connection after process termination before/after
intent, witness, APP_DB commit and completion. Verify rollback before commit, original receipt
identity/expiry on retry, exactly one intent/completion, replacement account preservation and
deletion replay after restoring a pre-deletion snapshot. These are local SQLite tests, not D1
distributed transaction evidence.

Native and web ingress must eventually call this same protocol after their existing authoritative
authorization checks. A web case keeps its original target hash; it may not look up a replacement
account by provider subject. The new response contract distinguishes `pending` from `completed`.
The seven-day caller capability is not the reconciliation credential. Old v1 deletion requests
cannot be routed through the new protocol while retaining their old success semantics.

## 2. Independent authority and writer control

Production requires one per-instance recovery authority, with narrow authenticated commands:
`admit`, `appendIntent`, `acknowledgeWitness`, `complete`, `closeAndDrain`, `replay`, `reopen`.
Do not expose arbitrary SQL or the recovery-store binding to normal application callers.
The authority binds instance, both database lineages, baseline, schema and policy versions,
operation ID, action, exact target generation, sequence and acceptance time in authenticated
history. Do not store tokens, provider subjects or deleted content in it.

Persist reservations and a closed fence across process replacement. A request admitted before
closure must either finish before the drained checkpoint or remain reserved and be reconciled.
An in-memory mutex, a stale replica read or a boolean check before an unrelated D1 write is
insufficient. D1 `batch` is a transaction within one database, not across independent bindings.
The initial D1 authority direction in ADR 0019 still needs a reviewed serialization implementation
and independently administered witness. No production topology is selected by the four-file lab.

Required tests: lost append acknowledgment, witness refusal/rollback, concurrent writers and
closure, authority restart, bounded retries, stale lease rejection, unauthorized commands,
content truncation/tampering, and a drained checkpoint that cannot be substituted by its archive.
Until these pass against the actual authority adapter, HTTP integration must remain unmounted.

## 3. Individual record erasures

The next local step is specified in [the record protocol design](./RECOVERY_RECORD_PROTOCOL.md)
and proposed [ADR 0020](./adr/0020-explicit-record-incarnation.md). The isolated record schemas and
14 contract tests, the local record SQL/replay slice with 36 tests and the joined durable client
slice with 50 tests are implemented. The fixed synthetic retained-target slice adds five contract,
33 server and seven joined client tests. Real product marker and production acceptance remain pending.

Add an append-only migration after 0008 when the production protocol is ready. Maintain a
server-owned record incarnation for `(account generation, collection, record ID)`, plus the
incarnation associated with change and mutation receipt snapshots. A caller cannot supply a
new incarnation merely to bypass an existing erasure. Existing rows require a newly covered
baseline; do not infer missing historical erasures from live rows.

For ordinary deletion and retained tombstones: authorize the user and collection, reserve the
exact incarnation and current revision, validate CAS and the full allowed retained-marker schema,
then append/witness intent before modifying payloads. A CAS conflict creates no effective erasure.
After acceptance, retry the same reservation rather than returning an ordinary conflict.
Block conflicting writes until reconciliation. Creation after a completed deletion allocates
a fresh incarnation; an old upload cannot allocate it implicitly.

Replay removes obsolete payloads from records, changes and receipt snapshots of that incarnation.
For retained markers, propagate only the reviewed payload-free marker, preserving the exact
lineage/version contract. A later legitimate incarnation remains unchanged. Account erasure
dominates that account's record erasures. Unknown collection lineage keeps recovery closed.

Acceptance: real approved marker schema, rejected CAS, interrupted append/apply/completion,
retry after lost response, same-ID recreation, old upload rejection, old payload absence in all
three tables, and restore/undo while retaining a later incarnation. Product-specific reattachment
decisions and codecs belong in the matching product repository.

## 4. Request-detail erasures

Keep the original case ID, REQUEST_DB lineage, policy version and accepted purge boundary outside
APP_DB as well as REQUEST_DB. Preserve the existing terminal-age and pending-expiry rules. A
normal account intent is not permission to purge a still-pending unrelated inquiry.
Append and witness authorized detail erasure before removing request content. The existing
APP_DB `request_purge_ledger` remains the REQUEST_DB-only replay mechanism; it cannot be the
independent authority for an APP_DB restore.

Replay must clear restored request detail rows and mark non-secret request evidence consistently.
Portal reads, operator actions and scheduled purges all stay behind the same recovery fence.
Test APP_DB-only, REQUEST_DB-only, combined restore and undo, witness outage, retained terminal
evidence, unauthorized purge, and new case preservation. Production rollout requires all of
these action categories in the sealed coverage manifest; account-only coverage cannot reopen it.

## 5. Portable client and v2 transport

Use an explicit `recovery-v2` context binding instance, database lineage, Account Generation and
Recovery Generation. `/v2/recovery/context` derives this from the current authoritative session.
Push, pull and retained-tombstone requests and responses carry that exact context. The server
validates it at the data-effect boundary. Missing or unsupported versions fail; no v1 fallback.
An effect-boundary mismatch is HTTP 409 with `{ "code": "RECOVERY_REQUIRED" }` and no data effect.

The portable client establishes context before accessing pending uploads. Persist client state
through a host-supplied atomic transaction: active context, local response epoch, server view,
cursor, pending mutations, conflicts and quarantined views. Local-only product data lives outside
that state. Mismatch atomically quarantines the old view and queue, resets the server cursor,
and requires fresh authentication. Only the host's committed fresh session may activate a new
context. Never automatically reattach quarantined mutations, even to the same provider account.

Every response application checks the captured epoch/context in the same durable transaction
as the local write. A response or handshake from an older session may not modify or quarantine
a newer session. Preserve conflicting local mutations separately from accepted results.
The host must serialize account transitions, increment the epoch on logout, and give local edits
new immutable mutation IDs. Multiple processes must use the same durable transaction authority.

Acceptance: real persistent local store reopen, mismatch before queue read/upload, account and
instance isolation, restore between handshake and push, stale push/pull/retained/handshake results,
cancellation, malformed responses, conflict preservation, local-only data survival, fresh-session
activation at cursor zero, and reject-only behavior on v1. Physical-device application of the
store adapter is a separate product task; a test SQLite adapter is not a shipped mobile adapter.

The separate `recovery-v2-records-1` client slice now covers ordinary record identities through
the local context/apply/pull port. `record-sync-1` uses a separate persisted store; explicit legacy
import archives bytes without activating them. It attempts one immutable command and one pull
page per call, preserves pending erasures across reopen and retires only obsolete incarnation
work. Host drafts are independent. The 50 joined tests exercise real client/server SQLite,
including restore, delayed responses, immutable retries, malformed results and unknown formats.
The fixed synthetic retained target now has seven additional joined tests. Real product marker,
physical-device storage and production HTTP/auth acceptance are still separate.

## 6. Production handoff and release

The private deployment owner must supply an exact product/environment, authority/witness owner,
access boundaries, independently retained checkpoint location, both database lineages, covered
baseline, writer inventory, retention horizon and retired-copy evidence. Missing historical
recovery coverage is not reconstructed by this recovery implementation or by Git refs.

After local implementation and review: produce a clean source commit/tree, pass trusted-source
verification and CI, prepare an immutable release plan in the private deployment repository,
review additive migrations and the reject-only old-client gate, and verify the matching clean
Host Application revision and signed artifact. No existing deployment lock changes automatically.

Only then request approval for the concrete target's resource creation, migration, deployment and
synthetic remote restore/undo. Keep ingress closed through restoration, complete replay, auth-state
invalidation and fresh generation publication. A failure stays closed; replay is resumable.
Rolling Worker code back does not authorize replaying old data or reopening with a previous
generation. Production-signed physical-device results and exact release evidence remain required.

Official references checked 2026-09-12: [D1 batch transactions](https://developers.cloudflare.com/d1/worker-api/d1-database/),
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), and
[Workers testing](https://developers.cloudflare.com/workers/testing/vitest-integration/).
