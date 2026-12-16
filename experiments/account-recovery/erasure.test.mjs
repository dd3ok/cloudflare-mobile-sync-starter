import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";

const root = fileURLToPath(
  new URL(`../../.work/recovery-lab-erasure-${randomUUID()}/`, import.meta.url),
);
mkdirSync(root, { recursive: true });
const child = fileURLToPath(new URL("./child.mjs", import.meta.url));
const stages = [
  "beforeIntent",
  "afterIntent",
  "beforeWitness",
  "afterWitness",
  "beforeAppCommit",
  "afterAppCommit",
  "beforeCompletion",
  "afterCompletion",
];

function fixture(t, fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  t.after(() => lab.close());
  const generation = lab.status().generation;
  lab.putNote({
    sessionId: "session-old",
    generation,
    recordId: "note",
    text: "sensitive historical payload",
  });
  const incarnation = withDatabase(
    directory,
    "app.sqlite",
    (db) =>
      db.prepare("SELECT incarnation FROM recovery_record_identity WHERE user_id='old'").get()
        .incarnation,
  );
  const request = {
    sessionId: "session-old",
    generation,
    expectedUserId: "old",
    operationId: randomUUID(),
    collection: "notes-v1",
    recordId: "note",
    incarnation,
    revision: 1,
  };
  return { directory, lab, request };
}

function seedCase(directory, status = "completed", purgeAfter = 1) {
  const caseId = randomUUID();
  withDatabase(directory, "requests.sqlite", (db) => {
    db.prepare(`INSERT INTO request_case
      (case_id,scope,kind,request_text,response_text,status,locale,notice_version,created_at,closed_at,purge_after)
      VALUES (?,'synthetic','inquiry','sensitive inquiry','sensitive response',?,'en','test',0,?,?)`).run(
      caseId,
      status,
      status === "pending" ? null : 0,
      status === "pending" ? null : purgeAfter,
    );
    db.prepare(`INSERT INTO request_evidence(case_id,kind,created_at,retention_policy_version)
      VALUES (?,'inquiry',0,'synthetic-1')`).run(caseId);
  });
  return caseId;
}

function assertErased(directory) {
  withDatabase(directory, "app.sqlite", (db) => {
    for (const [table, column] of [
      ["sync_records", "payload"],
      ["sync_changes", "payload"],
      ["sync_mutations", "result_payload"],
    ]) {
      assert.equal(
        db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE '%sensitive%'`).get().n,
        0,
      );
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user").get().n, 2);
  });
}

for (const stage of stages) {
  test(`record erasure survives process termination at ${stage} and snapshot replay`, (t) => {
    const { directory, lab, request } = fixture(t);
    const snapshot = lab.snapshot();
    const killed = spawnSync(
      process.execPath,
      [child, directory, "erase-record", JSON.stringify(request), stage],
      { encoding: "utf8", windowsHide: true, timeout: 20_000 },
    );
    assert.equal(killed.status, 86, killed.stderr);
    if (stage === "beforeIntent") lab.eraseRecord(request);
    else lab.resume(request.operationId);
    assertErased(directory);
    assert.equal(lab.status().completed, 1);
    lab.recoverSnapshot(snapshot);
    assertErased(directory);
    assert.equal(lab.status().fence, "open");
  });

  test(`request purge survives process termination at ${stage} and combined restore`, (t) => {
    const { directory, lab } = fixture(t);
    const caseId = seedCase(directory);
    const request = { caseId, operationId: randomUUID() };
    const snapshot = lab.snapshot();
    const killed = spawnSync(
      process.execPath,
      [child, directory, "purge-request", JSON.stringify(request), stage],
      { encoding: "utf8", windowsHide: true, timeout: 20_000 },
    );
    assert.equal(killed.status, 86, killed.stderr);
    if (stage === "beforeIntent") lab.purgeRequest(request);
    else lab.resume(request.operationId);
    lab.recoverSnapshot(snapshot);
    withDatabase(directory, "requests.sqlite", (db) => {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM request_case WHERE case_id=?").get(caseId).n,
        0,
      );
      assert.equal(
        db.prepare("SELECT details_purged_at FROM request_evidence WHERE case_id=?").get(caseId)
          .details_purged_at,
        1,
      );
    });
  });
}

test("CAS conflict, wrong account, incarnation and malformed retained markers do not append intent", (t) => {
  const { lab, request } = fixture(t);
  assert.deepEqual(lab.eraseRecord({ ...request, revision: 2 }), { state: "conflict" });
  assert.deepEqual(lab.eraseRecord({ ...request, incarnation: randomUUID() }), {
    state: "conflict",
  });
  assert.throws(() => lab.eraseRecord({ ...request, expectedUserId: "control" }), /authorization/);
  assert.throws(() => lab.eraseRecord({ ...request, marker: { payload: "private content" } }));
  assert.equal(lab.status().intents, 0);
});

test("witness failure retains the record and fences competing writes until reconciliation", (t) => {
  let fail = true;
  const { directory, lab, request } = fixture(t, (stage) => {
    if (fail && stage === "beforeWitness") throw new Error("witness down");
  });
  assert.throws(() => lab.eraseRecord(request), /witness down/);
  assert.throws(
    () =>
      lab.putNote({
        sessionId: request.sessionId,
        generation: request.generation,
        recordId: "note",
        text: "competing",
      }),
    /Unwitnessed/,
  );
  fail = false;
  lab.resume(request.operationId);
  assertErased(directory);
  assert.throws(
    () =>
      lab.putNote({
        sessionId: request.sessionId,
        generation: request.generation,
        recordId: "note",
        text: "old upload",
      }),
    /incarnation/,
  );
});

test("retained erasure validates actual marker schema and replays only its minimal marker", (t) => {
  const { directory, lab, request } = fixture(t);
  const marker = {
    v: 1,
    accountSlotKey: createHash("sha256").update("synthetic:old").digest("hex"),
    head: {
      schema: "synthetic-lineage",
      lineageId: request.incarnation,
      versionId: randomUUID(),
      ancestorVersionIds: [],
      writtenAt: "2026-09-12T00:00:00.000Z",
      value: { state: "deleted" },
    },
    consent: null,
  };
  assert.throws(
    () => lab.eraseRecord({ ...request, marker: { ...marker, accountSlotKey: "b".repeat(64) } }),
    /target mismatch/,
  );
  const snapshot = lab.snapshot();
  lab.eraseRecord({ ...request, marker });
  lab.recoverSnapshot(snapshot);
  assertErased(directory);
  const row = withDatabase(directory, "app.sqlite", (db) =>
    db.prepare("SELECT payload,deleted FROM sync_records WHERE user_id='old'").get(),
  );
  assert.equal(row.deleted, 0);
  assert.deepEqual(JSON.parse(row.payload), marker);
});

test("a deliberately seeded later incarnation survives old erasure replay and restore undo", (t) => {
  const { directory, lab, request } = fixture(t);
  lab.eraseRecord(request);
  // Privileged fixture creation models a separately authorized new incarnation, not an old upload.
  withDatabase(directory, "app.sqlite", (db) => {
    db.prepare("UPDATE recovery_record_identity SET incarnation=? WHERE user_id='old'").run(
      randomUUID(),
    );
    db.prepare(`INSERT INTO sync_mutations(user_id,mutation_id,collection,record_id,operation,base_revision,payload,created_at)
      VALUES ('old','later','notes-v1','note','put',2,?,?)`).run(
      JSON.stringify({ text: "later legitimate record" }),
      new Date().toISOString(),
    );
  });
  const snapshot = lab.snapshot();
  lab.recoverSnapshot(snapshot);
  lab.recoverSnapshot(snapshot);
  const row = withDatabase(directory, "app.sqlite", (db) =>
    db.prepare("SELECT payload FROM sync_records WHERE user_id='old'").get(),
  );
  assert.equal(JSON.parse(row.payload).text, "later legitimate record");
  assertErased(directory);
});

for (const action of ["ABORT", "IGNORE"]) {
  test(`request purge ${action} rolls back before completion`, (t) => {
    const { directory, lab } = fixture(t);
    const caseId = seedCase(directory);
    withDatabase(directory, "requests.sqlite", (db) =>
      db.exec(
        `CREATE TRIGGER failure BEFORE DELETE ON request_case BEGIN SELECT ${action === "ABORT" ? "RAISE(ABORT,'injected')" : "RAISE(IGNORE)"}; END`,
      ),
    );
    const request = { caseId, operationId: randomUUID() };
    assert.throws(() => lab.purgeRequest(request));
    assert.equal(lab.status().completed, 0);
    withDatabase(directory, "requests.sqlite", (db) => {
      assert.equal(
        db.prepare("SELECT details_purged_at FROM request_evidence").get().details_purged_at,
        null,
      );
      db.exec("DROP TRIGGER failure");
    });
    lab.resume(request.operationId);
    assert.equal(lab.status().completed, 1);
  });
}

test("pending and not-yet-due requests cannot create purge history", (t) => {
  const { directory, lab } = fixture(t);
  for (const caseId of [
    seedCase(directory, "pending"),
    seedCase(directory, "completed", Date.now() + 60_000),
  ]) {
    assert.throws(() => lab.purgeRequest({ caseId, operationId: randomUUID() }), /not eligible/);
  }
  assert.equal(lab.status().intents, 0);
});

for (const target of ["app", "requests", "both"]) {
  test(`${target}-only restoration and undo preserve independent request erasures and newer cases`, (t) => {
    const { directory, lab } = fixture(t);
    const old = seedCase(directory);
    lab.purgeRequest({ caseId: old, operationId: randomUUID() });
    const newer = seedCase(directory, "pending");
    const snapshot = lab.snapshot();
    lab.recoverSnapshot(snapshot, target);
    lab.recoverSnapshot(snapshot, target);
    withDatabase(directory, "requests.sqlite", (db) => {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM request_case WHERE case_id=?").get(old).n,
        0,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM request_case WHERE case_id=?").get(newer).n,
        1,
      );
    });
  });
}

for (const stage of ["afterRecoveryClose", "afterSnapshotRestore", "afterReplay", "beforeReopen"]) {
  test(`request restore interrupted at ${stage} stays closed until reapplication`, (t) => {
    const { directory, lab } = fixture(t);
    const caseId = seedCase(directory);
    const snapshot = lab.snapshot();
    lab.purgeRequest({ caseId, operationId: randomUUID() });
    const killed = spawnSync(process.execPath, [child, directory, "recover", snapshot, stage], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(killed.status, 86, killed.stderr);
    assert.equal(lab.status().fence, "closed");
    lab.recoverSnapshot(snapshot);
    assert.equal(lab.status().fence, "open");
    withDatabase(directory, "requests.sqlite", (db) =>
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM request_case WHERE case_id=?").get(caseId).n,
        0,
      ),
    );
  });
}

for (const retained of [false, true]) {
  test(`replays ${retained ? "retained" : "ordinary"} erasure from a snapshot older than the accepted revision`, (t) => {
    const { directory, lab, request } = fixture(t);
    const snapshot = lab.snapshot();
    for (const text of ["sensitive revision two", "sensitive revision three"]) {
      lab.putNote({
        sessionId: request.sessionId,
        generation: request.generation,
        recordId: "note",
        text,
      });
    }
    const marker = retained
      ? {
          v: 1,
          accountSlotKey: createHash("sha256").update("synthetic:old").digest("hex"),
          head: {
            schema: "synthetic-lineage",
            lineageId: request.incarnation,
            versionId: randomUUID(),
            ancestorVersionIds: [],
            writtenAt: "2026-09-12T00:00:00.000Z",
            value: { state: "deleted" },
          },
          consent: null,
        }
      : null;
    lab.eraseRecord({ ...request, revision: 3, marker });
    lab.recoverSnapshot(snapshot);
    assertErased(directory);
    assert.equal(lab.status().fence, "open");
    withDatabase(directory, "app.sqlite", (db) => {
      const row = db.prepare("SELECT revision,payload FROM sync_records WHERE user_id='old'").get();
      assert.equal(row.revision, 4);
      assert.deepEqual(JSON.parse(row.payload), marker);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM sync_changes WHERE user_id='old'").get().n,
        1,
      );
    });
  });
}

test("a pre-creation snapshot cannot let an old upload implicitly allocate a new incarnation", (t) => {
  const directory = join(root, randomUUID());
  const lab = createRecoveryLab(directory, fixtureScope);
  t.after(() => lab.close());
  seedAccount(directory, "old");
  const snapshot = lab.snapshot();
  const generation = lab.status().generation;
  lab.putNote({ sessionId: "session-old", generation, recordId: "note", text: "sensitive" });
  const incarnation = withDatabase(
    directory,
    "app.sqlite",
    (db) => db.prepare("SELECT incarnation FROM recovery_record_identity").get().incarnation,
  );
  lab.eraseRecord({
    sessionId: "session-old",
    generation,
    expectedUserId: "old",
    operationId: randomUUID(),
    collection: "notes-v1",
    recordId: "note",
    incarnation,
    revision: 1,
  });
  const recovered = lab.recoverSnapshot(snapshot);
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('fresh','synthetic-fresh','old',?,?,?)",
    ).run(new Date(Date.now() + 3_600_000).toISOString(), now, now);
  });
  assert.throws(
    () =>
      lab.putNote({
        sessionId: "fresh",
        generation: recovered.generation,
        recordId: "note",
        text: "sensitive",
      }),
    /incarnation/,
  );
  withDatabase(directory, "app.sqlite", (db) =>
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_records").get().n, 0),
  );
  lab.putNote({
    sessionId: "fresh",
    generation: recovered.generation,
    recordId: "different",
    text: "new legitimate note",
  });
});

for (const action of ["ABORT", "IGNORE"]) {
  test(`record mutation ${action} rolls back compaction and permits the same intent to resume`, (t) => {
    const { directory, lab, request } = fixture(t);
    withDatabase(directory, "app.sqlite", (db) =>
      db.exec(
        `CREATE TRIGGER failure BEFORE INSERT ON sync_mutations BEGIN SELECT ${action === "ABORT" ? "RAISE(ABORT,'injected')" : "RAISE(IGNORE)"}; END`,
      ),
    );
    assert.throws(() => lab.eraseRecord(request));
    assert.equal(lab.status().completed, 0);
    withDatabase(directory, "app.sqlite", (db) => {
      assert.match(
        db.prepare("SELECT payload FROM sync_records WHERE user_id='old'").get().payload,
        /sensitive/,
      );
      assert.match(
        db.prepare("SELECT result_payload FROM sync_mutations WHERE user_id='old'").get()
          .result_payload,
        /sensitive/,
      );
      db.exec("DROP TRIGGER failure");
    });
    lab.resume(request.operationId);
    assertErased(directory);
  });
}

test("changing a witnessed record action to account deletion cannot pass replay integrity checks", (t) => {
  const { directory, lab, request } = fixture(t);
  const snapshot = lab.snapshot();
  lab.eraseRecord(request);
  withDatabase(directory, "history.sqlite", (db) => {
    db.exec("DROP TRIGGER intent_no_update");
    db.prepare("UPDATE intent SET action=?").run(JSON.stringify({ kind: "account" }));
  });
  assert.throws(() => lab.recoverSnapshot(snapshot), /integrity/);
  withDatabase(directory, "app.sqlite", (db) =>
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user WHERE id='old'").get().n, 1),
  );
  withDatabase(directory, "witness.sqlite", (db) =>
    assert.equal(db.prepare("SELECT fence FROM state").get().fence, "closed"),
  );
});
