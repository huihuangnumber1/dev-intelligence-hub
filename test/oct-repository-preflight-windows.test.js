import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const asset = fileURLToPath(new URL("../scripts/test-assets/oct-repository-preflight-windows-v1.mjs", import.meta.url));
const tempBase = os.tmpdir();

async function fixture(t) {
  await mkdir(tempBase, { recursive: true });
  const root = await mkdtemp(path.join(tempBase, "oct-preflight-fixture-"));
  t.after(async () => {
    const relative = path.relative(path.resolve(tempBase), root);
    assert.ok(relative.startsWith("oct-preflight-fixture-") && !relative.includes(path.sep));
    await rm(root, { recursive: true, force: true });
  });
  for (const directory of ["Source", "Projects", "Test/nested/deep"]) await mkdir(path.join(root, directory), { recursive: true });
  await writeFile(path.join(root, "README.md"), "fixture\n");
  for (let i = 0; i < 100; i++) await writeFile(path.join(root, "Source", `${i}.cpp`), "source\n");
  await writeFile(path.join(root, "Test/nested/deep/test.HPP"), "test\n");
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [asset], { cwd: root, encoding: "utf8" });
}

test("preflight counts nested Windows test paths and ignores excluded directories and extensions", async (t) => {
  const root = await fixture(t);
  for (const directory of [".git", "Obsolete", "SwArtifacts"]) {
    await mkdir(path.join(root, "Test", directory));
    await writeFile(path.join(root, "Test", directory, "bad.cpp"), "<<<<<<< ignored\n");
  }
  await writeFile(path.join(root, "Test", "ignored.txt"), "=======\n");
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /# tests 1\r?\n/);
  assert.match(result.stdout, /# pass 1\r?\n/);
  assert.match(result.stdout, /# fail 0\r?\n/);
  assert.match(result.stdout + result.stderr, /"checkedFiles":101,"testFiles":1/);
});

test("preflight fails for missing required entry", async (t) => {
  const root = await fixture(t);
  await rm(path.join(root, "README.md"));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ENOENT/);
  assert.match(result.stdout, /# fail 1/);
});

test("preflight fails for insufficient sources", async (t) => {
  const root = await fixture(t);
  await rm(path.join(root, "Source", "0.cpp"));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /expected OCT source inventory/);
});

test("preflight fails when Test has no eligible sources", async (t) => {
  const root = await fixture(t);
  await rm(path.join(root, "Test/nested/deep/test.HPP"));
  await writeFile(path.join(root, "Source", "extra.c"), "source\n");
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /expected OCT automated test inventory/);
});

test("preflight fails on merge conflict markers in eligible files", async (t) => {
  const root = await fixture(t);
  await writeFile(path.join(root, "Projects", "conflict.pri"), "before\n<<<<<<< branch\ncontent\n=======\ncontent\n>>>>>>> other\n");
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /unresolved merge markers/);
  assert.match(result.stdout, /# fail 1/);
});
