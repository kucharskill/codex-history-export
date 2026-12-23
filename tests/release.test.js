import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { baseline, name, plan, publishOnce, repository, reserved, sources, versioned } from "../scripts/queue.mjs";

const source = "a".repeat(40);
const docs = "b".repeat(40);
const feature = "c".repeat(40);
const target = "d".repeat(40);
const marker = "release-source-" + source;
const fixture = {
  commits: [source, docs, feature],
  tags: new Map(),
  released: new Set(),
  event: "workflow_dispatch",
  message: (id) =>
    id === docs ? "Update README" : id === feature ? "Feature\n\nRelease-Bump: minor" : "Ship",
};
const assigned = {
  ...fixture,
  tags: new Map([
    [marker, target],
    ["v0.2.1", target],
  ]),
  assignment: (id) => {
    assert.equal(id, target);
    return { parent: source, version: "0.2.1" };
  },
};

test("the first push skips the private prototype and waits for dispatch", () => {
  const commits = sources((...args) => {
    assert.deepEqual(args, ["rev-list", "--reverse", "--topo-order", baseline + ".." + source]);
    return source;
  }, source);
  assert.deepEqual(commits, [source]);
  assert.deepEqual(plan({ ...fixture, commits, event: "push" }), []);
  assert.deepEqual(plan({ ...fixture, commits }), [{ source, marker, tag: "v0.2.1", version: "0.2.1" }]);
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  assert.match(workflow, /github.event_name == 'workflow_dispatch' \|\| github.event.created == false/);
  assert.match(workflow, /needs.prepare.outputs.pending == 'true'/);
});

test("only dispatch starts releases and every subsequent commit gets its own version", () => {
  assert.deepEqual(plan({ ...fixture, event: "push" }), []);
  assert.deepEqual(
    plan(fixture).map(({ source, tag }) => [source, tag]),
    [
      [source, "v0.2.1"],
      [docs, "v0.2.2"],
      [feature, "v0.3.0"],
    ],
  );
  assert.deepEqual(
    plan({ ...assigned, released: new Set(["v0.2.1"]), event: "push" }).map((r) => r.source),
    [docs, feature],
  );
  assert.throws(
    () => plan({ ...fixture, message: () => "Release-Bump: invalid" }),
    /Invalid Release-Bump/,
  );
  assert.throws(
    () => plan({ ...fixture, message: () => "Release-Bump: minor\nRelease-Bump: major" }),
    /Multiple/,
  );
});

test("incomplete releases retain their source and version, invalid assignments stop the queue", () => {
  assert.deepEqual(plan(assigned)[0], { source, marker, tag: "v0.2.1", version: "0.2.1", target });
  assert.throws(
    () => plan({ ...assigned, assignment: () => ({ parent: docs, version: "0.2.1" }) }),
    /wrong commit/,
  );
  assert.throws(() => plan({ ...assigned, tags: new Map([[marker, target]]) }), /Inconsistent/);
  assert.throws(() => plan({ ...fixture, tags: new Map([["v0.2.1", target]]) }), /already assigned/);
  assert.throws(
    () => plan({ ...assigned, assignment: () => ({ parent: source, version: reserved }) }),
    /Reserved/,
  );
});

test("only releasable manifests can be versioned and the lockfile stays in sync", () => {
  const pkg = JSON.parse(readFileSync("package.json"));
  const lock = JSON.parse(readFileSync("package-lock.json"));
  assert.equal(name, "codex-history-export");
  assert.equal(repository, "kucharskill/codex-history-export");
  assert.equal(pkg.repository.url, "git+https://github.com/" + repository + ".git");
  assert.throws(() => versioned({ ...pkg, private: true }, lock, "0.2.1"), /public package/);
  const example = { ...pkg };
  assert.throws(() => versioned(example, lock, reserved), /Reserved/);
  versioned(example, lock, "1.0.0");
  assert.equal(example.version, "1.0.0");
  assert.equal(lock.version, example.version);
  assert.equal(lock.packages[""].version, example.version);
});

test("registry retries check integrity and latest without republishing or approving the reservation", async () => {
  const current = { version: "0.2.1", dist: { integrity: "sha512-test" } };
  let writes = 0;
  let latest = false;
  const config = {
    version: current.version,
    integrity: current.dist.integrity,
    lookup: async (key) =>
      (key === "latest" ? latest : writes) ? current : { version: "0.0.0-staged" },
    publish: async () => {
      writes++;
    },
    wait: async () => {
      latest = true;
    },
  };
  await publishOnce(config);
  await publishOnce(config);
  assert.equal(writes, 1);
  await assert.rejects(publishOnce({ ...config, version: reserved }), /Reserved/);
  await assert.rejects(publishOnce({ ...config, integrity: "different" }), /mismatch/);
  assert.equal(writes, 1);
});

test("release entry point refuses local execution", () => {
  const result = spawnSync(process.execPath, ["scripts/release.mjs", "publish"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "false" },
    windowsHide: true,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GitHub Actions on main/);
});
