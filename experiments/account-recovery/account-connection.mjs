import { deleteAccountData, readAccountDeletionReceipt } from "../../apps/worker/src/account.ts";
import { accountDeletionOperationIdSchema } from "../../packages/api-contract/src/index.ts";

export function connectAccountDeletion(lab) {
  const connected = lab.connectDeletion(commitAccountDeletion);
  return {
    async request(request) {
      accountDeletionOperationIdSchema.parse(request.operationId);
      return connected.request(request);
    },
    async resume(operationId) {
      accountDeletionOperationIdSchema.parse(operationId);
      return connected.resume(operationId);
    },
  };
}

// Only the D1 operations used by account.ts, backed by real local SQLite statements.
// This is neither a D1 emulator nor an HTTP/authentication adapter.
export function localAccountDatabase(sqlite, beforeCommit = () => {}) {
  const statement = (sql, values = []) => {
    const execute = () => {
      const prepared = sqlite.prepare(sql);
      if (/^\s*SELECT\b/i.test(sql)) {
        return { success: true, results: prepared.all(...values), meta: { changes: 0 } };
      }
      const result = prepared.run(...values);
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    };
    return {
      bind: (...bound) => statement(sql, bound),
      execute,
      async run() {
        return execute();
      },
      async all() {
        return { success: true, results: sqlite.prepare(sql).all(...values) };
      },
      async first(column) {
        const row = sqlite.prepare(sql).get(...values);
        return row ? (column === undefined ? row : row[column]) : null;
      },
    };
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((item) => item.execute());
        beforeCommit();
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export async function commitAccountDeletion(
  sqlite,
  { operationId, userId, beforeCommit = () => {} },
) {
  const db = localAccountDatabase(sqlite, beforeCommit);
  const receiptInput = { operationId, expectedSubjectId: userId };
  await deleteAccountData(db, userId, receiptInput);
  const receipt = await readAccountDeletionReceipt(db, receiptInput);
  if (!receipt) throw new Error("Existing account deletion did not produce a valid receipt");
  return receipt;
}
