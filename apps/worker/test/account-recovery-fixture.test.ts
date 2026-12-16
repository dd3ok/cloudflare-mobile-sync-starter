import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { deleteAccountData } from "../src/account";
import { sha256Hex } from "../src/crypto";
import { pullChanges } from "../src/sync-repository";

// Synthetic recovery hypothesis only. This is not an operator recovery API or durable ledger.
const ledger = { instance: "fixture", generation: "snapshot-1", ids: ["old-a", "old-b"] };
type FixtureLedger = typeof ledger;
const now = "2026-01-01T00:00:00.000Z";

async function seedUser(id: string, subject = id) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(id, id, `${id}@example.test`, now, now),
    env.DB.prepare(
      `INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt)
       VALUES (?, ?, 'google', ?, ?, ?)`,
    ).bind(id, subject, id, now, now),
    env.DB.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(id, `fixture-${id}`, id, "2099-01-01T00:00:00.000Z", now, now),
    env.DB.prepare(
      `INSERT INTO sync_mutations
       (user_id, mutation_id, collection, record_id, operation, base_revision, payload, created_at)
       VALUES (?, ?, 'notes-v1', 'note', 'put', 0, '{"text":"snapshot"}', ?)`,
    ).bind(id, id, now),
  ]);
}

async function seedSnapshot() {
  for (const id of [...ledger.ids, "control"]) await seedUser(id);
  await env.DB.prepare(
    `INSERT INTO mobile_auth_handoff
     (id, audience, code_challenge, code_hash, session_cookie, session_expires_at,
      session_id, user_id, created_at, expires_at, ready_at)
     VALUES (?, 'com.example.fixture', ?, 'fixture-hash', 'fixture-cookie', ?,
             'old-a', 'old-a', 1, 9999999999999, 1)`,
  )
    .bind("a".repeat(64), "b".repeat(43), "2099-01-01T00:00:00.000Z")
    .run();
}

async function users() {
  const rows = await env.DB.prepare("SELECT id FROM user ORDER BY id").all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

async function reapplyFixture(input: FixtureLedger, suppliedDigest: string) {
  // An independent checkpoint is essential: a digest supplied with a truncated ledger is insufficient.
  const checkpoint = await sha256Hex(JSON.stringify(ledger));
  if (
    input.instance !== ledger.instance ||
    input.generation !== ledger.generation ||
    suppliedDigest !== checkpoint ||
    (await sha256Hex(JSON.stringify(input))) !== checkpoint
  ) {
    throw new Error("Fixture checkpoint mismatch");
  }
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS fixture_recovery_guard (remaining INTEGER CHECK (remaining = 0))",
  ).run();
  await env.DB.batch([
    ...input.ids.map((id) => env.DB.prepare("DELETE FROM user WHERE id = ?").bind(id)),
    env.DB.prepare(
      "INSERT INTO fixture_recovery_guard SELECT COUNT(*) FROM user WHERE id IN (?, ?)",
    ).bind(...input.ids),
  ]);
}

async function replay() {
  await reapplyFixture(ledger, await sha256Hex(JSON.stringify(ledger)));
}

describe("synthetic snapshot recovery hypothesis", () => {
  beforeEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS fixture_delete_failure").run();
    await env.DB.prepare("DROP TABLE IF EXISTS fixture_recovery_guard").run();
    await env.DB.prepare(
      "DELETE FROM user WHERE id IN ('old-a', 'old-b', 'control', 'new-a', 'strict', 'cursor')",
    ).run();
    await env.DB.prepare(
      "DELETE FROM native_google_auth_attempt WHERE id = 'fixture-attempt'",
    ).run();
  });

  it("reapplies exact old generations, cascades their data and is repeatable", async () => {
    await seedSnapshot();
    await replay();
    await replay();
    expect(await users()).toEqual(["control"]);
    for (const table of ["account", "session"]) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE userId != ?`)
        .bind("control")
        .first<{ n: number }>();
      expect(row?.n).toBe(0);
    }
    for (const table of ["sync_mutations", "sync_records", "sync_changes", "mobile_auth_handoff"]) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id != ?`)
        .bind("control")
        .first<{ n: number }>();
      expect(row?.n).toBe(0);
    }
    expect((await pullChanges(env.DB, "control", 0, 10)).changes).toHaveLength(1);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM account_deletion_receipt").first("n"),
    ).toBe(0);
  });

  it("preserves a new generation with the same provider subject", async () => {
    await seedSnapshot();
    await replay();
    await seedUser("new-a", "old-a");
    await replay();
    expect(await users()).toEqual(["control", "new-a"]);
    expect((await pullChanges(env.DB, "new-a", 0, 10)).changes).toHaveLength(1);
  });

  it.each(["ABORT", "IGNORE"])("rolls back every deletion on a %s trigger", async (action) => {
    await seedSnapshot();
    const raise = action === "ABORT" ? "RAISE(ABORT, 'fixture failure')" : "RAISE(IGNORE)";
    await env.DB.prepare(
      `CREATE TRIGGER fixture_delete_failure BEFORE DELETE ON user
       WHEN OLD.id = 'old-b' BEGIN SELECT ${raise}; END`,
    ).run();
    await expect(replay()).rejects.toThrow();
    expect(await users()).toEqual(["control", "old-a", "old-b"]);
    expect((await pullChanges(env.DB, "old-a", 0, 10)).changes).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM mobile_auth_handoff").first("n")).toBe(
      1,
    );
    await env.DB.prepare("DROP TRIGGER fixture_delete_failure").run();
    await replay();
    expect(await users()).toEqual(["control"]);
  });

  it("rejects wrong scope, generation, digest and a self-consistent truncated ledger", async () => {
    await seedSnapshot();
    const checkpoint = await sha256Hex(JSON.stringify(ledger));
    for (const input of [
      { ...ledger, instance: "other" },
      { ...ledger, generation: "other" },
      { ...ledger, ids: ["old-a"] },
    ]) {
      await expect(reapplyFixture(input, await sha256Hex(JSON.stringify(input)))).rejects.toThrow(
        "checkpoint mismatch",
      );
      await expect(reapplyFixture(input, checkpoint)).rejects.toThrow("checkpoint mismatch");
      expect(await users()).toEqual(["control", "old-a", "old-b"]);
    }
    await expect(reapplyFixture(ledger, "invalid")).rejects.toThrow("checkpoint mismatch");
    expect(await users()).toEqual(["control", "old-a", "old-b"]);
  });

  it("characterizes the existing strict deletion API on a second deletion", async () => {
    await seedUser("strict");
    await deleteAccountData(env.DB, "strict");
    await expect(deleteAccountData(env.DB, "strict")).rejects.toThrow();
  });

  it("documents an unresolved cursor rewind: an ahead client misses restored changes", async () => {
    await seedUser("cursor");
    const ahead = await pullChanges(env.DB, "cursor", 120, 10);
    expect(ahead).toEqual({ changes: [], nextCursor: 120, hasMore: false });
    expect((await pullChanges(env.DB, "cursor", 0, 10)).changes).toHaveLength(1);
  });

  it("documents that account replay does not erase a surviving account's restored record", async () => {
    await seedSnapshot();
    await replay();
    // Models a pre-record-deletion snapshot. An account-only ledger contains no record deletion.
    expect((await pullChanges(env.DB, "control", 0, 10)).changes[0]?.payload).toEqual({
      text: "snapshot",
    });
  });

  it("documents that an unscoped native auth attempt survives account replay", async () => {
    await seedSnapshot();
    await env.DB.prepare(
      `INSERT INTO native_google_auth_attempt
       (id, application_id, nonce_hash, created_at, expires_at)
       VALUES ('fixture-attempt', 'com.example.fixture', 'fixture-nonce', 1, 9999999999999)`,
    ).run();
    await replay();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM native_google_auth_attempt").first("n"),
    ).toBe(1);
  });
});
