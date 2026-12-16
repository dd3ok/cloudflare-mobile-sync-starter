import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const fixtureScope = {
  instance: "synthetic",
  lineage: "app-1",
  baseline: "empty-1",
  requestLineage: "requests-1",
};

// Privileged synthetic fixture setup only; never a provider-authentication adapter.
export function seedAccount(directory, id, providerSubject = id) {
  const db = new DatabaseSync(join(directory, "app.sqlite"));
  db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  try {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,1,?,?)",
    ).run(id, "Synthetic user", `${id}@example.test`, now, now);
    db.prepare(
      "INSERT INTO account (id,accountId,providerId,userId,createdAt,updatedAt) VALUES (?,?,'google',?,?,?)",
    ).run(`account-${id}`, providerSubject, id, now, now);
    db.prepare(
      "INSERT INTO session (id,token,userId,expiresAt,createdAt,updatedAt) VALUES (?,?,?,?,?,?)",
    ).run(
      `session-${id}`,
      `synthetic-only-${id}`,
      id,
      new Date(Date.now() + 3600000).toISOString(),
      now,
      now,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export function withDatabase(directory, file, action) {
  const db = new DatabaseSync(join(directory, file));
  try {
    return action(db);
  } finally {
    db.close();
  }
}
