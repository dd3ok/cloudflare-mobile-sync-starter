// Local, synthetic-data recovery engine. Not imported by the Worker or client packages.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const genesis = "0".repeat(64);
const ttl = 7 * 24 * 60 * 60 * 1000;
const files = ["app.sqlite", "history.sqlite", "witness.sqlite", "coordination.sqlite"];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => hash(readFileSync(path));
const scopeKey = (scope) => JSON.stringify([scope.instance, scope.lineage, scope.baseline]);

function database(path, create = false) {
  if (!create && !existsSync(path)) throw new Error("Recovery component missing");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
  return db;
}

function transaction(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function identifier(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Invalid recovery identifier");
  }
  return value;
}

export function createRecoveryLab(directory, scope) {
  for (const value of [scope.instance, scope.lineage, scope.baseline]) identifier(value);
  mkdirSync(directory); // Must be a new directory: never initialize over existing databases.
  const opened = files.map((file) => database(join(directory, file), true));
  try {
    const [app, history, witness, coordination] = opened;
    const migrations = new URL("../../apps/worker/migrations/", import.meta.url);
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      app.exec(readFileSync(new URL(file, migrations), "utf8"));
    }
    app.exec("CREATE TABLE recovery_lab_identity (scope TEXT NOT NULL)");
    app.prepare("INSERT INTO recovery_lab_identity VALUES (?)").run(scopeKey(scope));
    history.exec(`
      CREATE TABLE intent (
        seq INTEGER PRIMARY KEY, operation TEXT NOT NULL UNIQUE, target TEXT NOT NULL,
        accepted_at TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL, mac TEXT NOT NULL
      ) STRICT;
      CREATE TABLE completion (operation TEXT PRIMARY KEY, completed_at TEXT NOT NULL) STRICT;
      CREATE TRIGGER intent_no_delete BEFORE DELETE ON intent BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER intent_no_update BEFORE UPDATE ON intent BEGIN SELECT RAISE(ABORT,'immutable'); END;
    `);
    witness.exec(`
      CREATE TABLE state (
        id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, signing_key TEXT NOT NULL,
        seq INTEGER NOT NULL, digest TEXT NOT NULL, generation TEXT NOT NULL,
        fence TEXT NOT NULL CHECK(fence IN ('open','closed'))
      ) STRICT;
      CREATE TABLE snapshot (id TEXT PRIMARY KEY, digest TEXT NOT NULL) STRICT;
    `);
    witness
      .prepare("INSERT INTO state VALUES (1, ?, ?, 0, ?, ?, 'open')")
      .run(scopeKey(scope), randomBytes(32).toString("hex"), genesis, randomUUID());
    coordination.exec("CREATE TABLE recovery_lab_lock (id INTEGER PRIMARY KEY)");
  } finally {
    for (const db of opened) db.close();
  }
  return new RecoveryLab(directory, scope);
}

export class RecoveryLab {
  #directory;
  #scope;
  #app;
  #history;
  #witness;
  #coordination;
  #fault;

  constructor(directory, scope, fault = () => {}) {
    for (const file of files) {
      if (!existsSync(join(directory, file))) throw new Error("Recovery component missing");
    }
    this.#directory = directory;
    this.#scope = scopeKey(scope);
    this.#fault = fault;
    const opened = [];
    try {
      for (const file of files) opened.push(database(join(directory, file)));
      [this.#app, this.#history, this.#witness, this.#coordination] = opened;
      this.#state();
      this.#identity(this.#app);
    } catch (error) {
      for (const db of opened) db.close();
      throw error;
    }
  }

  close() {
    for (const db of [this.#app, this.#history, this.#witness, this.#coordination]) db.close();
  }

  #state() {
    const state = this.#witness.prepare("SELECT * FROM state WHERE id=1").get();
    if (!state || state.scope !== this.#scope) throw new Error("Recovery scope mismatch");
    return state;
  }

  #identity(db) {
    if (db.prepare("SELECT scope FROM recovery_lab_identity").get()?.scope !== this.#scope) {
      throw new Error("Snapshot scope mismatch");
    }
  }

  #locked(action) {
    // All lab admissions and effects share this OS-backed SQLite writer lock, across processes.
    // It is NOT a distributed Worker lock and cannot fence callers bypassing this module.
    return transaction(this.#coordination, () => {
      // Another authority process may have replaced the synthetic APP_DB during recovery.
      this.#app.close();
      this.#app = database(join(this.#directory, "app.sqlite"));
      return action();
    });
  }

  #digest(row) {
    return hash(
      JSON.stringify([
        1,
        this.#scope,
        row.seq,
        row.operation,
        row.target,
        row.accepted_at,
        row.previous,
      ]),
    );
  }

  #verify() {
    const state = this.#state();
    const rows = this.#history.prepare("SELECT * FROM intent ORDER BY seq").all();
    let previous = genesis;
    for (const [index, row] of rows.entries()) {
      identifier(row.operation);
      identifier(row.target);
      const digest = this.#digest(row);
      const mac = createHmac("sha256", state.signing_key).update(digest).digest("hex");
      if (
        row.seq !== index + 1 ||
        row.previous !== previous ||
        row.digest !== digest ||
        row.mac !== mac
      ) {
        throw new Error("Recovery history integrity failure");
      }
      previous = digest;
    }
    const witnessedDigest = state.seq === 0 ? genesis : rows[state.seq - 1]?.digest;
    if (witnessedDigest !== state.digest)
      throw new Error("Recovery history rollback or truncation");
    return rows;
  }

  #recordWitness(rows) {
    const last = rows.at(-1);
    this.#fault("beforeWitness");
    this.#witness
      .prepare("UPDATE state SET seq=?, digest=? WHERE id=1")
      .run(last?.seq ?? 0, last?.digest ?? genesis);
    this.#fault("afterWitness");
  }

  #admit(sessionId, generation, allowPending = false) {
    const rows = this.#verify();
    const state = this.#state();
    if (state.fence !== "open" || generation !== state.generation)
      throw new Error("Recovery fenced");
    if (!allowPending && state.seq !== rows.length) throw new Error("Unwitnessed recovery intent");
    const session = this.#app
      .prepare("SELECT userId, expiresAt, createdAt FROM session WHERE id=?")
      .get(identifier(sessionId));
    if (
      !session ||
      !Number.isFinite(Date.parse(session.expiresAt)) ||
      !Number.isFinite(Date.parse(session.createdAt)) ||
      Date.parse(session.createdAt) > Date.now() ||
      Date.parse(session.expiresAt) <= Date.now()
    )
      throw new Error("Session rejected");
    if (!allowPending && rows.some((row) => row.target === session.userId)) {
      throw new Error("Account generation deleted or pending deletion");
    }
    return { session, rows };
  }

  status() {
    return this.#locked(() => {
      const rows = this.#verify();
      const state = this.#state();
      return {
        generation: state.generation,
        fence: state.fence,
        intents: rows.length,
        witnessed: state.seq,
        completed: this.#history.prepare("SELECT COUNT(*) AS n FROM completion").get().n,
      };
    });
  }

  #prepareDeletion({ sessionId, generation, expectedUserId, operationId }) {
    identifier(operationId);
    identifier(expectedUserId);
    const admitted = this.#admit(sessionId, generation, true);
    const { session } = admitted;
    if (
      session.userId !== expectedUserId ||
      Date.now() - Date.parse(session.createdAt) > 86_400_000
    ) {
      throw new Error("Deletion authorization rejected");
    }
    let rows = admitted.rows;
    let intent = rows.find((row) => row.operation === operationId);
    if (intent && intent.target !== expectedUserId) throw new Error("Idempotency target mismatch");
    if (!intent) {
      if (rows.some((row) => row.target === expectedUserId))
        throw new Error("Deletion already pending");
      intent = {
        seq: rows.length + 1,
        operation: operationId,
        target: expectedUserId,
        accepted_at: new Date().toISOString(),
        previous: rows.at(-1)?.digest ?? genesis,
      };
      const digest = this.#digest(intent);
      const mac = createHmac("sha256", this.#state().signing_key).update(digest).digest("hex");
      this.#fault("beforeIntent");
      this.#history
        .prepare("INSERT INTO intent VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          intent.seq,
          intent.operation,
          intent.target,
          intent.accepted_at,
          intent.previous,
          digest,
          mac,
        );
      this.#fault("afterIntent");
      rows = this.#verify();
    }
    this.#recordWitness(rows);
    return intent;
  }

  requestDeletion(request) {
    return this.#locked(() => this.#finish(this.#prepareDeletion(request)));
  }

  // Internal authority operation, not an unauthenticated public status/deletion endpoint.
  resume(operationId) {
    return this.#locked(() => this.#finish(this.#resumeIntent(operationId)));
  }

  #resumeIntent(operationId) {
    const rows = this.#verify();
    if (this.#state().fence !== "open") throw new Error("Recovery fenced");
    const intent = rows.find((row) => row.operation === identifier(operationId));
    if (!intent) throw new Error("Unknown deletion intent");
    this.#recordWitness(rows);
    return intent;
  }

  // Local integration only. The supplied commit owns its APP_DB transaction; this lock
  // stays held across await so another authority process cannot restore beneath it.
  connectDeletion(commit) {
    const run = async (prepare) => {
      this.#coordination.exec("BEGIN IMMEDIATE");
      try {
        this.#app.close();
        this.#app = database(join(this.#directory, "app.sqlite"));
        const intent = prepare();
        const outcome = await commit(this.#app, {
          operationId: intent.operation,
          userId: intent.target,
        });
        this.#fault("afterAppCommit");
        this.#verifyAbsent(intent.target);
        const completed = this.#complete(intent);
        this.#coordination.exec("COMMIT");
        return { ...completed, outcome };
      } catch (error) {
        this.#coordination.exec("ROLLBACK");
        throw error;
      }
    };
    return {
      request: (request) => run(() => this.#prepareDeletion(request)),
      resume: (operationId) => run(() => this.#resumeIntent(operationId)),
    };
  }

  #apply(intent, receipt) {
    transaction(this.#app, () => {
      const exists = this.#app.prepare("SELECT id FROM user WHERE id=?").get(intent.target);
      if (receipt && exists) {
        const providers = this.#app
          .prepare("SELECT DISTINCT providerId FROM account WHERE userId=? ORDER BY providerId")
          .all(intent.target);
        const result = JSON.stringify({
          operationId: intent.operation,
          serverDataDeleted: true,
          providerRevocations: providers.map((row) => ({
            providerId: row.providerId,
            status: "unconfirmed",
          })),
          completedAt: intent.accepted_at,
        });
        this.#app
          .prepare("INSERT OR IGNORE INTO account_deletion_receipt VALUES (?, ?, ?, ?, ?)")
          .run(
            hash(intent.operation),
            hash(intent.target),
            result,
            intent.accepted_at,
            Date.parse(intent.accepted_at) + ttl,
          );
      }
      if (receipt) {
        const stored = this.#app
          .prepare("SELECT subject_hash FROM account_deletion_receipt WHERE operation_hash=?")
          .get(hash(intent.operation));
        if ((stored || exists) && stored?.subject_hash !== hash(intent.target))
          throw new Error("Receipt target mismatch");
      }
      this.#app.prepare("DELETE FROM user WHERE id=?").run(intent.target);
      this.#fault("beforeAppCommit");
      this.#verifyAbsent(intent.target);
    });
    this.#fault("afterAppCommit");
  }

  #verifyAbsent(target) {
    if (this.#app.prepare("SELECT id FROM user WHERE id=?").get(target)) {
      throw new Error("Deletion target survived");
    }
    for (const [table, column] of [
      ["account", "userId"],
      ["session", "userId"],
      ["sync_records", "user_id"],
      ["sync_changes", "user_id"],
      ["sync_mutations", "user_id"],
      ["mobile_auth_handoff", "user_id"],
    ]) {
      if (this.#app.prepare(`SELECT 1 FROM ${table} WHERE ${column}=? LIMIT 1`).get(target)) {
        throw new Error("Dependent deletion target survived");
      }
    }
  }

  #finish(intent) {
    this.#apply(intent, true);
    return this.#complete(intent);
  }

  #complete(intent) {
    this.#fault("beforeCompletion");
    this.#history
      .prepare("INSERT OR IGNORE INTO completion VALUES (?, ?)")
      .run(intent.operation, new Date().toISOString());
    this.#fault("afterCompletion");
    return { operationId: intent.operation, state: "completed" };
  }

  putNote({ sessionId, generation, recordId, text }) {
    return this.#locked(() => {
      const { session } = this.#admit(sessionId, generation);
      const id = identifier(recordId);
      if (typeof text !== "string" || text.length > 4096) throw new Error("Invalid synthetic note");
      const revision =
        this.#app
          .prepare(
            "SELECT revision FROM sync_records WHERE user_id=? AND collection='notes-v1' AND record_id=?",
          )
          .get(session.userId, id)?.revision ?? 0;
      this.#app
        .prepare(`INSERT INTO sync_mutations
        (user_id,mutation_id,collection,record_id,operation,base_revision,payload,created_at)
        VALUES (?,?,'notes-v1',?,'put',?,?,?)`)
        .run(
          session.userId,
          randomUUID(),
          id,
          revision,
          JSON.stringify({ text }),
          new Date().toISOString(),
        );
    });
  }

  snapshot() {
    return this.#locked(() => {
      this.#verify();
      if (this.#state().fence !== "open") throw new Error("Recovery fenced");
      const id = randomUUID();
      const path = join(this.#directory, `snapshot-${id}.sqlite`);
      this.#app.close();
      try {
        copyFileSync(join(this.#directory, "app.sqlite"), path, constants.COPYFILE_EXCL);
      } finally {
        this.#app = database(join(this.#directory, "app.sqlite"));
      }
      this.#witness.prepare("INSERT INTO snapshot VALUES (?, ?)").run(id, fileHash(path));
      return id;
    });
  }

  recoverSnapshot(snapshotId) {
    return this.#locked(() => {
      // Commit the fence independently: a process crash must never roll it back to open.
      this.#witness.prepare("UPDATE state SET fence='closed' WHERE id=1").run();
      this.#fault("afterRecoveryClose");
      const rows = this.#verify();
      this.#recordWitness(rows);
      const snapshot = this.#witness
        .prepare("SELECT digest FROM snapshot WHERE id=?")
        .get(identifier(snapshotId));
      const path = join(this.#directory, `snapshot-${snapshotId}.sqlite`);
      if (!snapshot || fileHash(path) !== snapshot.digest)
        throw new Error("Snapshot integrity failure");
      const candidate = new DatabaseSync(path, { readOnly: true });
      try {
        this.#identity(candidate);
      } finally {
        candidate.close();
      }
      this.#app.close();
      try {
        copyFileSync(path, join(this.#directory, "app.sqlite"));
      } finally {
        this.#app = database(join(this.#directory, "app.sqlite"));
      }
      this.#fault("afterSnapshotRestore");
      for (const row of rows) this.#apply(row, false);
      transaction(this.#app, () => {
        for (const table of [
          "session",
          "native_google_auth_attempt",
          "mobile_auth_handoff",
          "verification",
        ]) {
          this.#app.exec(`DELETE FROM ${table}`);
          if (this.#app.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n !== 0) {
            throw new Error("Restored authentication state survived");
          }
        }
      });
      this.#fault("afterReplay");
      this.#verify();
      this.#fault("beforeReopen");
      const generation = randomUUID();
      this.#witness
        .prepare("UPDATE state SET generation=?, fence='open' WHERE id=1")
        .run(generation);
      return { generation, replayed: rows.length };
    });
  }
}
