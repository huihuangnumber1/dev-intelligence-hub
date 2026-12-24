// One TAP check covers repository preflight, not business tests.
import assert from "node:assert/strict";
import { access, opendir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";

async function preflight() {
  const workspace = process.cwd();
  for (const entry of ["Source", "Projects", "Test", "README.md"]) await access(join(workspace, entry));
  const extensions = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cmake", ".pro", ".pri"]);
  const conflicts = [];
  let checkedFiles = 0;
  let testFiles = 0;
  async function walk(relative, inTest) {
    const directory = await opendir(join(workspace, relative));
    for await (const entry of directory) {
      if ([".git", "Obsolete", "SwArtifacts"].includes(entry.name)) continue;
      const child = join(relative, entry.name);
      if (entry.isDirectory()) await walk(child, inTest);
      else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
        checkedFiles += 1;
        if (inTest) testFiles += 1;
        if (checkedFiles > 50000) throw new Error("repository scan exceeded 50000 source files");
        const text = await readFile(join(workspace, child), "utf8");
        if (/^(?:<<<<<<< .+|=======|>>>>>>> .+)$/m.test(text)) conflicts.push(child);
      }
    }
  }
  for (const root of ["Source", "Projects", "Test"]) await walk(root, root === "Test");
  assert.ok(checkedFiles > 100, "expected OCT source inventory");
  assert.ok(testFiles > 0, "expected OCT automated test inventory");
  assert.deepEqual(conflicts, [], "unresolved merge markers: " + conflicts.slice(0, 20).join(", "));
  return { asset: "oct-repository-preflight", checkedFiles, testFiles, result: "passed" };
}

console.log("TAP version 13");
let passed = false;
try {
  const result = await preflight();
  passed = true;
  console.log("ok 1 - OCT repository preflight");
  console.log("# " + JSON.stringify(result));
} catch (error) {
  console.log("not ok 1 - OCT repository preflight");
  const diagnostic = String(error?.stack ?? error).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "?");
  for (const line of diagnostic.split(/\r\n|\r|\n/)) console.log("# " + line);
  process.exitCode = 1;
}
console.log(`1..1\n# tests 1\n# pass ${passed ? 1 : 0}\n# fail ${passed ? 0 : 1}\n# cancelled 0\n# skipped 0\n# todo 0`);
