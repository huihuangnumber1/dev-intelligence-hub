import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { codeTargetRepository } from "../domain/issue-code-target.js";
import { selectOctRepoSlot } from "../domain/oct-repo-slot.js";
import { OCT_JOB_SKILLS } from "../lib/code-execution-context.js";
import { octHost } from "./oct-host.js";

const execute = promisify(execFile);
const poolScriptDigest = "a7b7dc9f178e8a5b03f6207564b4b30542c8e214d0bf0403cae86bc1f4dff119";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const bundled = fileURLToPath(new URL("../skills/controlled-testing/SKILL.md", import.meta.url));
const fail = code => { throw Object.assign(new Error(code), { code }); };

async function localFile(file, signal, limit = 128 * 1024) {
  const target = await realpath(file);
  if (path.relative(path.resolve(file), target) || (await stat(target)).size > limit) fail("CODE_JOB_SKILL_UNAVAILABLE");
  return readFile(target, { signal });
}

// Project guidance only. Never pass local login procedures, site history,
// credentials, registry contents, process command lines or raw Git URLs to a model.
function guidance(name, text) {
  if (name === "vangogh-c5-ui-test") {
    text = text.split(/(?=^## )/mu).filter(part =>
      /^## (用例来源与准备|三阶段测试与修复循环|默认后台交互|数据与工作区复用|汇报)/u.test(part)).join("");
  } else if (name === "aiuse-workspace-layout") text = text.split("## 既有例外")[0];
  return text.split(/\r?\n/u).filter(line =>
    !/credentials[\\/]|password\s*[=:]|token\s*[=:]|https?:\/\/|(?:\d{1,3}\.){3}\d{1,3}|[\\/]Users[\\/]/iu.test(line)
  ).join("\n").trim();
}

// A locked checkout belongs to its current owner. It must not hide the
// other seven or be mistaken for an empty directory.
export async function inspectSlots(inspect, registry, signal) {
  const rows = [];
  for (let start = 1; start <= 8; start += 4) {
    rows.push(...await Promise.all([0, 1, 2, 3].map(async offset => {
      const slot = start + offset;
      signal?.throwIfAborted();
      try { return await inspect(slot); }
      catch (error) {
        signal?.throwIfAborted();
        if (!error.stderr?.includes("Lock busy or unavailable: slot" + slot + ".")) throw error;
        const current = await registry(slot);
        return { slot, registry: { ...current, state: "occupied" }, filesystem: "unverified", matching_processes: null };
      }
    })));
  }
  return rows;
}

export async function inspectPool(root, signal, onlySlot) {
  if (onlySlot !== undefined && (!Number.isInteger(onlySlot) || onlySlot < 1 || onlySlot > 8)) fail("CODE_JOB_POOL_UNVERIFIED");
  const file = path.join(root, "Config", "RepoPool", "RepoPool.ps1");
  // No command, path or script arguments come from the model.
  if (digest(await localFile(file, signal)) !== poolScriptDigest) fail("CODE_JOB_POOL_UNVERIFIED");
  async function inspect(slot) {
    const { stdout } = await execute(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, "-Action", "inspect", "-Slot", String(slot)],
      { signal, windowsHide: true, timeout: 90_000, maxBuffer: 4 * 1024 * 1024, cwd: path.dirname(file),
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } });
    return JSON.parse(stdout);
  }
  if (onlySlot) return inspect(onlySlot);
  return inspectSlots(inspect, async slot => {
    const name = path.join(path.dirname(file), "slot" + slot + ".json");
    try { return JSON.parse((await localFile(name, signal)).toString().trimStart()); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }, signal);
}

export function projectSlots(rows, repository, oid, workItemId, onlySlot) {
  if (!Array.isArray(rows) || rows.length !== (onlySlot ? 1 : 8) || rows.some((row, i) => row?.slot !== (onlySlot ?? i + 1))) {
    fail("CODE_JOB_POOL_UNVERIFIED");
  }
  return rows.map(({ slot, registry, filesystem, snapshot, matching_processes: processes }) => {
    const origin = snapshot?.origin?.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/iu)?.[1];
    const sameRepository = origin?.toLowerCase() === repository.toLowerCase();
    return { slot, registered: registry === null ? "unregistered" : registry?.state === "released" ? "released" : "occupied",
      sameTask: Boolean(workItemId && ["occupied", "released"].includes(registry?.state) &&
        registry.role === "main" && registry.parent_task === workItemId),
      directory: ["empty_directory", "missing", "repository"].includes(filesystem) ? filesystem : "unverified",
      sameRepository, matchingHead: Boolean(sameRepository && oid && snapshot.head === oid),
      changed: snapshot ? !Array.isArray(snapshot.status) || snapshot.status.length !== 0 : null,
      processesObserved: Array.isArray(processes) ? processes.length > 0 : null };
  });
}

async function fastBuild(installation, skills, signal) {
  const reference = installation.repository.split("/")[1].toLowerCase() + ".md";
  const ref = (await localFile(path.join(skills, "fastbuild", "references", reference), signal)).toString();
  const binaries = {};
  const bin = installation.buildRuntime;
  if (process.env.FASTBUILD_BIN && path.relative(bin, process.env.FASTBUILD_BIN)) return { override: "unverified" };
  const local = ref.split("**Source-machine context:**")[0];
  for (const [name, pattern] of [["msfastbuild", /Managed EXE SHA is .([0-9A-F]{64})/u],
    ["FBuild", /native FBuild SHA is .([0-9A-F]{64})/u]]) {
    const expected = local.match(pattern)?.[1]?.toLowerCase();
    const hash = digest(await localFile(path.join(bin, name + ".exe"), signal, 64 * 1024 * 1024));
    binaries[name] = expected === hash ? "verified" : "mismatch";
  }
  return { binaries, preflight: guidance("fastbuild", ref.match(/## Preflight[\s\S]*?(?=## Constraint example)/u)?.[0] ?? "") };
}

// An archived preparation record tells a session what the host attempted.
// It never supplies a UI verdict or substitutes for a live executable check.
async function readPreparation(root, row, task, oid, signal) {
  if (!/^work-item-[a-f0-9]{64}$/.test(task) || row?.registry?.state !== "released" ||
      row.registry.parent_task !== task || row.snapshot?.head !== oid) return null;
  const file = row.registry.saved_evidence;
  const dir = path.join(root, "Evidence", "MyDashboard", task);
  if (typeof file !== "string" || path.relative(dir, path.dirname(file)) ||
      !/^repo-[1-8]-[a-f0-9]{32}\.json$/u.test(path.basename(file))) return null;
  try {
    const result = JSON.parse((await localFile(file, signal)).toString("utf8").trimStart());
    if (result.task !== task || result.slot !== row.slot || result.head !== oid || result.status !== "clean" ||
        !Number.isSafeInteger(result.lfsFiles) || !Array.isArray(result.missing)) return null;
    const build = result.buildExitCode == null ? "not_run" : result.buildExitCode !== 0 ? "failed"
      : /^[a-f0-9]{64}$/.test(result.buildSha256) ? "artifact_recorded" : "unverified";
    return { lfsFiles: result.lfsFiles, missingLfs: result.missing.length, build,
      ...(result.buildError === "OCT_SLOT_LAYOUT_UNSUPPORTED" ? { buildError: result.buildError } : {}) };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function poolSlot(root, directory, nested = false) {
  if (typeof directory !== "string" || !path.win32.isAbsolute(directory)) return null;
  const relative = path.win32.relative(root, directory);
  const match = (nested ? /^repo([1-8])\\/iu : /^repo([1-8])$/iu).exec(relative);
  return match ? Number(match[1]) : null;
}

async function desktopPrerequisites(root, skills, installation, signal) {
  const script = path.join(skills, "vangogh-c5-ui-test", "scripts", "session_preflight.py");
  const preflightInstalled = await localFile(script, signal).then(() => true, () => false);
  const info = { preflightInstalled, defaultDatabaseRecorded: false, captureRootPresent: false,
    currentBuildVerified: false, sampleVerified: false };
  try {
    const file = path.join(root, "Config", "oct-runtime-reuse.json");
    const record = JSON.parse((await localFile(file, signal)).toString("utf8").trimStart());
    if (record.project !== installation.repository) return info;
    const data = record.lastVerifiedDataBinding;
    const slot = poolSlot(installation.repoPoolRoot, record.preferredSource, true);
    if (slot) info.runtimeSourceSlot = slot;
    info.defaultDatabaseRecorded = Boolean(data?.database);
    // The record is historical. Never follow arbitrary paths from it or enumerate examinations.
    const capture = installation.captureRoot;
    if (typeof data?.captureDirectory === "string" && path.win32.isAbsolute(data.captureDirectory) &&
        !path.win32.relative(capture, data.captureDirectory)) {
      info.captureRootPresent = !path.relative(capture, await realpath(capture)) && (await stat(capture)).isDirectory();
    }
  } catch {
    signal?.throwIfAborted();
  }
  return info;
}

export function createOctSessionSkills({ workspaceByRepository, workspaces, inspect = inspectPool, installation = octHost,
  skills = path.join(homedir(), ".codex", "skills"), root = installation?.workspaceRoot }) {
  const slotOf = workspace => poolSlot(installation.repoPoolRoot, workspace.sourceRoot);
  async function pool(repository, oid, task, workspace, signal) {
    const rows = await inspect(root, signal);
    const slots = projectSlots(rows, repository, oid, task);
    const plan = selectOctRepoSlot(slots, slotOf(workspace), task);
    const preparation = plan.action === "reuse" ? await readPreparation(root, rows[plan.slot - 1], task, oid, signal) : null;
    return { checkedAt: new Date().toISOString(), observationOnly: true, slots, plan, preparation };
  }
  return Object.freeze({
    async desktopPlan({ repository, headOid }, task, signal) {
      const workspace = workspaces.find(row => row.id === workspaceByRepository?.[repository]);
      if (!installation || !workspace || repository !== installation.repository) return null;
      const { checkedAt, observationOnly, plan, preparation } = await pool(repository, headOid, task, workspace, signal);
      return { checkedAt, observationOnly, plan, preparation, parentTask: task };
    },
    open(grant) {
      const repository = codeTargetRepository(grant);
      const workspace = workspaces.find(row => row.id === grant.workspaceId);
      if (!installation || !workspace || repository !== installation.repository || workspaceByRepository?.[repository] !== grant.workspaceId ||
          !["developer", "tester"].includes(grant.requestedBy.roleId) || !grant.allowedActions.includes("read_text")) return null;
      const sourceOid = grant.issueCodeTarget?.delivery?.sourceOid ?? grant.inputBinding?.headRefOid;
      const task = grant.requestedBy.workItemId;
      const calls = new Map();
      async function read(name, signal) {
        try {
          if (name === "repo-pool") return { name, ...await pool(repository, sourceOid, task, workspace, signal) };
          const bytes = await localFile(name === "controlled-testing" ? bundled : path.join(skills, name, "SKILL.md"), signal);
          const instructions = guidance(name, bytes.toString("utf8"));
          if (!instructions) fail("CODE_JOB_SKILL_UNAVAILABLE");
          return { name, sha256: digest(bytes), instructions,
            ...(name === "fastbuild" ? { runtime: await fastBuild(installation, skills, signal) } : {}),
            ...(name === "vangogh-c5-ui-test" ? { prerequisites: await desktopPrerequisites(root, skills, installation, signal) } : {}) };
        } catch (error) {
          signal?.throwIfAborted();
          return { name, unavailable: error.code === "CODE_JOB_POOL_UNVERIFIED" ? error.code : "CODE_JOB_SKILL_UNAVAILABLE" };
        }
      }
      return Object.freeze({
        info: { skills: OCT_JOB_SKILLS, sourceOid, workspaceSlot: slotOf(workspace),
          fixedProfiles: grant.requiredProfiles.map(({ id }) => id) },
        read({ name }, { signal } = {}) {
          signal?.throwIfAborted();
          if (!OCT_JOB_SKILLS.includes(name)) fail("CODE_EXECUTION_TOOL_NOT_ALLOWED");
          if (!calls.has(name)) calls.set(name, read(name, signal));
          return calls.get(name);
        },
      });
    },
  });
}
