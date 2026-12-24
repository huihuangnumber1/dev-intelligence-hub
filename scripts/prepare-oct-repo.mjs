import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { inspectPool } from "../src/adapters/oct-session-skills.js";
import { octHost } from "../src/adapters/oct-host.js";
import { octRepositoryPlan } from "../src/adapters/oct-repository.js";

// Run in the managed package directory. This command has no HTTP write
// endpoint and cannot be invoked through read_skill.
const numbers = process.argv.slice(2);
const buildHead = numbers[0] === "--build" ? (numbers.splice(0, 2)[1] ?? "") : null;
if (buildHead !== null && (!/^[0-9a-f]{40}$/.test(buildHead) || numbers.length !== 1)) {
  throw new Error("Build requires one exact candidate SHA and Issue number");
}
if (!numbers.length || numbers.some(n => !/^[1-9][0-9]{0,8}$/.test(n))) throw new Error("Expected Issue numbers");
const response = await fetch("http://127.0.0.1:4173/api/configuration", { redirect: "error", signal: AbortSignal.timeout(8000) });
if (!response.ok) throw new Error("Dashboard configuration unavailable");
const config = (await response.json()).runtimeEffective.configuration;
if (!octHost) throw new Error("Missing or invalid private desktop configuration");
const inventory = await inspectPool(octHost.workspaceRoot);
const script = fileURLToPath(new URL("./Prepare-OctRepo.ps1", import.meta.url));
const ledger = async () => JSON.parse(await readFile("data/work-ledger-state.json", "utf8")).items;
for (const number of new Set(numbers)) {
  const plan = octRepositoryPlan(config, await ledger(), Number(number), inventory);
  if (buildHead !== null && (buildHead !== plan.head || plan.base === plan.head)) throw new Error("Unconfirmed candidate");
  console.log("#%s repo%s %s %s", number, plan.slot, plan.action, plan.head);
  execFileSync(process.env.SystemRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Slot", String(plan.slot), "-Task", plan.itemId, "-Issue", number, "-Source", plan.source, "-Head", plan.head,
      "-Base", plan.base, "-Branch", plan.branch, "-Action", plan.action, ...(buildHead ? ["-Build"] : [])],
    { windowsHide: true, stdio: "inherit" });
}
