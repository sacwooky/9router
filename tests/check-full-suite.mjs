// Judges a full vitest run (json report) against known-failing.txt, the tests that also fail on plain upstream.
// Fails on a new failure, on a listed test that no longer fails, and on a test file vitest did not collect.
//   node check-full-suite.mjs <report.json>        --write rewrites the list from the report
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const listFile = join(here, "known-failing.txt");
const report = JSON.parse(readFileSync(process.argv[2], "utf8"));

const failing = new Set();
const collected = new Set();
for (const suite of report.testResults) {
  const file = relative(here, suite.name);
  collected.add(file);
  const failed = suite.assertionResults.filter((t) => t.status === "failed");
  for (const t of failed) failing.add(`${file} > ${t.fullName.replace(/\s+/g, " ").trim()}`);
  if (suite.status === "failed" && failed.length === 0) failing.add(`${file} > (the file does not load)`);
}
if (process.argv.includes("--write")) writeFileSync(listFile, [...failing].sort().join("\n") + "\n");

const known = new Set(readFileSync(listFile, "utf8").split("\n").filter(Boolean));
const tracked = execFileSync("git", ["ls-files", "*.test.js"], { cwd: here, encoding: "utf8" }).split("\n").filter(Boolean);
const problems = [
  ...[...failing].filter((t) => !known.has(t)).map((t) => `fails: ${t}`),
  ...[...known].filter((t) => !failing.has(t)).map((t) => `no longer fails, take it off known-failing.txt: ${t}`),
  ...tracked.filter((f) => !collected.has(f)).map((f) => `test file not collected: ${f}`),
];
console.log(`${tracked.length} test files tracked, ${collected.size} collected, ${failing.size} tests fail, ${known.size} known`);
for (const p of problems) console.error(p);
process.exit(problems.length ? 1 : 0);
