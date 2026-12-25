// The judge of the full run, on a small made-up repo: it must go red for each thing it exists to notice.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "full-suite-"));
  copyFileSync(new URL("../check-full-suite.mjs", import.meta.url), join(dir, "check-full-suite.mjs"));
  writeFileSync(join(dir, "a.test.js"), "");
  writeFileSync(join(dir, "b.test.js"), "");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name, tests, status = "passed") => ({
  name: join(dir, name), status, assertionResults: Object.entries(tests).map(([fullName, s]) => ({ fullName, status: s })),
});
const judge = (known, ...testResults) => {
  writeFileSync(join(dir, "known-failing.txt"), known);
  writeFileSync(join(dir, "report.json"), JSON.stringify({ testResults }));
  const r = spawnSync("node", ["check-full-suite.mjs", "report.json"], { cwd: dir, encoding: "utf8" });
  return [r.status, r.stderr.trim()];
};
const a = (status) => file("a.test.js", { "old one": status, fine: "passed" }, status);
const b = () => file("b.test.js", { fine: "passed" });

it("passes when exactly the listed tests fail", () => {
  expect(judge("a.test.js > old one\n", a("failed"), b())).toEqual([0, ""]);
});
it("reports a failure that is not listed", () => {
  expect(judge("", a("failed"), b())).toEqual([1, "fails: a.test.js > old one"]);
});
it("reports a listed test that passes again", () => {
  expect(judge("a.test.js > old one\n", a("passed"), b())).toEqual([1, "no longer fails, take it off known-failing.txt: a.test.js > old one"]);
});
it("reports a file that does not load", () => {
  expect(judge("", a("passed"), file("b.test.js", {}, "failed"))).toEqual([1, "fails: b.test.js > (the file does not load)"]);
});
it("reports a test file that was not collected", () => {
  expect(judge("", a("passed"))).toEqual([1, "test file not collected: b.test.js"]);
});
it("fails without a report", () => {
  rmSync(join(dir, "report.json"), { force: true });
  writeFileSync(join(dir, "known-failing.txt"), "");
  expect(spawnSync("node", ["check-full-suite.mjs", "report.json"], { cwd: dir }).status).not.toBe(0);
});
