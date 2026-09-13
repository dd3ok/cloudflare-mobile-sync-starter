// Local, synthetic-data recovery engine. Not imported by the Worker or client packages.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  recordApplyRequestSchema,
  recordApplyResponseSchema,
  recordPullRequestSchema,
  recordPullResponseSchema,
  recordRecoveryContextSchema,
} from "../../packages/api-contract/dist/recovery-records.js";
import { applyRecordErasure, applyRequestErasure, erasureAction } from "./erasure.mjs";
import {
  applyIncarnationErasure,
  assertRecordIsolation,
  createRecordStore,
  prepareRecordCommand,
  pullRecordChanges,
  recordStoreUsed,
  verifyRecordAccountAbsent,
  verifyRecordErasure,
} from "./record-store.mjs";

const genesis = "0".repeat(64);
const ttl = 7 * 24 * 60 * 60 * 1000;
const files = [
  "app.sqlite",
  "history.sqlite",
  "witness.sqlite",
  "coordination.sqlite",
  "requests.sqlite",
];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => hash(readFileSync(path));
const scopeKey = (scope) =>
  JSON.stringify([scope.instance, scope.lineage, scope.baseline, scope.requestLineage]);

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
  for (const value of [scope.instance, scope.lineage, scope.baseline, scope.requestLineage])
    identifier(value);
  mkdirSync(directory); // Must be a new directory: never initialize over existing databases.
  const opened = files.map((file) => database(join(directory, file), true));
  try {
    const [app, history, witness, coordination, requests] = opened;
    const migrations = new URL("../../apps/worker/migrations/", import.meta.url);
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      app.exec(readFileSync(new URL(file, migrations), "utf8"));
    }
    app.exec("CREATE TABLE recovery_lab_identity (scope TEXT NOT NULL)");
    app.prepare("INSERT INTO recovery_lab_identity VALUES (?)").run(scopeKey(scope));
    app.exec(`CREATE TABLE recovery_record_identity (
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      PRIMARY KEY(user_id,collection,record_id)) STRICT`);
    createRecordStore(app);
    const requestMigrations = new URL("../../apps/worker/request-migrations/", import.meta.url);
    for (const file of readdirSync(requestMigrations)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      requests.exec(readFileSync(new URL(file, requestMigrations), "utf8"));
    }
    requests.exec("CREATE TABLE recovery_lab_identity (scope TEXT NOT NULL)");
    requests.prepare("INSERT INTO recovery_lab_identity VALUES (?)").run(scopeKey(scope));
    history.exec(`
      CREATE TABLE intent (
        seq INTEGER PRIMARY KEY, operation TEXT NOT NULL UNIQUE, target TEXT NOT NULL,
        accepted_at TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL, mac TEXT NOT NULL,
        action TEXT NOT NULL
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
      CREATE TABLE snapshot (id TEXT PRIMARY KEY, digest TEXT NOT NULL, request_digest TEXT NOT NULL) STRICT;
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
  #requests;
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
      [this.#app, this.#history, this.#witness, this.#coordination, this.#requests] = opened;
      this.#state();
      this.#identity(this.#app);
      this.#identity(this.#requests);
    } catch (error) {
      for (const db of opened) db.close();
      throw error;
    }
  }

  close() {
    for (const db of [this.#app, this.#history, this.#witness, this.#coordination, this.#requests])
      db.close();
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
      this.#requests.close();
      this.#requests = database(join(this.#directory, "requests.sqlite"));
      return action();
    });
  }

  #digest(row) {
    return hash(
      JSON.stringify([
        2,
        this.#scope,
        row.seq,
        row.operation,
        row.target,
        row.accepted_at,
        row.previous,
        row.action,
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
      erasureAction(row.action);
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
    if (
      !allowPending &&
      rows.some(
        (row) => row.target === session.userId && erasureAction(row.action).kind === "account",
      )
    ) {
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
    const rows = admitted.rows;
    if (
      !rows.some((row) => row.operation === operationId) &&
      rows.some(
        (row) => row.target === expectedUserId && erasureAction(row.action).kind === "account",
      )
    ) {
      throw new Error("Deletion already pending");
    }
    return this.#appendErasure(expectedUserId, operationId, { kind: "account" }, rows);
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
  async #lockedAsync(action) {
    this.#coordination.exec("BEGIN IMMEDIATE");
    try {
      this.#app.close();
      this.#app = database(join(this.#directory, "app.sqlite"));
      this.#requests.close();
      this.#requests = database(join(this.#directory, "requests.sqlite"));
      const result = await action();
      this.#coordination.exec("COMMIT");
      return result;
    } catch (error) {
      this.#coordination.exec("ROLLBACK");
      throw error;
    }
  }

  #context(sessionId, generation = this.#state().generation) {
    const { session } = this.#admit(sessionId, generation);
    const [instanceId, databaseLineage] = JSON.parse(this.#scope);
    return {
      protocol: "recovery-v2",
      instanceId,
      databaseLineage,
      accountGeneration: session.userId,
      recoveryGeneration: generation,
    };
  }

  // Synthetic session selection only; production ingress must authenticate independently.
  recoveryContext(sessionId) {
    return this.#locked(() => this.#context(sessionId));
  }

  withRecoveryContext(sessionId, context, effect) {
    return this.#lockedAsync(async () => {
      const actual = this.#context(sessionId, context?.recoveryGeneration);
      this.#rejectRecordProtocol(actual.accountGeneration);
      if (Object.keys(actual).some((key) => actual[key] !== context?.[key])) {
        throw new Error("Recovery fenced");
      }
      if (
        this.#verify().some(
          (row) =>
            row.target === actual.accountGeneration && erasureAction(row.action).kind === "record",
        )
      ) {
        throw new Error("Record incarnation transport coverage required");
      }
      return { context: actual, response: await effect(this.#app, actual.accountGeneration) };
    });
  }

  #rejectRecordProtocol(userId) {
    if (
      recordStoreUsed(this.#app, userId) ||
      this.#verify().some(
        (row) => row.target === userId && erasureAction(row.action).kind === "record-incarnation",
      )
    ) {
      throw new Error("Record incarnation transport coverage required");
    }
  }

  #recordContext(sessionId, expected) {
    const { session, rows } = this.#admit(
      sessionId,
      expected?.recoveryGeneration ?? this.#state().generation,
      true,
    );
    if (
      rows.some(
        (row) =>
          row.target === session.userId &&
          ["account", "record"].includes(erasureAction(row.action).kind),
      )
    )
      throw new Error("Record account or baseline coverage required");
    const [instanceId, databaseLineage] = JSON.parse(this.#scope);
    const actual = recordRecoveryContextSchema.parse({
      protocol: "recovery-v2-records-1",
      instanceId,
      databaseLineage,
      accountGeneration: session.userId,
      recoveryGeneration: this.#state().generation,
    });
    if (expected && Object.keys(actual).some((name) => actual[name] !== expected[name]))
      throw new Error("Recovery fenced");
    assertRecordIsolation(this.#app, session.userId);
    return { actual, rows };
  }

  #recordGate(rows, retryOperation) {
    for (const row of rows) {
      const action = erasureAction(row.action);
      if (action.kind !== "record-incarnation") continue;
      const completed = this.#history
        .prepare("SELECT 1 FROM completion WHERE operation=?")
        .get(row.operation);
      if (!completed) {
        if (row.operation !== retryOperation) throw new Error("Record erasure pending");
      } else verifyRecordErasure(this.#app, row, action);
    }
    if (this.#state().seq !== rows.length && !retryOperation)
      throw new Error("Unwitnessed recovery intent");
  }

  // Synthetic session selection, with no production HTTP/auth adapter or raw SQL callback.
  connectRecords(sessionId) {
    return {
      context: () => this.#locked(() => this.#recordContext(sessionId).actual),
      apply: (input) => {
        const request = recordApplyRequestSchema.parse(input);
        return this.#locked(() => {
          const { actual, rows } = this.#recordContext(sessionId, request.context);
          const { command } = request;
          const operation = `record-${hash(JSON.stringify([actual.accountGeneration, command.operationId]))}`;
          const prior = rows.find((row) => row.operation === operation);
          if (
            prior &&
            (erasureAction(prior.action).kind !== "record-incarnation" ||
              JSON.stringify(erasureAction(prior.action).command) !== JSON.stringify(command))
          )
            throw new Error("Record operation ID reused");
          this.#recordGate(rows, prior ? operation : undefined);
          let prepared;
          if (!prior) {
            prepared = transaction(this.#app, () => {
              const value = prepareRecordCommand(this.#app, actual.accountGeneration, command);
              this.#fault("beforeRecordCommit");
              return value;
            });
            this.#fault("afterRecordCommit");
            if (prepared.result)
              return recordApplyResponseSchema.parse({ context: actual, result: prepared.result });
          }
          try {
            const intent = this.#appendErasure(
              actual.accountGeneration,
              operation,
              prior ? erasureAction(prior.action) : prepared.action,
            );
            this.#finish(intent);
          } catch (error) {
            // Only a verified durable matching intent permits a pending acknowledgment.
            if (!this.#verify().some((row) => row.operation === operation)) throw error;
            return recordApplyResponseSchema.parse({
              context: actual,
              result: {
                operationId: command.operationId,
                collection: command.collection,
                recordId: command.recordId,
                incarnation: command.incarnation,
                status: "pending",
              },
            });
          }
          return recordApplyResponseSchema.parse({
            context: actual,
            result: {
              operationId: command.operationId,
              collection: command.collection,
              recordId: command.recordId,
              incarnation: command.incarnation,
              status: "erased",
            },
          });
        });
      },
      pull: (input) => {
        const request = recordPullRequestSchema.parse(input);
        return this.#locked(() => {
          const { actual, rows } = this.#recordContext(sessionId, request.context);
          this.#recordGate(rows);
          return recordPullResponseSchema.parse({
            context: actual,
            response: pullRecordChanges(this.#app, actual.accountGeneration, request.query),
          });
        });
      },
    };
  }

  connectDeletion(commit) {
    const run = (prepare) =>
      this.#lockedAsync(async () => {
        const intent = prepare();
        if (erasureAction(intent.action).kind !== "account")
          throw new Error("Not an account deletion intent");
        const outcome = await commit(this.#app, {
          operationId: intent.operation,
          userId: intent.target,
          beforeCommit: () => this.#fault("beforeAppCommit"),
        });
        this.#fault("afterAppCommit");
        this.#verifyAbsent(intent.target);
        const completed = this.#complete(intent);
        return { ...completed, outcome };
      });
    return {
      request: (request) => run(() => this.#prepareDeletion(request)),
      resume: (operationId) => run(() => this.#resumeIntent(operationId)),
    };
  }

  #apply(intent, receipt) {
    const action = erasureAction(intent.action);
    if (action.kind !== "account") {
      const db = ["record", "record-incarnation"].includes(action.kind)
        ? this.#app
        : this.#requests;
      transaction(db, () => {
        if (action.kind === "record-incarnation") applyIncarnationErasure(db, intent, action);
        else if (action.kind === "record") applyRecordErasure(db, intent, action);
        else applyRequestErasure(db, intent, action);
        this.#fault("beforeAppCommit");
      });
      this.#fault("afterAppCommit");
      return;
    }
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
    verifyRecordAccountAbsent(this.#app, target);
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
      ["recovery_record_identity", "user_id"],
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
    return this.#locked(() =>
      transaction(this.#app, () => {
        const { session } = this.#admit(sessionId, generation);
        this.#rejectRecordProtocol(session.userId);
        const id = identifier(recordId);
        const priorIdentity = this.#app
          .prepare(
            "SELECT incarnation FROM recovery_record_identity WHERE user_id=? AND collection='notes-v1' AND record_id=?",
          )
          .get(session.userId, id);
        if (
          this.#verify().some((row) => {
            const action = erasureAction(row.action);
            return (
              row.target === session.userId &&
              action.kind === "record" &&
              action.collection === "notes-v1" &&
              action.recordId === id &&
              (!priorIdentity || action.incarnation === priorIdentity.incarnation)
            );
          })
        )
          throw new Error("Record incarnation erased or pending");
        if (typeof text !== "string" || text.length > 4096)
          throw new Error("Invalid synthetic note");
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
        if (!priorIdentity)
          this.#app
            .prepare("INSERT INTO recovery_record_identity VALUES (?,'notes-v1',?,?)")
            .run(session.userId, id, randomUUID());
      }),
    );
  }

  #appendErasure(target, operationId, action, rows = this.#verify()) {
    identifier(target);
    identifier(operationId);
    const encoded = JSON.stringify(erasureAction(action));
    const prior = rows.find((row) => row.operation === operationId);
    if (prior) {
      if (prior.target !== target || prior.action !== encoded)
        throw new Error("Idempotency target mismatch");
      this.#recordWitness(rows);
      return prior;
    }
    const intent = {
      seq: rows.length + 1,
      operation: operationId,
      target,
      accepted_at: new Date().toISOString(),
      previous: rows.at(-1)?.digest ?? genesis,
      action: encoded,
    };
    const digest = this.#digest(intent);
    const mac = createHmac("sha256", this.#state().signing_key).update(digest).digest("hex");
    this.#fault("beforeIntent");
    this.#history
      .prepare("INSERT INTO intent VALUES (?,?,?,?,?,?,?,?)")
      .run(
        intent.seq,
        intent.operation,
        target,
        intent.accepted_at,
        intent.previous,
        digest,
        mac,
        encoded,
      );
    this.#fault("afterIntent");
    this.#recordWitness(this.#verify());
    return intent;
  }

  eraseRecord({
    sessionId,
    generation,
    operationId,
    expectedUserId,
    collection,
    recordId,
    incarnation,
    revision,
    marker = null,
  }) {
    return this.#locked(() => {
      const { session, rows } = this.#admit(sessionId, generation);
      this.#rejectRecordProtocol(session.userId);
      if (session.userId !== expectedUserId) throw new Error("Deletion authorization rejected");
      const action = erasureAction({
        kind: "record",
        collection,
        recordId,
        incarnation,
        revision,
        marker,
      });
      if (
        action.marker &&
        (action.marker.head.lineageId !== incarnation ||
          action.marker.accountSlotKey !== hash(`synthetic:${session.userId}`) ||
          action.marker.head.schema !== "synthetic-lineage" ||
          action.marker.v !== 1)
      ) {
        throw new Error("Retained marker target mismatch");
      }
      const prior = rows.find((row) => row.operation === operationId);
      if (!prior) {
        const current = this.#app
          .prepare(`SELECT r.revision,i.incarnation FROM sync_records r
          JOIN recovery_record_identity i USING(user_id,collection,record_id)
          WHERE r.user_id=? AND r.collection=? AND r.record_id=?`)
          .get(session.userId, collection, recordId);
        if (current?.revision !== revision || current?.incarnation !== incarnation)
          return { state: "conflict" };
        if (
          rows.some((row) => {
            const other = erasureAction(row.action);
            return (
              row.target === session.userId &&
              other.kind === "record" &&
              other.collection === collection &&
              other.recordId === recordId &&
              other.incarnation === incarnation
            );
          })
        )
          throw new Error("Record erasure already pending or completed");
      }
      return this.#finish(this.#appendErasure(session.userId, operationId, action));
    });
  }

  // Privileged synthetic retention runner. It derives eligibility from persisted terminal state.
  purgeRequest({ caseId, operationId }) {
    return this.#locked(() => {
      const rows = this.#verify();
      if (this.#state().fence !== "open") throw new Error("Recovery fenced");
      const prior = rows.find((row) => row.operation === operationId);
      if (prior) {
        if (prior.target !== caseId || erasureAction(prior.action).kind !== "request-detail")
          throw new Error("Idempotency target mismatch");
        this.#recordWitness(rows);
        return this.#finish(prior);
      }
      if (
        rows.some(
          (row) => row.target === caseId && erasureAction(row.action).kind === "request-detail",
        )
      )
        throw new Error("Request purge already pending");
      const row = this.#requests
        .prepare("SELECT status,purge_after FROM request_case WHERE case_id=?")
        .get(identifier(caseId));
      if (
        !row ||
        row.status === "pending" ||
        !Number.isSafeInteger(row.purge_after) ||
        row.purge_after > Date.now()
      ) {
        throw new Error("Request purge not eligible");
      }
      return this.#finish(
        this.#appendErasure(caseId, operationId, {
          kind: "request-detail",
          purgeAfter: row.purge_after,
        }),
      );
    });
  }

  snapshot() {
    return this.#locked(() => {
      this.#verify();
      if (this.#state().fence !== "open") throw new Error("Recovery fenced");
      const id = randomUUID();
      const path = join(this.#directory, `snapshot-${id}.sqlite`);
      const requestPath = join(this.#directory, `snapshot-${id}-requests.sqlite`);
      this.#app.close();
      this.#requests.close();
      try {
        copyFileSync(join(this.#directory, "app.sqlite"), path, constants.COPYFILE_EXCL);
        copyFileSync(
          join(this.#directory, "requests.sqlite"),
          requestPath,
          constants.COPYFILE_EXCL,
        );
      } finally {
        this.#app = database(join(this.#directory, "app.sqlite"));
        this.#requests = database(join(this.#directory, "requests.sqlite"));
      }
      this.#witness
        .prepare("INSERT INTO snapshot VALUES (?, ?, ?)")
        .run(id, fileHash(path), fileHash(requestPath));
      return id;
    });
  }

  recoverSnapshot(snapshotId, target = "both") {
    return this.#locked(() => {
      // Commit the fence independently: a process crash must never roll it back to open.
      this.#witness.prepare("UPDATE state SET fence='closed' WHERE id=1").run();
      this.#fault("afterRecoveryClose");
      if (!["both", "app", "requests"].includes(target)) throw new Error("Invalid restore target");
      const rows = this.#verify();
      this.#recordWitness(rows);
      const snapshot = this.#witness
        .prepare("SELECT digest,request_digest FROM snapshot WHERE id=?")
        .get(identifier(snapshotId));
      const path = join(this.#directory, `snapshot-${snapshotId}.sqlite`);
      const requestPath = join(this.#directory, `snapshot-${snapshotId}-requests.sqlite`);
      if (
        !snapshot ||
        fileHash(path) !== snapshot.digest ||
        fileHash(requestPath) !== snapshot.request_digest
      )
        throw new Error("Snapshot integrity failure");
      const candidate = new DatabaseSync(path, { readOnly: true });
      try {
        this.#identity(candidate);
      } finally {
        candidate.close();
      }
      this.#app.close();
      this.#requests.close();
      try {
        if (target !== "requests") copyFileSync(path, join(this.#directory, "app.sqlite"));
        if (target !== "app") copyFileSync(requestPath, join(this.#directory, "requests.sqlite"));
      } finally {
        this.#app = database(join(this.#directory, "app.sqlite"));
        this.#requests = database(join(this.#directory, "requests.sqlite"));
      }
      this.#identity(this.#requests);
      this.#fault("afterSnapshotRestore");
      for (const row of rows) {
        this.#apply(row, false);
        if (erasureAction(row.action).kind === "record-incarnation") this.#complete(row);
      }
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
