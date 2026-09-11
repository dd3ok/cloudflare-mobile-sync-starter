import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["experiments/account-recovery/account-connection.test.mjs"],
  },
});
