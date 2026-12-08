import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { historySecretGrepPattern, matchingSecretPatterns } from "./secret-patterns.mjs";

function git(args, options = {}) {
  const result = spawnSync("git", args, { windowsHide: true, ...options });
  if (result.error || (result.status !== 0 && !(args[0] === "grep" && result.status === 1))) {
    throw new Error(`Git ${args[0]} failed during the secret scan.`);
  }
  return result.stdout;
}

function nulRecords(output) {
  const records = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end < 0) throw new Error("Incomplete Git output.");
    records.push(output.subarray(start, end));
    start = end + 1;
  }
  return records;
}

function displayPath(path) {
  return isUtf8(path) ? path.toString() : `[path bytes: ${path.toString("hex")}]`;
}

const files = nulRecords(
  git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
).filter((file) => file.toString() !== "pnpm-lock.yaml");

const findings = [];
for (const file of files) {
  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue;
  }

  const patterns = matchingSecretPatterns(file.toString(), content);
  if (patterns.length > 0) {
    findings.push(`${displayPath(file)} (${patterns.join(", ")})`);
  }
}

const historyFindings = new Set();
const patternsByBlobAndPath = new Map();
const commits = git(["rev-list", "HEAD"], { encoding: "utf8" }).split(/\r?\n/u).filter(Boolean);
for (const commit of commits) {
  const candidates = git([
    "grep",
    "-I",
    "-i",
    "-z",
    "-l",
    "-E",
    "-e",
    historySecretGrepPattern,
    commit,
    "--",
    ".",
    ":(exclude)pnpm-lock.yaml",
  ]);
  if (!candidates.length) continue;
  const matches = nulRecords(candidates);
  const objectIds = git(["cat-file", "-z", "--batch-check=%(objectname)"], {
    input: candidates,
    encoding: "utf8",
  })
    .trimEnd()
    .split("\n");
  for (const [index, match] of matches.entries()) {
    const path = match.subarray(commit.length + 1);
    const objectId = objectIds[index];
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(objectId)) {
      throw new Error("Unable to resolve a candidate Git history blob.");
    }
    // The same content can be classified differently in a config file and in source code.
    const key = `${objectId}:${path.toString("latin1")}`;
    let patterns = patternsByBlobAndPath.get(key);
    if (!patterns) {
      const content = git(["cat-file", "blob", objectId], {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      patterns = matchingSecretPatterns(path.toString(), content);
      patternsByBlobAndPath.set(key, patterns);
    }
    if (patterns.length > 0) {
      historyFindings.add(`${commit}:${displayPath(path)} (${patterns.join(", ")})`);
    }
  }
}

if (findings.length > 0 || historyFindings.size > 0) {
  console.error("Potential secret patterns found. Values are intentionally not printed:");
  for (const file of findings) console.error(`- current: ${file}`);
  for (const match of historyFindings) console.error(`- history: ${match}`);
  process.exitCode = 1;
} else {
  console.log(
    `Secret pattern check passed (${files.length} current files and ${commits.length} commits scanned).`,
  );
}
