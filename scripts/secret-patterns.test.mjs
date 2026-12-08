import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { historySecretGrepPattern, matchingSecretPatterns } from "./secret-patterns.mjs";

test("scans Unicode paths and reports each historical commit using path-specific rules", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "sync-secret-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=.git/empty-hooks",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git("init", "--quiet");
  const value = "x".repeat(32);
  const config = "한글 설정.env";
  const assignment = `better_auth_secret=${value}\n`;
  writeFileSync(join(cwd, config), assignment);
  writeFileSync(join(cwd, "example.ts"), assignment);
  git("add", "-f", "--", config, "example.ts");
  git("commit", "-qm", "fixture");
  const first = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "same tree");
  const second = git("rev-parse", "HEAD");

  const script = fileURLToPath(new URL("./check-secrets.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`current: ${config} (server secret assignment)`));
  for (const commit of [first, second]) {
    assert.ok(result.stderr.includes(`history: ${commit}:${config} (server secret assignment)`));
  }
  assert.ok(!result.stderr.includes("example.ts"));
  assert.ok(!result.stderr.includes(value));
});

test("recognizes structured provider and platform credentials", () => {
  const samples = [
    ["Google API key", ["AIza", "A".repeat(32)].join("")],
    ["Google OAuth client secret", ["GOCSPX-", "a".repeat(24)].join("")],
    ["GitHub fine-grained token", ["github_pat_", "a".repeat(50)].join("")],
    ["AWS access key", ["AKIA", "A".repeat(16)].join("")],
    ["Slack token", ["xoxb-", "a".repeat(20)].join("")],
  ];

  for (const [expected, content] of samples) {
    assert.deepEqual(matchingSecretPatterns("src/example.ts", content), [expected]);
  }
});

test("checks named server-secret assignments in configuration and source files", () => {
  const serverSecretName = ["BETTER", "_AUTH_SECRET"].join("");
  const envAssignment = [`${serverSecretName}=`, "a".repeat(32)].join("");
  const sourceAssignment = [`const ${serverSecretName} = "`, "a".repeat(32), `";`].join("");
  const templateAssignment = [`const ${serverSecretName} = `, "`", "b".repeat(32), "`;"].join("");
  const yamlAssignment = [`${serverSecretName}: `, "c".repeat(32)].join("");
  assert.deepEqual(matchingSecretPatterns("apps/worker/.dev.vars", envAssignment), [
    "server secret assignment",
  ]);
  assert.deepEqual(matchingSecretPatterns("apps/worker/src/auth.ts", sourceAssignment), [
    "server secret assignment",
  ]);
  assert.deepEqual(matchingSecretPatterns("apps/worker/src/auth.ts", templateAssignment), [
    "server secret assignment",
  ]);
  assert.deepEqual(matchingSecretPatterns("deploy/config.yaml", yamlAssignment), [
    "server secret assignment",
  ]);
  assert.deepEqual(
    matchingSecretPatterns("apps/worker/.dev.vars", `REQUEST_SUBJECT_HMAC_KEY=${"d".repeat(32)}`),
    ["server secret assignment"],
  );
  assert.deepEqual(
    matchingSecretPatterns(
      "apps/worker/src/config.ts",
      "const env = { GOOGLE_CLIENT_SECRET: googleClientSecret };",
    ),
    [],
  );
  assert.deepEqual(
    matchingSecretPatterns(
      "apps/worker/.dev.vars.example",
      "BETTER_AUTH_SECRET=replace-with-32-or-more-random-bytes",
    ),
    [],
  );
  assert.deepEqual(
    matchingSecretPatterns(
      "apps/worker/.env.production.example",
      "BETTER_AUTH_SECRETS=1:replace-with-the-same-random-secret",
    ),
    [],
  );
  assert.deepEqual(
    matchingSecretPatterns(
      "apps/worker/test/auth.test.ts",
      "GOOGLE_CLIENT_SECRET: 'unit-test-only-placeholder-value'",
    ),
    [],
  );
});

test("checks Cloudflare token assignments without flagging placeholders", () => {
  assert.deepEqual(
    matchingSecretPatterns("scripts/deploy.mjs", `CLOUDFLARE_API_TOKEN = "${"a".repeat(40)}"`),
    ["Cloudflare API token assignment"],
  );
  assert.deepEqual(
    matchingSecretPatterns(".env.example", "CLOUDFLARE_API_TOKEN=replace-with-a-scoped-api-token"),
    [],
  );
});

test("selects named secret assignments for Git history blob inspection", () => {
  const candidate = new RegExp(historySecretGrepPattern, "iu");
  for (const name of [
    "CLOUDFLARE_API_TOKEN",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_SECRETS",
    "GOOGLE_CLIENT_SECRET",
    "REQUEST_PORTAL_TURNSTILE_SECRET_KEY",
    "REQUEST_SUBJECT_HMAC_KEY",
  ]) {
    assert.equal(candidate.test(name), true, name);
  }
});
