import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const executable = fileURLToPath(new URL("../bin/tabor.ts", import.meta.url));
const home = fileURLToPath(new URL("./fixtures/unused-tabor-home/", import.meta.url));
const call = (arg: string) => spawnSync(process.execPath, ["--no-warnings", executable, arg], {
  encoding: "utf8",
  env: { ...process.env, TABOR_HOME: home },
});

test("all three help spellings list the admin commands without a database", () => {
  for (const arg of ["--help", "-h", "help"]) {
    const result = call(arg);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    for (const command of ["doctor", "keys init", "keys mint", "keys list", "keys revoke", "attach", "storage connect", "storage move"]) {
      assert.ok(result.stdout.includes(command), `${arg} omits ${command}`);
    }
  }
});

test("an unknown option prints one diagnostic and usage", () => {
  const result = call("--bogus");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^tabor: Unknown option '--bogus'[^\r\n]*\r?\nUsage:/);
  assert.doesNotMatch(result.stderr, /\bTypeError\b|\bat checkOptionUsage\b/);
});
