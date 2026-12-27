import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function packageFiles() {
  return [
    "package.json",
    "LICENSE",
    "README.md",
    "cli.js",
    "modules/backup.js",
    "modules/discovery.js",
    "modules/history.js",
    "modules/links.js",
    "modules/markdown.js",
    "modules/server.js",
    "modules/store.js",
    "modules/template.js",
  ].sort();
}

export function checkArchive(cwd, archive) {
  const expected = packageFiles();
  // Some Windows tar builds cannot open Unicode paths passed as arguments.
  const input = readFileSync(archive);
  const actual = execFileSync("tar", ["-tzf", "-"], { input, encoding: "utf8" }).trim().split(/\r?\n/);
  assert.deepEqual(
    actual.sort(),
    expected.map((file) => "package/" + file),
  );
  for (const file of expected) {
    const content = execFileSync("tar", ["-xOzf", "-", "package/" + file], { input });
    assert.deepEqual(content, readFileSync(join(cwd, file)), "Unexpected contents of " + file);
  }
  return "sha512-" + createHash("sha512").update(input).digest("base64");
}
