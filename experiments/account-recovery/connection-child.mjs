import { register } from "node:module";
import { fixtureScope } from "./fixtures.mjs";
import { RecoveryLab } from "./recovery.mjs";

register(new URL("./typescript-loader.mjs", import.meta.url));
const { connectAccountDeletion } = await import("./account-connection.mjs");
const [directory, operationId, faultStage, action = "request"] = process.argv.slice(2);
const lab = new RecoveryLab(directory, fixtureScope, (stage) => {
  if (stage === faultStage) process.exit(86); // No rollback, finally, or graceful close.
});
try {
  const connected = connectAccountDeletion(lab);
  if (action === "request") {
    await connected.request({
      sessionId: "session-old",
      expectedUserId: "old",
      generation: lab.status().generation,
      operationId,
    });
  } else if (action === "resume") {
    await connected.resume(operationId);
  } else {
    throw new Error("Unknown connection child action");
  }
} finally {
  lab.close();
}
