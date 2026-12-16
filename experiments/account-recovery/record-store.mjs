// Disposable SQLite experiment only; not a migration or a production D1 adapter.
import { randomUUID } from "node:crypto";
import {
  recordCommandSchema,
  recordHeadSchema,
  recordIncarnationSchema,
  recordResultSchema,
} from "../../packages/api-contract/dist/recovery-records.js";
import {
  authorizeRetainedCommand,
  validateRetainedTransition,
  verifyRetainedHead,
} from "./retained-record-policy.mjs";

const tables = [
  "record_heads",
  "record_changes",
  "record_receipts",
  "record_lifetimes",
  "record_cursors",
];
export function createRecordStore(db) {
  db.exec(`
    CREATE TABLE record_cursors (user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
      cursor INTEGER NOT NULL) STRICT;
    CREATE TABLE record_lifetimes (user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      predecessor TEXT, created_revision INTEGER NOT NULL, erased_revision INTEGER,
      PRIMARY KEY(user_id,collection,record_id,incarnation)) STRICT;
    CREATE TABLE record_heads (user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      revision INTEGER NOT NULL, cursor INTEGER NOT NULL, deleted INTEGER NOT NULL,
      payload TEXT, updated_at TEXT NOT NULL, marker TEXT, PRIMARY KEY(user_id,collection,record_id)) STRICT;
    CREATE TABLE record_changes (user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      revision INTEGER NOT NULL, cursor INTEGER NOT NULL, deleted INTEGER NOT NULL,
      payload TEXT, updated_at TEXT NOT NULL, marker TEXT, PRIMARY KEY(user_id,cursor)) STRICT;
    CREATE INDEX record_changes_target ON record_changes(user_id,collection,record_id,incarnation);
    CREATE TABLE record_receipts (user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL, collection TEXT NOT NULL, record_id TEXT NOT NULL,
      incarnation TEXT, result_incarnation TEXT, metadata TEXT NOT NULL, command TEXT,
      result TEXT NOT NULL, PRIMARY KEY(user_id,operation_id)) STRICT;
    CREATE INDEX record_receipts_target ON record_receipts(user_id,collection,record_id);
  `);
}

export function recordStoreUsed(db, userId) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='record_cursors' AND type='table'").get())
    return false;
  return Boolean(db.prepare("SELECT 1 FROM record_cursors WHERE user_id=?").get(userId));
}

export function verifyRecordAccountAbsent(db, userId) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='record_cursors' AND type='table'").get())
    return;
  for (const table of tables) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE user_id=? LIMIT 1`).get(userId))
      throw new Error("Record account erasure failed");
  }
}

export function assertRecordIsolation(db, userId) {
  // Merely opening an older lab must not initialize a new format or invent a baseline.
  for (const table of tables) db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
  for (const table of ["record_heads", "record_changes"])
    db.prepare(`SELECT marker FROM ${table} LIMIT 1`).get();
  for (const table of [
    "sync_records",
    "sync_changes",
    "sync_mutations",
    "recovery_record_identity",
  ]) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE user_id=? LIMIT 1`).get(userId))
      throw new Error("Record protocol baseline coverage required");
  }
  for (const row of db.prepare("SELECT * FROM record_heads WHERE user_id=?").all(userId))
    verifyHeadLifetime(db, userId, row);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
function metadata(command) {
  const { payload, ...rest } = command;
  return canonical(rest);
}
const key = (userId, command) => [userId, command.collection, command.recordId];
const headRow = (db, userId, command) =>
  db
    .prepare("SELECT * FROM record_heads WHERE user_id=? AND collection=? AND record_id=?")
    .get(...key(userId, command));
const lifetime = (db, userId, command, incarnation) =>
  db
    .prepare(
      "SELECT * FROM record_lifetimes WHERE user_id=? AND collection=? AND record_id=? AND incarnation=?",
    )
    .get(...key(userId, command), incarnation);
function head(row) {
  return recordHeadSchema.parse({
    collection: row.collection,
    recordId: row.record_id,
    incarnation: row.incarnation,
    revision: row.revision,
    cursor: row.cursor,
    deleted: row.deleted === 1,
    payload: row.payload === null ? null : JSON.parse(row.payload),
    updatedAt: row.updated_at,
    ...(row.marker === null ? {} : { marker: JSON.parse(row.marker) }),
  });
}
function verifyHeadLifetime(db, userId, row) {
  const current = head(row);
  verifyRetainedHead(userId, current);
  const own = lifetime(db, userId, current, current.incarnation);
  if (
    ![0, 1].includes(row.deleted) ||
    !own ||
    !Number.isSafeInteger(own.created_revision) ||
    own.created_revision < 1 ||
    current.revision < own.created_revision ||
    (current.deleted ? own.erased_revision !== current.revision : own.erased_revision !== null)
  )
    throw new Error("Record lifetime coverage missing");
  const seen = new Set();
  let child = own;
  while (child.predecessor !== null) {
    if (seen.has(child.incarnation)) throw new Error("Record lifetime cycle");
    seen.add(child.incarnation);
    const parent = lifetime(db, userId, current, child.predecessor);
    if (
      !parent ||
      parent.erased_revision !== child.created_revision - 1 ||
      parent.created_revision >= child.created_revision
    )
      throw new Error("Record predecessor coverage missing");
    child = parent;
  }
  if (child.created_revision !== 1) throw new Error("Record origin coverage missing");
}
function targetResult(command, status, incarnation = command.incarnation) {
  return recordResultSchema.parse({
    operationId: command.operationId,
    collection: command.collection,
    recordId: command.recordId,
    incarnation,
    status,
  });
}

function saveReceipt(db, userId, command, result) {
  const resultIncarnation =
    result.record?.incarnation ?? result.current?.incarnation ?? result.incarnation ?? null;
  const subject =
    command.operation === "create" || result.status === "erased"
      ? (resultIncarnation ?? headRow(db, userId, command)?.incarnation ?? null)
      : command.incarnation;
  db.prepare("INSERT INTO record_receipts VALUES (?,?,?,?,?,?,?,?,?)").run(
    userId,
    command.operationId,
    command.collection,
    command.recordId,
    subject,
    resultIncarnation,
    metadata(command),
    result.status === "erased" ? null : canonical(command),
    JSON.stringify(result),
  );
  const saved = db
    .prepare("SELECT result,metadata FROM record_receipts WHERE user_id=? AND operation_id=?")
    .get(userId, command.operationId);
  if (!saved || saved.metadata !== metadata(command) || saved.result !== JSON.stringify(result))
    throw new Error("Record receipt verification failed");
  return result;
}

function nextCursor(db, userId, liveDelta) {
  const current =
    db.prepare("SELECT cursor FROM record_cursors WHERE user_id=?").get(userId)?.cursor ?? 0;
  const live = db
    .prepare("SELECT COUNT(*) AS n FROM record_heads WHERE user_id=? AND deleted=0")
    .get(userId).n;
  // One future erase change per surviving live record must remain possible.
  if (
    !Number.isSafeInteger(current) ||
    current >= Number.MAX_SAFE_INTEGER ||
    Number.MAX_SAFE_INTEGER - (current + 1) < live + liveDelta
  )
    throw new Error("Record cursor capacity exhausted");
  db.prepare(
    "INSERT INTO record_cursors VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET cursor=excluded.cursor",
  ).run(userId, current + 1);
  if (
    db.prepare("SELECT cursor FROM record_cursors WHERE user_id=?").get(userId)?.cursor !==
    current + 1
  )
    throw new Error("Record cursor verification failed");
  return current + 1;
}

function writeHead(db, userId, value, liveDelta) {
  const record = recordHeadSchema.parse({ ...value, cursor: nextCursor(db, userId, liveDelta) });
  const values = [
    userId,
    record.collection,
    record.recordId,
    record.incarnation,
    record.revision,
    record.cursor,
    Number(record.deleted),
    record.deleted ? null : JSON.stringify(record.payload),
    record.updatedAt,
    record.marker === undefined ? null : canonical(record.marker),
  ];
  db.prepare(`INSERT INTO record_heads VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,collection,record_id)
    DO UPDATE SET incarnation=excluded.incarnation,revision=excluded.revision,cursor=excluded.cursor,
    deleted=excluded.deleted,payload=excluded.payload,updated_at=excluded.updated_at,marker=excluded.marker`).run(
    ...values,
  );
  db.prepare("INSERT INTO record_changes VALUES (?,?,?,?,?,?,?,?,?,?)").run(...values);
  const stored = headRow(db, userId, record);
  const change = db
    .prepare("SELECT * FROM record_changes WHERE user_id=? AND cursor=?")
    .get(userId, record.cursor);
  if (
    !stored ||
    !change ||
    canonical(head(stored)) !== canonical(record) ||
    canonical(head(change)) !== canonical(record)
  )
    throw new Error("Record write verification failed");
  return record;
}

export function parseRecordErasure(action) {
  if (
    Object.keys(action).sort().join(",") !== "command,createdRevision,kind,predecessor" ||
    action.kind !== "record-incarnation"
  )
    throw new Error("Invalid record erasure action");
  const command = recordCommandSchema.parse(action.command);
  if (
    !["erase", "retain"].includes(command.operation) ||
    !Number.isSafeInteger(action.createdRevision) ||
    action.createdRevision < 1 ||
    action.createdRevision > command.baseRevision
  )
    throw new Error("Invalid record erasure lifetime");
  if (action.predecessor === null) {
    if (action.createdRevision !== 1) throw new Error("Invalid first record lifetime");
  } else {
    recordIncarnationSchema.parse(action.predecessor);
    if (action.createdRevision < 3 || action.predecessor === command.incarnation)
      throw new Error("Invalid recreated record lifetime");
  }
  return {
    kind: "record-incarnation",
    command,
    createdRevision: action.createdRevision,
    predecessor: action.predecessor,
  };
}

// Called inside the lab's serialized APP_DB transaction. Erase returns an action for the
// existing append/witness/apply/complete path; no nested transaction or unchecked effect callback.
export function prepareRecordCommand(db, userId, command) {
  authorizeRetainedCommand(userId, command);
  const receipt = db
    .prepare("SELECT * FROM record_receipts WHERE user_id=? AND operation_id=?")
    .get(userId, command.operationId);
  if (receipt) {
    if (
      receipt.metadata !== metadata(command) ||
      (receipt.command !== null && receipt.command !== canonical(command))
    )
      throw new Error("Record operation ID reused");
    const result = recordResultSchema.parse(JSON.parse(receipt.result));
    return { result: "replayed" in result ? { ...result, replayed: true } : result };
  }
  const row = headRow(db, userId, command);
  const current = row ? head(row) : null;
  if (
    !current &&
    db
      .prepare("SELECT 1 FROM record_lifetimes WHERE user_id=? AND collection=? AND record_id=?")
      .get(...key(userId, command))
  )
    throw new Error("Record head coverage missing");
  const ownLifetime = command.incarnation
    ? lifetime(db, userId, command, command.incarnation)
    : null;
  if (current && !lifetime(db, userId, command, current.incarnation))
    throw new Error("Record incarnation coverage missing");
  let result;
  if (ownLifetime?.erased_revision !== null && ownLifetime?.erased_revision !== undefined) {
    result = targetResult(command, "erased");
  } else if (command.operation === "create") {
    const expected = command.expectedErased;
    const allowed = !current
      ? expected === null
      : current.deleted &&
        expected?.incarnation === current.incarnation &&
        expected.revision === current.revision;
    if (!allowed)
      result = current?.deleted
        ? targetResult(command, "erased", current.incarnation)
        : { operationId: command.operationId, status: "conflict", replayed: false, current: null };
  } else if (!current || current.incarnation !== command.incarnation) {
    result = targetResult(command, "incarnation_mismatch");
  } else if (current.deleted) {
    result = targetResult(command, "erased");
  } else if (current.revision !== command.baseRevision) {
    result = { operationId: command.operationId, status: "conflict", replayed: false, current };
  }
  if (result) return { result: saveReceipt(db, userId, command, result) };
  validateRetainedTransition(db, userId, command, current);
  if (command.operation === "erase" || command.operation === "retain") {
    return {
      action: parseRecordErasure({
        kind: "record-incarnation",
        command,
        createdRevision: ownLifetime.created_revision,
        predecessor: ownLifetime.predecessor,
      }),
    };
  }
  const incarnation = command.operation === "create" ? randomUUID() : command.incarnation;
  const revision = (current?.revision ?? 0) + 1;
  if (command.operation === "create") {
    db.prepare("INSERT INTO record_lifetimes VALUES (?,?,?,?,?,?,NULL)").run(
      ...key(userId, command),
      incarnation,
      current?.incarnation ?? null,
      revision,
    );
    const created = lifetime(db, userId, command, incarnation);
    if (
      !created ||
      created.created_revision !== revision ||
      created.predecessor !== (current?.incarnation ?? null)
    )
      throw new Error("Record lifetime verification failed");
  }
  const record = writeHead(
    db,
    userId,
    {
      incarnation,
      revision,
      deleted: false,
      updatedAt: new Date().toISOString(),
      collection: command.collection,
      recordId: command.recordId,
      payload: command.payload,
    },
    command.operation === "create" ? 1 : 0,
  );
  return {
    result: saveReceipt(db, userId, command, {
      operationId: command.operationId,
      status: "accepted",
      replayed: false,
      record,
    }),
  };
}

function isDescendant(db, userId, command, current) {
  let next = lifetime(db, userId, command, current.incarnation);
  const seen = new Set();
  while (next && !seen.has(next.incarnation)) {
    seen.add(next.incarnation);
    if (next.predecessor === command.incarnation)
      return next.created_revision > command.baseRevision + 1;
    const parent = next.predecessor ? lifetime(db, userId, command, next.predecessor) : null;
    if (parent && next.created_revision <= parent.created_revision) return false;
    next = parent;
  }
  return false;
}

export function verifyRecordErasure(db, intent, action) {
  const command = action.command;
  const userId = intent.target;
  authorizeRetainedCommand(userId, command);
  const marker = command.operation === "retain" ? canonical(command.marker) : null;
  const current = headRow(db, userId, command);
  if (current) verifyHeadLifetime(db, userId, current);
  if (
    current &&
    current.incarnation === command.incarnation &&
    (!current.deleted ||
      current.payload !== null ||
      current.marker !== marker ||
      current.revision !== command.baseRevision + 1)
  )
    throw new Error("Record erasure verification failed");
  if (
    current &&
    current.incarnation !== command.incarnation &&
    !isDescendant(db, userId, command, current)
  )
    throw new Error("Record descendant coverage missing");
  if (db.prepare("SELECT 1 FROM user WHERE id=?").get(userId)) {
    const identity = lifetime(db, userId, command, command.incarnation);
    if (!current || identity?.erased_revision !== command.baseRevision + 1)
      throw new Error("Erased record head missing");
    if (
      !db
        .prepare(
          "SELECT 1 FROM record_changes WHERE user_id=? AND collection=? AND record_id=? AND incarnation=? AND revision=? AND deleted=1 AND payload IS NULL AND marker IS ?",
        )
        .get(...key(userId, command), command.incarnation, command.baseRevision + 1, marker)
    )
      throw new Error("Erased record change missing");
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM record_changes WHERE user_id=? AND collection=? AND record_id=? AND incarnation=? AND (deleted<>1 OR payload IS NOT NULL OR marker IS NOT ?)",
      )
      .get(...key(userId, command), command.incarnation, marker)
  )
    throw new Error("Erased record change survived");
  const receipts = db
    .prepare(
      "SELECT * FROM record_receipts WHERE user_id=? AND collection=? AND record_id=? AND (incarnation=? OR result_incarnation=?)",
    )
    .all(...key(userId, command), command.incarnation, command.incarnation);
  for (const receipt of receipts) {
    if (
      receipt.command !== null ||
      canonical(JSON.parse(receipt.result)) !==
        canonical(targetResult({ ...command, operationId: receipt.operation_id }, "erased"))
    )
      throw new Error("Erased record receipt survived");
  }
}

export function applyIncarnationErasure(db, intent, action) {
  const { command } = action;
  const userId = intent.target;
  authorizeRetainedCommand(userId, command);
  if (!db.prepare("SELECT 1 FROM user WHERE id=?").get(userId)) {
    verifyRecordAccountAbsent(db, userId);
    return;
  }
  assertRecordIsolation(db, userId);
  const existing = lifetime(db, userId, command, command.incarnation);
  if (
    existing &&
    (existing.created_revision !== action.createdRevision ||
      existing.predecessor !== action.predecessor ||
      (existing.erased_revision !== null && existing.erased_revision !== command.baseRevision + 1))
  )
    throw new Error("Record lifetime mismatch");
  db.prepare(`INSERT INTO record_lifetimes VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,collection,record_id,incarnation)
    DO UPDATE SET erased_revision=excluded.erased_revision`).run(
    ...key(userId, command),
    command.incarnation,
    action.predecessor,
    action.createdRevision,
    command.baseRevision + 1,
  );
  const current = headRow(db, userId, command);
  const advancesErasedAncestor =
    current?.deleted &&
    current.incarnation !== command.incarnation &&
    isDescendant(
      db,
      userId,
      { ...command, incarnation: current.incarnation, baseRevision: current.revision - 1 },
      { incarnation: command.incarnation },
    );
  if (
    !current ||
    advancesErasedAncestor ||
    (current.incarnation === command.incarnation && !current.deleted)
  ) {
    if (current && current.revision > command.baseRevision)
      throw new Error("Record changed after erasure reservation");
    writeHead(
      db,
      userId,
      {
        collection: command.collection,
        recordId: command.recordId,
        incarnation: command.incarnation,
        revision: command.baseRevision + 1,
        deleted: true,
        payload: null,
        ...(command.operation === "retain" ? { marker: command.marker } : {}),
        updatedAt: intent.accepted_at,
      },
      current && !current.deleted ? -1 : 0,
    );
  }
  db.prepare(
    "DELETE FROM record_changes WHERE user_id=? AND collection=? AND record_id=? AND incarnation=? AND deleted=0",
  ).run(...key(userId, command), command.incarnation);
  const receipts = db
    .prepare(
      "SELECT operation_id FROM record_receipts WHERE user_id=? AND collection=? AND record_id=? AND (incarnation=? OR result_incarnation=?)",
    )
    .all(...key(userId, command), command.incarnation, command.incarnation);
  for (const receipt of receipts) {
    const result = targetResult({ ...command, operationId: receipt.operation_id }, "erased");
    db.prepare(
      "UPDATE record_receipts SET command=NULL,result=? WHERE user_id=? AND operation_id=?",
    ).run(JSON.stringify(result), userId, receipt.operation_id);
  }
  // Erase retry identity survives even when the restored snapshot predates the command.
  const result = targetResult(command, "erased");
  db.prepare(`INSERT INTO record_receipts VALUES (?,?,?,?,?,?,?,NULL,?) ON CONFLICT(user_id,operation_id)
    DO NOTHING`).run(
    userId,
    command.operationId,
    command.collection,
    command.recordId,
    command.incarnation,
    command.incarnation,
    metadata(command),
    JSON.stringify(result),
  );
  verifyRecordErasure(db, intent, action);
}

export function pullRecordChanges(db, userId, query) {
  const cursor =
    db.prepare("SELECT cursor FROM record_cursors WHERE user_id=?").get(userId)?.cursor ?? 0;
  if (query.cursor > cursor) throw new Error("Record cursor ahead of server");
  const rows = db
    .prepare(
      "SELECT * FROM record_changes WHERE user_id=? AND collection=? AND cursor>? ORDER BY cursor LIMIT ?",
    )
    .all(userId, query.collection, query.cursor, query.limit + 1);
  const changes = rows.slice(0, query.limit).map(head);
  return {
    changes,
    nextCursor: changes.at(-1)?.cursor ?? query.cursor,
    hasMore: rows.length > query.limit,
  };
}
