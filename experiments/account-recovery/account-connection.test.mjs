import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { commitAccountDeletion, connectAccountDeletion } from "./account-connection.mjs";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";

const root = fileURLToPath(new URL(`../../.work/recovery-lab-${randomUUID()}/`, import.meta.url));
mkdirSync(root, { recursive: true });
const labs = [];
afterEach(() => {
  for (const lab of labs.splice(0)) lab.close();
});

function fixture(fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  labs.push(lab);
  const request = {
    sessionId: "session-old",
    expectedUserId: "old",
    operationId: randomUUID(),
    generation: lab.status().generation,
  };
  return { directory, lab, request, connected: connectAccountDeletion(lab) };
}

const count = (directory, table, where = "1=1", file = "app.sqlite") =>
  withDatabase(
    directory,
    file,
    (db) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n,
  );

function runChild(directory, operationId, stage, action = "request") {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./connection-child.mjs", import.meta.url)),
        directory,
        operationId,
        stage,
        action,
      ],
      { windowsHide: true },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Connection child timed out"));
    }, 20_000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0 && code !== 86) reject(new Error(`Child exit ${code}: ${stderr}`));
      else resolve(code);
    });
  });
}

it.each([
  "beforeIntent",
  "afterIntent",
  "beforeWitness",
  "afterWitness",
  "beforeAppCommit",
  "afterAppCommit",
  "beforeCompletion",
  "afterCompletion",
])(
  "reopens actual account connection after process exit at %s",
  async (stage) => {
    const { directory, lab, request, connected } = fixture();
    const snapshot = lab.snapshot();
    expect(await runChild(directory, request.operationId, stage)).toBe(86);
    const committed = ["afterAppCommit", "beforeCompletion", "afterCompletion"].includes(stage);
    expect(count(directory, "user", "id='old'")).toBe(committed ? 0 : 1);
    expect(count(directory, "account_deletion_receipt")).toBe(committed ? 1 : 0);
    expect(lab.status().completed).toBe(stage === "afterCompletion" ? 1 : 0);
    if (stage === "beforeIntent") await connected.request(request);
    else expect(await runChild(directory, request.operationId, "none", "resume")).toBe(0);
    seedAccount(directory, "new", "old");
    const receipt = withDatabase(directory, "app.sqlite", (db) =>
      db.prepare("SELECT * FROM account_deletion_receipt").get(),
    );
    await connected.resume(request.operationId);
    expect(count(directory, "user", "id='new'")).toBe(1);
    expect(
      withDatabase(directory, "app.sqlite", (db) =>
        db.prepare("SELECT * FROM account_deletion_receipt").get(),
      ),
    ).toEqual(receipt);
    expect(lab.status()).toMatchObject({ intents: 1, witnessed: 1, completed: 1 });
    lab.recoverSnapshot(snapshot);
    expect(count(directory, "user", "id='old'")).toBe(0);
    expect(count(directory, "session")).toBe(0);
    expect(count(directory, "account_deletion_receipt")).toBe(0);
  },
  45_000,
);

it("keeps the coordination lock across await and rejects overlapping work without rollback", async () => {
  const { directory, lab, request } = fixture();
  let release;
  let entered;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  const connected = lab.connectDeletion(async (...args) => {
    entered();
    await paused;
    return commitAccountDeletion(...args);
  });
  const pending = connected.request(request);
  try {
    await ready;
    await expect(connected.resume(request.operationId)).rejects.toThrow(/transaction/i);
    expect(count(directory, "user", "id='old'")).toBe(1);
  } finally {
    release();
    await pending;
  }
  expect(lab.status().completed).toBe(1);
  expect(count(directory, "user", "id='old'")).toBe(0);
});

it("uses the existing account function and returns its schema-validated receipt", async () => {
  const { directory, lab, request, connected } = fixture();
  const result = await connected.request(request);
  expect(result.state).toBe("completed");
  expect(result.outcome.operationId).toBe(request.operationId);
  expect(result.outcome.serverDataDeleted).toBe(true);
  expect(result.outcome.providerRevocations).toEqual([
    { providerId: "google", status: "unconfirmed" },
  ]);
  expect(count(directory, "user", "id='old'")).toBe(0);
  expect(count(directory, "user", "id='control'")).toBe(1);
  expect(count(directory, "account_deletion_receipt")).toBe(1);
  expect(lab.status().witnessed).toBe(1);
});

it("does not call the account function before independent witness acknowledgment", async () => {
  const { directory, lab, request } = fixture((stage) => {
    if (stage === "beforeWitness") throw new Error("Witness unavailable");
  });
  let calls = 0;
  const connected = lab.connectDeletion(async (...args) => {
    calls++;
    return commitAccountDeletion(...args);
  });
  await expect(connected.request(request)).rejects.toThrow("Witness unavailable");
  expect(calls).toBe(0);
  expect(count(directory, "user", "id='old'")).toBe(1);
  expect(count(directory, "account_deletion_receipt")).toBe(0);
});

it.each(["ABORT", "IGNORE"])(
  "preserves the existing account transaction's %s guard and retries",
  async (action) => {
    const { directory, lab, request, connected } = fixture();
    withDatabase(directory, "app.sqlite", (db) =>
      db.exec(`CREATE TRIGGER failure BEFORE DELETE ON user
    WHEN OLD.id='old' BEGIN SELECT ${action === "ABORT" ? "RAISE(ABORT,'injected')" : "RAISE(IGNORE)"}; END`),
    );
    await expect(connected.request(request)).rejects.toThrow();
    expect(count(directory, "user", "id='old'")).toBe(1);
    expect(count(directory, "account_deletion_receipt")).toBe(0);
    expect(lab.status().completed).toBe(0);
    withDatabase(directory, "app.sqlite", (db) => db.exec("DROP TRIGGER failure"));
    await expect(connected.resume(request.operationId)).resolves.toMatchObject({
      state: "completed",
    });
  },
);

it("recovers response loss through the existing receipt and protects a replacement account", async () => {
  let interrupt = true;
  const { directory, lab, request, connected } = fixture((stage) => {
    if (stage === "afterAppCommit" && interrupt) throw new Error("Response lost");
  });
  await expect(connected.request(request)).rejects.toThrow("Response lost");
  expect(lab.status().completed).toBe(0);
  const original = withDatabase(directory, "app.sqlite", (db) =>
    db.prepare("SELECT * FROM account_deletion_receipt").get(),
  );
  seedAccount(directory, "new", "old");
  interrupt = false;
  const resumed = await connected.resume(request.operationId);
  expect(resumed.outcome.completedAt).toBe(original.completed_at);
  expect(count(directory, "user", "id='new'")).toBe(1);
  expect(
    withDatabase(
      directory,
      "app.sqlite",
      (db) => db.prepare("SELECT expires_at FROM account_deletion_receipt").get().expires_at,
    ),
  ).toBe(original.expires_at);
  expect(lab.status().intents).toBe(1);
});

it("rejects wrong authorization before writing intent or invoking deletion", async () => {
  const { directory, lab, request, connected } = fixture();
  await expect(connected.request({ ...request, expectedUserId: "control" })).rejects.toThrow(
    "authorization",
  );
  expect(lab.status().intents).toBe(0);
  expect(count(directory, "user")).toBe(2);
});

it("rejects invalid operation IDs before recording an irrevocable intent", async () => {
  const { directory, lab, request, connected } = fixture();
  await expect(connected.request({ ...request, operationId: "not-a-uuid" })).rejects.toThrow();
  expect(lab.status().intents).toBe(0);
  expect(count(directory, "user")).toBe(2);
  expect(count(directory, "account_deletion_receipt")).toBe(0);
});

it("does not manufacture a new receipt when the existing receipt has expired", async () => {
  let interrupt = true;
  const { directory, lab, request, connected } = fixture((stage) => {
    if (stage === "afterAppCommit" && interrupt) throw new Error("Response lost");
  });
  await expect(connected.request(request)).rejects.toThrow("Response lost");
  withDatabase(directory, "app.sqlite", (db) =>
    db.exec("UPDATE account_deletion_receipt SET expires_at=1"),
  );
  interrupt = false;
  await expect(connected.resume(request.operationId)).rejects.toThrow();
  expect(count(directory, "account_deletion_receipt")).toBe(0);
  expect(lab.status().completed).toBe(0);
  lab.resume(request.operationId);
  expect(lab.status().completed).toBe(1);
  expect(count(directory, "account_deletion_receipt")).toBe(0);
});

it("never interprets a record erasure intent as whole-account deletion", async () => {
  const { directory, lab, request, connected } = fixture();
  lab.putNote({
    sessionId: request.sessionId,
    generation: request.generation,
    recordId: "note",
    text: "synthetic",
  });
  const incarnation = withDatabase(
    directory,
    "app.sqlite",
    (db) =>
      db.prepare("SELECT incarnation FROM recovery_record_identity WHERE user_id='old'").get()
        .incarnation,
  );
  lab.eraseRecord({
    ...request,
    collection: "notes-v1",
    recordId: "note",
    incarnation,
    revision: 1,
  });
  await expect(connected.resume(request.operationId)).rejects.toThrow(
    "Not an account deletion intent",
  );
  expect(count(directory, "user", "id='old'")).toBe(1);
  expect(count(directory, "account_deletion_receipt")).toBe(0);
});
