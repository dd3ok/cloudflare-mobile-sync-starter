import { fixtureScope } from "./fixtures.mjs";
import { RecoveryLab } from "./recovery.mjs";

const [directory, operation, value, faultStage] = process.argv.slice(2);
const lab = new RecoveryLab(directory, fixtureScope, (stage) => {
  if (stage === faultStage) process.exit(86); // Deliberately bypass finally/rollback/close.
});
try {
  if (operation === "delete") {
    lab.requestDeletion({
      sessionId: "session-old",
      expectedUserId: "old",
      operationId: "delete-old",
      generation: lab.status().generation,
    });
  } else if (operation === "recover") {
    lab.recoverSnapshot(value);
  } else if (operation === "resume") {
    lab.resume(value || "delete-old");
  } else if (operation === "erase-record") {
    lab.eraseRecord(JSON.parse(value));
  } else if (operation === "purge-request") {
    lab.purgeRequest(JSON.parse(value));
  } else if (operation === "record-command") {
    process.stdout.write(
      JSON.stringify(lab.connectRecords("session-old").apply(JSON.parse(value))),
    );
  } else {
    throw new Error("Unknown synthetic child action");
  }
} finally {
  lab.close();
}
