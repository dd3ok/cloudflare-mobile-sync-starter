import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";

const root = fileURLToPath(new URL(`../../.work/recovery-lab-${randomUUID()}/`, import.meta.url));
mkdirSync(root, { recursive: true });
const child = fileURLToPath(new URL("./child.mjs", import.meta.url));

function fixture(t, fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  t.after(() => lab.close());
  return { lab, directory };
}

function request(lab, extra = {}) {
  return lab.requestDeletion({
    sessionId: "session-old",
    expectedUserId: "old",
    operationId: "delete-old",
    generation: lab.status().generation,
    ...extra,
  });
}

function count(directory, table, where = "1=1", file = "app.sqlite") {
  return withDatabase(
    directory,
    file,
    (db) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n,
  );
}

test("persists witnessed deletion, receipt and dependent-data erasure across reopening", (t) => {
  const { lab, directory } = fixture(t);
  lab.putNote({
    sessionId: "session-old",
    generation: lab.status().generation,
    recordId: "note",
    text: "synthetic",
  });
  assert.equal(request(lab).state, "completed");
  const reopened = new RecoveryLab(directory, fixtureScope);
  try {
    assert.equal(reopened.resume("delete-old").state, "completed");
    assert.equal(reopened.status().intents, 1);
    assert.equal(reopened.status().witnessed, 1);
    assert.equal(reopened.status().completed, 1);
  } finally {
    reopened.close();
  }
  assert.equal(count(directory, "user", "id='old'"), 0);
  for (const table of ["account", "session", "sync_records", "sync_changes", "sync_mutations"]) {
    const column = ["account", "session"].includes(table) ? "userId" : "user_id";
    assert.equal(count(directory, table, `${column}='old'`), 0);
  }
  assert.equal(count(directory, "account_deletion_receipt"), 1);
  assert.equal(count(directory, "user", "id='control'"), 1);
});

for (const stage of [
  "beforeIntent",
  "afterIntent",
  "beforeWitness",
  "afterWitness",
  "beforeAppCommit",
  "afterAppCommit",
  "beforeCompletion",
  "afterCompletion",
]) {
  test(`recovers after real process termination at ${stage}`, (t) => {
    const { lab, directory } = fixture(t);
    const result = spawnSync(process.execPath, [child, directory, "delete", "unused", stage], {
      windowsHide: true,
    });
    assert.equal(result.status, 86, result.stderr.toString());
    const beforeCommit = [
      "beforeIntent",
      "afterIntent",
      "beforeWitness",
      "afterWitness",
      "beforeAppCommit",
    ].includes(stage);
    assert.equal(count(directory, "user", "id='old'"), beforeCommit ? 1 : 0);
    assert.equal(count(directory, "account_deletion_receipt"), beforeCommit ? 0 : 1);
    if (stage === "beforeIntent") request(lab);
    else lab.resume("delete-old");
    assert.equal(count(directory, "user", "id='old'"), 0);
    assert.equal(lab.status().intents, 1);
    assert.equal(lab.status().completed, 1);
  });
}

test("witness outage fences pending account writes and retry preserves a new generation", (t) => {
  let fail = true;
  const { lab, directory } = fixture(t, (stage) => {
    if (stage === "beforeWitness" && fail) throw new Error("witness unavailable");
  });
  assert.throws(() => request(lab), /witness unavailable/);
  assert.equal(count(directory, "user", "id='old'"), 1);
  assert.throws(
    () =>
      lab.putNote({
        sessionId: "session-old",
        generation: lab.status().generation,
        recordId: "late",
        text: "old upload",
      }),
    /Unwitnessed/,
  );
  fail = false;
  lab.resume("delete-old");
  seedAccount(directory, "new", "old");
  lab.resume("delete-old");
  lab.putNote({
    sessionId: "session-new",
    generation: lab.status().generation,
    recordId: "new-note",
    text: "new data",
  });
  assert.equal(count(directory, "user", "id='new'"), 1);
  assert.equal(count(directory, "sync_records", "user_id='new'"), 1);
});

test("rejects changed target for the same key, missing auth, old auth and wrong scope", (t) => {
  let fail = true;
  const { lab, directory } = fixture(t, (stage) => {
    if (stage === "afterIntent" && fail) throw new Error("pause");
  });
  assert.throws(() => request(lab), /pause/);
  fail = false;
  assert.throws(
    () => request(lab, { sessionId: "session-control", expectedUserId: "control" }),
    /Idempotency target/,
  );
  assert.throws(() => request(lab, { sessionId: "missing" }), /Session rejected/);
  assert.throws(() => request(lab, { expectedUserId: "control" }), /authorization/);
  assert.throws(
    () => new RecoveryLab(directory, { ...fixtureScope, instance: "other" }),
    /scope mismatch/,
  );
  withDatabase(directory, "app.sqlite", (db) =>
    db.exec("UPDATE session SET createdAt='2000-01-01T00:00:00Z' WHERE id='session-old'"),
  );
  assert.throws(() => request(lab), /authorization/);
  withDatabase(directory, "app.sqlite", (db) =>
    db.exec("UPDATE session SET createdAt='invalid-date' WHERE id='session-old'"),
  );
  assert.throws(() => request(lab), /Session rejected/);
  assert.equal(count(directory, "user"), 2);
  assert.equal(lab.status().intents, 1);
});

for (const action of ["ABORT", "IGNORE"]) {
  test(`rolls back receipt and deletion when a SQL trigger uses ${action}`, (t) => {
    const { lab, directory } = fixture(t);
    withDatabase(directory, "app.sqlite", (db) =>
      db.exec(`CREATE TRIGGER test_failure BEFORE DELETE ON user
      WHEN OLD.id='old' BEGIN SELECT ${action === "ABORT" ? "RAISE(ABORT,'injected')" : "RAISE(IGNORE)"}; END`),
    );
    assert.throws(() => request(lab), /injected|survived/);
    assert.equal(count(directory, "user", "id='old'"), 1);
    assert.equal(count(directory, "account_deletion_receipt"), 0);
    assert.equal(lab.status().witnessed, 1);
    withDatabase(directory, "app.sqlite", (db) => db.exec("DROP TRIGGER test_failure"));
    lab.resume("delete-old");
    assert.equal(count(directory, "user", "id='old'"), 0);
  });
}

for (const corruption of ["truncate", "alter", "gap"]) {
  test(`rejects ${corruption} in independent history and leaves recovery closed`, (t) => {
    const { lab, directory } = fixture(t);
    const snapshot = lab.snapshot();
    request(lab);
    withDatabase(directory, "history.sqlite", (db) => {
      db.exec("DROP TRIGGER intent_no_delete; DROP TRIGGER intent_no_update");
      if (corruption === "truncate") db.exec("DELETE FROM intent");
      if (corruption === "alter") db.exec("UPDATE intent SET target='control'");
      if (corruption === "gap") db.exec("UPDATE intent SET seq=2");
    });
    assert.throws(() => lab.recoverSnapshot(snapshot), /integrity|rollback|truncation/);
    assert.equal(count(directory, "user", "id='old'"), 0); // Snapshot was never applied.
    assert.equal(count(directory, "state", "fence='closed'", "witness.sqlite"), 1);
  });
}

test("restores a real snapshot, reapplies deletion and invalidates all restored auth", (t) => {
  const { lab, directory } = fixture(t);
  const oldGeneration = lab.status().generation;
  withDatabase(directory, "app.sqlite", (db) => {
    db.exec(
      "INSERT INTO native_google_auth_attempt VALUES ('attempt','com.example.fixture','nonce',1,9999999999999,NULL)",
    );
    db.exec("INSERT INTO verification VALUES ('proof','fixture','synthetic',9999999999999,1,1)");
    db.prepare(`INSERT INTO mobile_auth_handoff
      (id,audience,code_challenge,created_at,expires_at) VALUES (?,'com.example.fixture',?,1,9999999999999)`).run(
      "p".repeat(64),
      "q".repeat(43),
    ); // Pending, unbound handoff survives user cascades.
  });
  const snapshot = lab.snapshot();
  request(lab);
  const restored = lab.recoverSnapshot(snapshot);
  assert.notEqual(restored.generation, oldGeneration);
  assert.equal(restored.replayed, 1);
  assert.equal(count(directory, "user", "id='old'"), 0);
  assert.equal(count(directory, "user", "id='control'"), 1);
  for (const table of [
    "session",
    "native_google_auth_attempt",
    "verification",
    "mobile_auth_handoff",
  ]) {
    assert.equal(count(directory, table), 0);
  }
  assert.equal(count(directory, "account_deletion_receipt"), 0); // Replay never mints a caller receipt.
  assert.throws(
    () =>
      lab.putNote({
        sessionId: "session-control",
        generation: oldGeneration,
        recordId: "stale",
        text: "must not upload",
      }),
    /Recovery fenced/,
  );
  assert.throws(
    () =>
      lab.putNote({
        sessionId: "session-control",
        generation: restored.generation,
        recordId: "stale",
        text: "must not upload",
      }),
    /Session rejected/,
  );
  assert.equal(count(directory, "sync_records"), 0);
});

for (const stage of ["afterRecoveryClose", "afterSnapshotRestore", "afterReplay", "beforeReopen"]) {
  test(`keeps the durable fence closed after recovery process termination at ${stage}`, (t) => {
    const { lab, directory } = fixture(t);
    const snapshot = lab.snapshot();
    request(lab);
    const result = spawnSync(process.execPath, [child, directory, "recover", snapshot, stage], {
      windowsHide: true,
    });
    assert.equal(result.status, 86, result.stderr.toString());
    assert.equal(lab.status().fence, "closed");
    assert.throws(
      () =>
        lab.putNote({
          sessionId: "session-control",
          generation: lab.status().generation,
          recordId: "blocked",
          text: "blocked",
        }),
      /Recovery fenced/,
    );
    lab.recoverSnapshot(snapshot);
    assert.equal(lab.status().fence, "open");
    assert.equal(count(directory, "user", "id='old'"), 0);
    assert.equal(count(directory, "session"), 0);
  });
}

test("rejects an altered snapshot before restoring any rows", (t) => {
  const { lab, directory } = fixture(t);
  const snapshot = lab.snapshot();
  request(lab);
  withDatabase(directory, `snapshot-${snapshot}.sqlite`, (db) =>
    db.exec("UPDATE user SET name='tampered'"),
  );
  assert.throws(() => lab.recoverSnapshot(snapshot), /Snapshot integrity/);
  assert.equal(count(directory, "user", "id='old'"), 0);
  assert.equal(lab.status().fence, "closed");
});

test("separate processes serialize duplicate reconciliation without duplicate effects", async (t) => {
  let pause = true;
  const { lab, directory } = fixture(t, (stage) => {
    if (stage === "afterIntent" && pause) throw new Error("pause");
  });
  assert.throws(() => request(lab), /pause/);
  pause = false;
  await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise((resolve, reject) => {
          const process = spawn(globalThis.process.execPath, [child, directory, "resume"], {
            windowsHide: true,
          });
          let stderr = "";
          process.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          process.on("error", reject);
          process.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
        }),
    ),
  );
  assert.equal(lab.status().intents, 1);
  assert.equal(lab.status().completed, 1);
  assert.equal(count(directory, "account_deletion_receipt"), 1);
});

test("retains the original receipt expiry on repeated reconciliation", (t) => {
  const { lab, directory } = fixture(t);
  request(lab);
  const expiry = withDatabase(
    directory,
    "app.sqlite",
    (db) => db.prepare("SELECT expires_at FROM account_deletion_receipt").get().expires_at,
  );
  lab.resume("delete-old");
  assert.equal(
    withDatabase(
      directory,
      "app.sqlite",
      (db) => db.prepare("SELECT expires_at FROM account_deletion_receipt").get().expires_at,
    ),
    expiry,
  );
});

test("a witnessed but unapplied deletion fences only its exact target", (t) => {
  const { lab, directory } = fixture(t, (stage) => {
    if (stage === "afterWitness") throw new Error("interrupted");
  });
  assert.throws(() => request(lab), /interrupted/);
  const generation = lab.status().generation;
  assert.throws(
    () => lab.putNote({ sessionId: "session-old", generation, recordId: "late", text: "blocked" }),
    /pending deletion/,
  );
  lab.putNote({ sessionId: "session-control", generation, recordId: "safe", text: "preserved" });
  assert.equal(count(directory, "sync_records", "user_id='old'"), 0);
  assert.equal(count(directory, "sync_records", "user_id='control'"), 1);
});

test("fresh sessions still reject an old recovery generation and permit the new generation", (t) => {
  const { lab, directory } = fixture(t);
  const stale = new RecoveryLab(directory, fixtureScope);
  t.after(() => stale.close());
  const generation = lab.status().generation;
  const snapshot = lab.snapshot();
  request(lab);
  const recovered = lab.recoverSnapshot(snapshot);
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session (id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('fresh','synthetic-fresh','control',?,?,?)",
    ).run(new Date(Date.now() + 3600000).toISOString(), now, now);
  });
  assert.throws(
    () =>
      stale.putNote({
        sessionId: "fresh",
        generation,
        recordId: "old-queue",
        text: "must not upload",
      }),
    /Recovery fenced/,
  );
  assert.throws(
    () =>
      stale.putNote({
        sessionId: "session-control",
        generation: recovered.generation,
        recordId: "old-session",
        text: "blocked",
      }),
    /Session rejected/,
  );
  assert.equal(count(directory, "sync_records"), 0);
  stale.putNote({
    sessionId: "fresh",
    generation: recovered.generation,
    recordId: "new",
    text: "fresh data",
  });
  assert.equal(count(directory, "sync_records"), 1);
});

test("restore and restore-undo preserve a later account with the same provider subject", (t) => {
  const { lab, directory } = fixture(t);
  request(lab);
  seedAccount(directory, "new", "old");
  const snapshot = lab.snapshot();
  const first = lab.recoverSnapshot(snapshot);
  const second = lab.recoverSnapshot(snapshot);
  assert.notEqual(first.generation, second.generation);
  assert.equal(count(directory, "user", "id='new'"), 1);
  assert.equal(count(directory, "user", "id='old'"), 0);
});

test("missing independent components are not silently reinitialized", () => {
  const directory = join(root, randomUUID());
  mkdirSync(directory);
  assert.throws(() => new RecoveryLab(directory, fixtureScope), /component missing/);
  assert.throws(() => createRecoveryLab(directory, fixtureScope), /EEXIST/);
});
