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
function localAccountDatabase(sqlite) {
  const statement = (sql, values = []) => {
    const execute = () => {
      const result = sqlite.prepare(sql).run(...values);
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
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export async function commitAccountDeletion(sqlite, { operationId, userId }) {
  const db = localAccountDatabase(sqlite);
  const receiptInput = { operationId, expectedSubjectId: userId };
  await deleteAccountData(db, userId, receiptInput);
  const receipt = await readAccountDeletionReceipt(db, receiptInput);
  if (!receipt) throw new Error("Existing account deletion did not produce a valid receipt");
  return receipt;
}
