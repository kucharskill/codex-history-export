import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { checkArchive } from "./package-files.mjs";
import { name, plan, publishOnce, repository, sources, versioned } from "./queue.mjs";

const mode = process.argv[2];
const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, GITHUB_EVENT_NAME, GH_TOKEN } =
  process.env;
if (
  !["prepare", "publish"].includes(mode) ||
  GITHUB_ACTIONS !== "true" ||
  GITHUB_REPOSITORY !== repository ||
  GITHUB_REF !== "refs/heads/main" ||
  !["push", "workflow_dispatch"].includes(GITHUB_EVENT_NAME) ||
  !GH_TOKEN ||
  !/^[a-f0-9]{40}$/.test(GITHUB_SHA)
) {
  throw Error("Run this release workflow in GitHub Actions on main.");
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const releases = "https://api.github.com/repos/" + repository + "/releases";
const headers = { Authorization: "Bearer " + GH_TOKEN, "Content-Type": "application/json" };
const registry = "https://registry.npmjs.org/";
const output = resolve(".tmp/release");

async function json(url, options = {}) {
  const response = await fetch(url, options);
  if (response.status === 404 && url.startsWith(registry)) return null;
  if (!response.ok) throw Error(url + " returned " + response.status);
  return response.json();
}

async function releaseTags() {
  const tags = new Set();
  for (let page = 1; ; page++) {
    const items = await json(releases + "?per_page=100&page=" + page, { headers });
    for (const item of items) if (!item.draft && !item.prerelease) tags.add(item.tag_name);
    if (items.length < 100) return tags;
  }
}

function checkout(item) {
  const cwd = resolve(".tmp/source-" + item.source);
  git("worktree", "add", "--detach", cwd, item.target || item.source);
  const pkgFile = join(cwd, "package.json");
  const lockFile = join(cwd, "package-lock.json");
  const { pkg, lock } = versioned(read(pkgFile), read(lockFile), item.version);
  if (!item.target) {
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
    writeFileSync(lockFile, JSON.stringify(lock, null, 2) + "\n");
  } else {
    assert.equal(read(lockFile).version, item.version);
  }
  return cwd;
}

function prepare(cwd, archive) {
  // A read-only job executes the package and its upstream runtime.
  const env = { ...process.env };
  delete env.GH_TOKEN;
  const npm = (...args) => execFileSync("npm", args, { cwd, env, stdio: "inherit" });
  npm("ci", "--ignore-scripts");
  npm("run", "check");
  npm("run", "check:package");
  copyFileSync(
    join(cwd, ".tmp", name + "-" + read(join(cwd, "package.json")).version + ".tgz"),
    archive,
  );
}

function assign(cwd, { marker, tag, source }) {
  git("-C", cwd, "add", "package.json", "package-lock.json");
  git(
    "-C",
    cwd,
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    "Release " + tag + " from " + source,
  );
  const target = git("-C", cwd, "rev-parse", "HEAD");
  for (const ref of [marker, tag]) git("tag", ref, target);
  git("push", "--atomic", "origin", "refs/tags/" + marker, "refs/tags/" + tag);
}

assert.equal(git("rev-parse", "HEAD"), GITHUB_SHA);
const commits = sources(git, GITHUB_SHA);
const tags = new Map(
  git("for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/tags")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")),
);
const queue = plan({
  commits,
  tags,
  released: await releaseTags(),
  event: GITHUB_EVENT_NAME,
  message: (source) => git("show", "-s", "--format=%B", source),
  assignment: (target) => ({
    parent: git("show", "-s", "--format=%P", target),
    version: JSON.parse(git("show", target + ":package.json")).version,
  }),
});

if (mode === "publish") {
  assert.ok(
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    "GitHub OIDC is required",
  );
  const [major, minor, patch] = execFileSync("npm", ["--version"], { encoding: "utf8" })
    .trim()
    .split(".")
    .map(Number);
  assert.ok(
    major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))),
    "npm >=11.5.1 required",
  );
}
mkdirSync(output, { recursive: true });
for (const item of queue) {
  const { source, tag, version } = item;
  const cwd = checkout(item);
  const archive = join(output, name + "-" + version + ".tgz");
  if (mode === "prepare") prepare(cwd, archive);
  const integrity = checkArchive(cwd, archive);
  console.log(source, tag, integrity);
  if (mode !== "publish") continue;

  if (!item.target) assign(cwd, item);
  await publishOnce({
    version,
    integrity,
    wait,
    lookup: (key) => json(registry + name + "/" + key, { headers: { "cache-control": "no-cache" } }),
    publish: () =>
      execFileSync(
        "npm",
        [
          "publish",
          archive,
          "--registry",
          registry,
          "--ignore-scripts",
          "--access",
          "public",
          "--tag",
          "latest",
          "--provenance",
        ],
        { stdio: "inherit" },
      ),
  });
  const title = git("show", "-s", "--format=%s", source);
  await json(releases, {
    method: "POST",
    headers,
    body: JSON.stringify({ tag_name: tag, name: tag, body: title + "\n\nSource commit " + source }),
  });
}
if (mode === "prepare")
  appendFileSync(process.env.GITHUB_OUTPUT, "pending=" + Boolean(queue.length) + "\n");
