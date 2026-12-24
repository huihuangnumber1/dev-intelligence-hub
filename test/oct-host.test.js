import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadOctHost } from "../src/adapters/oct-host.js";
import { installation } from "../test-support/oct-host.js";

test("the desktop binding comes only from a complete private user configuration", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "dashboard-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, "MyDashboard"));
  const file = path.join(directory, "MyDashboard", "oct-host.json");
  assert.equal(loadOctHost(directory), null);
  const valid = { ...installation, schemaVersion: 1, webRepository: "example/portal",
    git: "X:/tools/git.exe", fastBuildRoot: "X:/tools/build", qtRoot: "X:/tools/qt",
    compiler: "X:/tools/compiler.exe", buildManifest: "X:/tools/manifest.json", sdkRoot: "X:/tools/sdk",
    injector: "X:/tools/inject.exe", pluginRoot: "X:/plugins", dllRoot: "X:/libs", mysql: "X:/tools/mysql.exe",
    automationRoot: "X:/desktop/tests", extraRuntimePaths: ["X:/desktop/bin"] };
  await writeFile(file, "\ufeff" + JSON.stringify(valid));
  assert.deepEqual(loadOctHost(directory), valid);
  for (const patch of [{ schemaVersion: 2 }, { repository: "owner/name/extra" }, { issueRepository: "" },
    { webRepository: null }, { workspaceRoot: "../relative" }, { repoPoolRoot: "X:/tmp/../pool" },
    { git: undefined }, { extraRuntimePaths: ["X:/bin;X:/other"] }]) {
    await writeFile(file, JSON.stringify({ ...valid, ...patch }));
    assert.equal(loadOctHost(directory), null);
  }
});
