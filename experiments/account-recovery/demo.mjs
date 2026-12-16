import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";

const parent = new URL("../../.work/", import.meta.url);
mkdirSync(parent, { recursive: true });
const directory = fileURLToPath(new URL(`recovery-lab-demo-${randomUUID()}`, parent));
createRecoveryLab(directory, fixtureScope).close();
seedAccount(directory, "old");
seedAccount(directory, "control");
let lab = new RecoveryLab(directory, fixtureScope, (stage) => {
  if (stage === "afterWitness") throw new Error("Simulated interruption after durable witness");
});
try {
  const generation = lab.status().generation;
  const snapshot = lab.snapshot();
  try {
    lab.requestDeletion({
      sessionId: "session-old",
      expectedUserId: "old",
      operationId: "demo-delete",
      generation,
    });
  } catch (error) {
    if (error.message !== "Simulated interruption after durable witness") throw error;
    console.log("Interrupted before application deletion; durable intent retained.");
  }
  lab.close();
  lab = new RecoveryLab(directory, fixtureScope);
  lab.resume("demo-delete");
  const recovered = lab.recoverSnapshot(snapshot);
  console.log(
    JSON.stringify(
      {
        scope: "SYNTHETIC LOCAL DATA ONLY",
        replayedDeletions: recovered.replayed,
        recoveryGenerationChanged: generation !== recovered.generation,
        remainingAccounts: withDatabase(
          directory,
          "app.sqlite",
          (db) => db.prepare("SELECT COUNT(*) AS n FROM user").get().n,
        ),
        restoredSessions: withDatabase(
          directory,
          "app.sqlite",
          (db) => db.prepare("SELECT COUNT(*) AS n FROM session").get().n,
        ),
        status: lab.status().fence,
        localArtifacts: directory,
      },
      null,
      2,
    ),
  );
} finally {
  lab.close();
}
