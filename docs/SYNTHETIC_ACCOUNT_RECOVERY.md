# Synthetic account recovery experiment

The resulting design is recorded in [ADR 0019](./adr/0019-fence-restoration-with-independent-erasure-history.md)
and [the recovery contract](./RECOVERY_CONTRACT.md). These remain implementation requirements;
the characterization tests below do not demonstrate that the new policy is implemented.

A separate [persistent local engine](../experiments/account-recovery/README.md) now implements
the first account-recovery slice with crash and concurrency tests. It supplements these original
characterization tests; it does not turn their remaining record/client gaps into passing safety claims.

The local fixture in `apps/worker/test/account-recovery-fixture.test.ts` explores account-generation deletion after a hypothetical pre-deletion snapshot restore. It uses the actual D1 migrations and local Workers Vitest runtime, with synthetic identities only. It neither restores a remote database nor implements an operator recovery command.

## What the fixture checks

- Exact internal user IDs identify deleted generations. Reapplying those IDs twice preserves an independently created generation with the same provider subject.
- User deletion cascades through accounts, sessions, linked mobile handoffs and sync rows. A control account's data remains readable.
- A D1 batch rolls back earlier deletions when a later delete aborts. A final constrained insert also rejects a silent ignored deletion and rolls back earlier changes. Removing the injected failure permits retry.
- Scope, database generation and content must match an independent fixture checkpoint before mutation. A truncated input with its own correctly recomputed digest still fails.
- The existing account deletion function without a receipt remains strict when the account is already absent. Recovery idempotency exists only in the test helper.

The fixed in-memory ledger and checkpoint are test inputs, not proof of durable recording, completeness, independent storage or crash-safe sequencing. The guard table exists only in isolated test storage; no production migration or runtime behavior changed. Recovery replay does not mint new account-deletion receipts.

## Known gaps characterized by passing tests

1. A client cursor ahead of the restored database receives no changes and keeps that cursor. Passing this test records the existing gap; it does not make recovery synchronization safe.
2. Account-generation replay cannot remove a previously deleted record belonging to a surviving account unless record deletion is represented separately. The fixture's restored note illustrates this boundary; product-specific retained-profile payloads still require a separate product compatibility test.
3. Native auth attempts have no user foreign key and survive account replay. Linked sessions/handoffs are removed, but this does not demonstrate invalidation of every restored authentication artifact.

Before an operational recovery design can be approved, define durable native/web deletion recording and failure sequencing, independently verifiable coverage, retention/access ownership, client recovery signaling, per-record deletion handling and treatment of unscoped authentication attempts. Then run an isolated remote rehearsal with explicit instance/generation, writer shutdown, bookmark, rollback and owner authorization. Local fixture success does not authorize production restoration, deletion or host release.

## Reproduce

Use the repository-pinned pnpm and supported Node version, install from the frozen lockfile, and run `pnpm check`. The worker test command can also select this file with `pnpm --filter @cloudflare-mobile-sync/worker test test/account-recovery-fixture.test.ts` after package builds. Use an isolated home/config directory with no provider credentials or `.dev.vars`; all D1 activity for these tests is local.

The implementation follows Cloudflare's [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), [local D1 development](https://developers.cloudflare.com/d1/best-practices/local-development/) and [foreign key behavior](https://developers.cloudflare.com/d1/sql-api/foreign-keys/). Local transactional tests do not replace an explicitly authorized remote recovery rehearsal.
