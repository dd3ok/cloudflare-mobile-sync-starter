import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";
import {
  retainedCreate,
  retainedErase,
  retainedRecreate,
  retainedUpdate,
} from "./retained-fixtures.mjs";

const root = fileURLToPath(
  new URL(`../../.work/recovery-lab-retained-${randomUUID()}/`, import.meta.url),
);
mkdirSync(root, { recursive: true });
const child = fileURLToPath(new URL("./child.mjs", import.meta.url));
function fixture(t, fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  t.after(() => lab.close());
  const connection = lab.connectRecords("session-old");
  const apply = (command) => connection.apply({ context: connection.context(), command }).result;
  const pull = () =>
    connection.pull({
      context: connection.context(),
      query: { collection: "notes-v1", cursor: 0, limit: 100 },
    }).response.changes;
  return { directory, lab, connection, apply, pull };
}
const rows = (directory, file, table) =>
  withDatabase(directory, file, (db) => db.prepare(`SELECT * FROM ${table}`).all());
const history = (directory) => rows(directory, "history.sqlite", "intent");
const recordTables = [
  "record_heads",
  "record_changes",
  "record_lifetimes",
  "record_cursors",
  "record_receipts",
];
const recordState = (f) => recordTables.map((table) => rows(f.directory, "app.sqlite", table));
function deletedFixture(t) {
  const f = fixture(t);
  const original = f.apply(retainedCreate()).record;
  f.apply(retainedErase(original));
  return { ...f, original, marker: f.pull().at(-1) };
}
function runRecordChild(f, command) {
  return new Promise((resolve, reject) => {
    const task = spawn(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.connection.context(), command }),
      ],
      { windowsHide: true },
    );
    let output = "";
    let error = "";
    task.stdout.on("data", (data) => {
      output += data;
    });
    task.stderr.on("data", (data) => {
      error += data;
    });
    task.on("error", reject);
    task.on("close", (code) => {
      if (code !== 0) reject(new Error(error));
      else resolve(JSON.parse(output).result);
    });
  });
}
function freshSession(directory) {
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('session-old','synthetic-fresh','old',?,?,?)",
    ).run(new Date(Date.now() + 3600000).toISOString(), now, now);
  });
}
function assertErased(f, head, marker) {
  for (const table of ["record_heads", "record_changes"]) {
    for (const row of rows(f.directory, "app.sqlite", table).filter(
      (row) => row.incarnation === head.incarnation,
    )) {
      assert.equal(row.deleted, 1);
      assert.equal(row.payload, null);
      assert.deepEqual(JSON.parse(row.marker), marker);
    }
  }
  for (const row of rows(f.directory, "app.sqlite", "record_receipts").filter(
    (row) => row.incarnation === head.incarnation || row.result_incarnation === head.incarnation,
  )) {
    assert.equal(row.command, null);
    assert.equal(JSON.parse(row.result).status, "erased");
    assert.ok(!JSON.stringify(row).includes("synthetic private"));
  }
  assert.ok(!JSON.stringify(history(f.directory)).includes("synthetic private"));
}

test("retains the reviewed marker with independent product lineage and scrubs SQL payloads/receipts", (t) => {
  const f = fixture(t);
  const firstCommand = retainedCreate();
  const first = f.apply(firstCommand).record;
  assert.notEqual(first.incarnation, first.payload.head.lineageId);
  const second = f.apply(retainedUpdate(first)).record;
  const conflict = retainedUpdate(first);
  assert.equal(f.apply(conflict).status, "conflict");
  const command = retainedErase(second);
  assert.equal(f.apply(command).status, "erased");
  assert.equal(f.apply(command).status, "erased");
  assertErased(f, first, command.marker);
  const [marker] = f.pull();
  assert.deepEqual(marker.marker, command.marker);
  assert.equal(marker.revision, 3);
  assert.equal(marker.payload, null);
  assert.equal(f.apply(firstCommand).status, "erased");
  assert.equal(f.apply(conflict).status, "erased");
  assert.equal(history(f.directory).length, 1);
  const newer = f.apply(retainedRecreate(marker)).record;
  assert.notEqual(newer.incarnation, first.incarnation);
  assert.equal(newer.payload.head.lineageId, first.payload.head.lineageId);
  assert.equal(f.apply(command).status, "erased");
  assert.deepEqual(f.pull().at(-1), newer);
});

for (const kind of [
  "slot",
  "schema",
  "version",
  "lineage",
  "current-version",
  "missing-ancestor",
  "self-ancestor",
  "content",
  "consent",
  "unknown-target",
  "ordinary-erase",
  "generic-marker",
]) {
  test(`rejects ${kind} before any erasure intent or SQL change`, (t) => {
    const f = fixture(t);
    const head = f.apply(retainedCreate()).record;
    let command = retainedErase(head);
    if (kind === "slot")
      command.marker.accountSlotKey = retainedCreate("control").payload.accountSlotKey;
    if (kind === "schema") command.marker.head.schema = "uncovered-v1";
    if (kind === "version") command.marker.v = 2;
    if (kind === "lineage") command.marker.head.lineageId = head.incarnation;
    if (kind === "current-version") command.marker.head.versionId = head.payload.head.versionId;
    if (kind === "missing-ancestor") command.marker.head.ancestorVersionIds = [];
    if (kind === "self-ancestor")
      command.marker.head.ancestorVersionIds.push(command.marker.head.versionId);
    if (kind === "content") command.marker.head.value.text = "hidden content";
    if (kind === "consent") command.marker.consent = { text: "hidden consent" };
    if (kind === "unknown-target") command.recordId = "uncovered";
    if (kind === "ordinary-erase") {
      const { marker, ...rest } = command;
      command = { ...rest, operation: "erase" };
    }
    if (kind === "generic-marker") command = { ...retainedUpdate(head), payload: command.marker };
    const before = JSON.stringify(rows(f.directory, "app.sqlite", "record_receipts"));
    assert.throws(() => f.apply(command));
    assert.equal(history(f.directory).length, 0);
    assert.deepEqual(f.pull(), [head]);
    assert.equal(JSON.stringify(rows(f.directory, "app.sqlite", "record_receipts")), before);
  });
}

test("stale CAS remains a conflict with no erasure, and its receipt is scrubbed by a later valid erase", (t) => {
  const f = fixture(t);
  const first = f.apply(retainedCreate()).record;
  const stale = retainedErase(first);
  const current = f.apply(retainedUpdate(first)).record;
  assert.equal(f.apply(stale).status, "conflict");
  assert.equal(history(f.directory).length, 0);
  const deletion = retainedErase(current);
  f.apply(deletion);
  assertErased(f, current, deletion.marker);
  assert.equal(f.apply(stale).status, "erased");
});

test("does not bind a marker to another account, incarnation or changed retry", (t) => {
  const f = fixture(t);
  const first = f.apply(retainedCreate()).record;
  const command = retainedErase(first);
  const other = f.lab.connectRecords("session-control");
  assert.throws(() => other.apply({ context: other.context(), command }));
  assert.equal(f.apply({ ...command, incarnation: randomUUID() }).status, "incarnation_mismatch");
  assert.equal(history(f.directory).length, 0);
  // The mismatch consumed its ID, so a different target cannot reuse it.
  assert.throws(() => f.apply(command), /reused/);
  const valid = retainedErase(first);
  f.apply(valid);
  assert.throws(
    () =>
      f.apply({
        ...valid,
        marker: {
          ...valid.marker,
          head: { ...valid.marker.head, writtenAt: "2026-01-01T00:00:00.000Z" },
        },
      }),
    /reused/,
  );
  assert.equal(history(f.directory).length, 1);
});

test("preserves product lineage across recreations and rejects lineage replacement or missing deletion ancestry", (t) => {
  const f = fixture(t);
  const a = f.apply(retainedCreate()).record;
  const changed = retainedUpdate(a);
  changed.payload.head.lineageId = randomUUID();
  assert.throws(() => f.apply(changed), /transition/);
  f.apply(retainedErase(a));
  const b = f.apply(retainedRecreate(f.pull().at(-1))).record;
  f.apply(retainedErase(b));
  const recycled = retainedRecreate(f.pull().at(-1));
  recycled.payload.head.lineageId = randomUUID();
  assert.throws(() => f.apply(recycled), /transition/);
  const inherited = retainedRecreate(f.pull().at(-1));
  inherited.payload.head.ancestorVersionIds = [b.payload.head.versionId];
  assert.throws(() => f.apply(inherited), /transition/);
  const c = f.apply(retainedRecreate(f.pull().at(-1))).record;
  assert.equal(c.payload.head.lineageId, a.payload.head.lineageId);
  assert.notEqual(c.incarnation, b.incarnation);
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
  test(`retained erasure survives a process exit at ${stage}`, (t) => {
    const f = fixture(t);
    const head = f.apply(retainedCreate()).record;
    const command = retainedErase(head);
    const result = spawnSync(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.connection.context(), command }),
        stage,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(result.status, 86, result.stderr);
    assert.equal(f.apply(command).status, "erased");
    assertErased(f, head, command.marker);
    assert.equal(history(f.directory).length, 1);
  });
}

for (const point of ["before-create", "before-retain", "after-recreate"]) {
  test(`restore and undo at ${point} preserve the exact historical marker and proven later incarnation`, (t) => {
    const f = fixture(t);
    let snapshot = f.lab.snapshot();
    const a = f.apply(retainedCreate()).record;
    if (point === "before-retain") snapshot = f.lab.snapshot();
    const deletion = retainedErase(a);
    f.apply(deletion);
    const b = f.apply(retainedRecreate(f.pull().at(-1))).record;
    if (point === "after-recreate") snapshot = f.lab.snapshot();
    const undo = f.lab.snapshot();
    f.lab.recoverSnapshot(snapshot);
    freshSession(f.directory);
    assertErased(f, a, deletion.marker);
    if (point === "after-recreate") assert.deepEqual(f.pull().at(-1), b);
    else assert.deepEqual(f.pull().at(-1).marker, deletion.marker);
    f.lab.recoverSnapshot(undo);
    freshSession(f.directory);
    assert.deepEqual(f.pull().at(-1), b);
    assertErased(f, a, deletion.marker);
  });
}

test("replays repeated retained lifetimes when the snapshot predates every creation", (t) => {
  const f = fixture(t);
  const snapshot = f.lab.snapshot();
  let current = f.apply(retainedCreate()).record;
  let last;
  for (let i = 0; i < 3; i++) {
    last = retainedErase(current);
    f.apply(last);
    if (i < 2) current = f.apply(retainedRecreate(f.pull().at(-1))).record;
  }
  f.lab.recoverSnapshot(snapshot);
  freshSession(f.directory);
  assert.equal(f.pull().length, 3);
  assert.deepEqual(f.pull().at(-1).marker, last.marker);
  assert.equal(f.pull().at(-1).revision, 6);
});

test("account deletion dominates retained markers while preserving the other account", (t) => {
  const f = fixture(t);
  const head = f.apply(retainedCreate()).record;
  const other = f.lab.connectRecords("session-control");
  const control = other.apply({ context: other.context(), command: retainedCreate("control") })
    .result.record;
  const snapshot = f.lab.snapshot();
  f.apply(retainedErase(head));
  f.lab.requestDeletion({
    sessionId: "session-old",
    expectedUserId: "old",
    operationId: "erase-account",
    generation: f.lab.status().generation,
  });
  f.lab.recoverSnapshot(snapshot);
  const remaining = rows(f.directory, "app.sqlite", "record_heads");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].incarnation, control.incarnation);
});

test("tampered retained SQL markers keep reads and writes closed", (t) => {
  const f = fixture(t);
  const head = f.apply(retainedCreate()).record;
  const command = retainedErase(head);
  f.apply(command);
  const recreation = retainedRecreate(f.pull().at(-1));
  withDatabase(f.directory, "app.sqlite", (db) => {
    const bad = structuredClone(command.marker);
    bad.head.lineageId = randomUUID();
    db.prepare("UPDATE record_changes SET marker=? WHERE deleted=1").run(JSON.stringify(bad));
  });
  assert.throws(() => f.pull(), /Erased record change/);
  assert.throws(() => f.apply(recreation), /Erased record change/);
});

test("rejects reuse of an earlier active version even if the supplied ancestry omits it", (t) => {
  const f = fixture(t);
  const first = f.apply(retainedCreate()).record;
  const next = f.apply(retainedUpdate(first)).record;
  const recycled = retainedErase(next);
  recycled.marker.head.versionId = first.payload.head.versionId;
  recycled.marker.head.ancestorVersionIds = [next.payload.head.versionId];
  assert.throws(() => f.apply(recycled), /version cannot be reused/);
  assert.equal(history(f.directory).length, 0);
});

test("an older record lab is rejected instead of silently acquiring marker coverage", (t) => {
  const f = fixture(t);
  withDatabase(f.directory, "app.sqlite", (db) => {
    db.exec(
      "ALTER TABLE record_heads DROP COLUMN marker; ALTER TABLE record_changes DROP COLUMN marker",
    );
  });
  assert.throws(() => f.connection.context(), /marker/);
  assert.equal(history(f.directory).length, 0);
});

test("two processes racing a retained erase and update produce only one CAS winner", async (t) => {
  const f = fixture(t);
  const head = f.apply(retainedCreate()).record;
  const deletion = retainedErase(head);
  const commands = [deletion, retainedUpdate(head)];
  const context = f.connection.context();
  const run = (command) =>
    new Promise((resolve, reject) => {
      const process = spawn(
        globalThis.process.execPath,
        [child, f.directory, "record-command", JSON.stringify({ context, command })],
        { windowsHide: true },
      );
      let output = "";
      let error = "";
      process.stdout.on("data", (data) => {
        output += data;
      });
      process.stderr.on("data", (data) => {
        error += data;
      });
      process.on("error", reject);
      process.on("close", (code) => {
        if (code !== 0) reject(new Error(error));
        else resolve(JSON.parse(output).result);
      });
    });
  const [erased, updated] = await Promise.all(commands.map(run));
  if (erased.status === "erased") {
    assert.equal(updated.status, "erased");
    assertErased(f, head, deletion.marker);
  } else {
    assert.equal(erased.status, "conflict");
    assert.equal(updated.status, "accepted");
    assert.equal(history(f.directory).length, 0);
  }
});

for (const field of [
  "protocol",
  "instanceId",
  "databaseLineage",
  "accountGeneration",
  "recoveryGeneration",
]) {
  test(`retained recreation rechecks ${field} before SQL effects or receipt replay`, (t) => {
    const f = deletedFixture(t);
    const command = retainedRecreate(f.marker);
    const context = { ...f.connection.context(), [field]: randomUUID() };
    for (const accepted of [false, true]) {
      if (accepted) f.apply(command);
      const before = recordState(f);
      assert.throws(() => f.connection.apply({ context, command }));
      assert.deepEqual(recordState(f), before);
      assert.equal(history(f.directory).length, 1);
    }
  });
}

for (const field of ["incarnation", "revision"]) {
  test(`retained recreation rejects stale erased ${field} without advancing the record`, (t) => {
    const f = deletedFixture(t);
    const command = retainedRecreate(f.marker);
    command.expectedErased[field] = field === "incarnation" ? randomUUID() : f.marker.revision + 1;
    const before = recordState(f);
    assert.equal(f.apply(command).status, "erased");
    assert.deepEqual(recordState(f).slice(0, -1), before.slice(0, -1));
    assert.equal(history(f.directory).length, 1);
    // A rejected command keeps its ID; changing the expected head cannot turn it into success.
    assert.throws(
      () => f.apply({ ...command, expectedErased: retainedRecreate(f.marker).expectedErased }),
      /reused/,
    );
  });
}

test("retained recreation replays the same receipt after reopen and rejects changed content under its ID", (t) => {
  const f = deletedFixture(t);
  const command = retainedRecreate(f.marker);
  const accepted = f.apply(command);
  const before = recordState(f);
  const reopened = new RecoveryLab(f.directory, fixtureScope);
  try {
    const connection = reopened.connectRecords("session-old");
    assert.deepEqual(connection.apply({ context: connection.context(), command }).result, {
      ...accepted,
      replayed: true,
    });
    const changed = structuredClone(command);
    changed.payload.consent = { text: "different confirmation" };
    assert.throws(
      () => connection.apply({ context: connection.context(), command: changed }),
      /reused/,
    );
    assert.deepEqual(recordState(f), before);
  } finally {
    reopened.close();
  }
});

test("retained recreation accepts the 64th ancestor but cannot override a missing deletion ancestor", (t) => {
  const f = deletedFixture(t);
  const command = retainedRecreate(f.marker);
  command.payload.head.ancestorVersionIds = [
    f.marker.marker.head.versionId,
    ...Array.from({ length: 63 }, randomUUID),
  ];
  const missing = structuredClone(command);
  missing.payload.head.ancestorVersionIds[0] = randomUUID();
  assert.throws(() => f.apply(missing), /transition/);
  const overlong = structuredClone(command);
  overlong.payload.head.ancestorVersionIds.push(randomUUID());
  assert.throws(() => f.apply(overlong));
  assert.equal(f.apply(command).status, "accepted");
});

test("known versions from an erased lifetime cannot be recycled by recreation or later update", (t) => {
  const f = deletedFixture(t);
  const command = retainedRecreate(f.marker);
  command.payload.head.versionId = f.original.payload.head.versionId;
  command.payload.head.ancestorVersionIds = [f.marker.marker.head.versionId];
  assert.throws(() => f.apply(command), /version cannot be reused/);
  const newer = f.apply(retainedRecreate(f.marker)).record;
  const update = retainedUpdate(newer);
  update.payload.head.versionId = f.original.payload.head.versionId;
  update.payload.head.ancestorVersionIds = [newer.payload.head.versionId];
  assert.throws(() => f.apply(update), /version cannot be reused/);
  assert.deepEqual(f.pull().at(-1), newer);
});

for (const [table, event] of [
  ["record_heads", "UPDATE"],
  ["record_lifetimes", "INSERT"],
  ["record_changes", "INSERT"],
  ["record_receipts", "INSERT"],
  ["record_cursors", "UPDATE"],
]) {
  for (const failure of ["IGNORE", "ABORT"]) {
    test(`retained recreation rolls back every effect on ${table} ${failure}`, (t) => {
      const f = deletedFixture(t);
      const command = retainedRecreate(f.marker);
      const before = recordState(f);
      withDatabase(f.directory, "app.sqlite", (db) =>
        db.exec(
          `CREATE TRIGGER reject_recreation BEFORE ${event} ON ${table} BEGIN SELECT RAISE(${failure === "IGNORE" ? "IGNORE" : "ABORT, 'synthetic failure'"}); END;`,
        ),
      );
      assert.throws(() => f.apply(command), /verification|synthetic failure/);
      assert.deepEqual(recordState(f), before);
      assert.equal(history(f.directory).length, 1);
      withDatabase(f.directory, "app.sqlite", (db) => db.exec("DROP TRIGGER reject_recreation"));
      assert.equal(f.apply(command).status, "accepted");
    });
  }
}

for (const sameId of [false, true]) {
  test(`two retained recreation processes with ${sameId ? "the same" : "different"} IDs create one lifetime`, async (t) => {
    const f = deletedFixture(t);
    const command = retainedRecreate(f.marker);
    const results = await Promise.all([
      runRecordChild(f, command),
      runRecordChild(f, sameId ? command : retainedRecreate(f.marker)),
    ]);
    if (sameId) {
      assert.ok(results.every((result) => result.status === "accepted"));
      assert.equal(results.filter((result) => result.replayed).length, 1);
      assert.deepEqual(results[0].record, results[1].record);
    } else {
      assert.equal(results.filter((result) => result.status === "accepted").length, 1);
      assert.equal(results.filter((result) => result.status === "conflict").length, 1);
    }
    const lifetimes = rows(f.directory, "app.sqlite", "record_lifetimes");
    assert.equal(lifetimes.length, 2);
    assert.equal(lifetimes.filter((row) => row.erased_revision === null).length, 1);
    assert.equal(f.pull().at(-1).payload.head.lineageId, f.original.payload.head.lineageId);
  });
}

for (const stage of ["beforeRecordCommit", "afterRecordCommit"]) {
  test(`retained recreation retries exactly once after process death at ${stage}`, (t) => {
    const f = deletedFixture(t);
    const command = retainedRecreate(f.marker);
    const result = spawnSync(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.connection.context(), command }),
        stage,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(result.status, 86, result.stderr);
    const retried = f.apply(command);
    assert.equal(retried.status, "accepted");
    assert.equal(retried.replayed, stage === "afterRecordCommit");
    assert.equal(rows(f.directory, "app.sqlite", "record_lifetimes").length, 2);
  });
}
