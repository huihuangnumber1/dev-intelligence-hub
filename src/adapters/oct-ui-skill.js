import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";

const execute = promisify(execFile);
const groups = {
  dashboard: /Patient|Mesh|患者|网格/i,
  capture: /CaptureService|CapturePage|ClientCentralWidget|WebSocket|采集/i,
  patient: /Patient|患者/i,
  dicom: /dicom/i,
  vtk: /vtk|3d/i,
  "epic-checklist": /rnfl|onh|photocoagulation|光凝/i,
};

async function invokeSkill(root, signal, session, attempt, slot) {
  const folder = path.join(root, "Artifacts", "vangogh-quick-tests");
  const file = path.join(folder, session ? "dashboard_capture.py" : "ui_library.py");
  if (path.relative(file, await realpath(file))) throw new Error("Redirected skill");
  if (session && createHash("sha256").update(await readFile(file)).digest("hex") !== session.runnerSha256) {
    throw new Error("Changed capture adapter");
  }
  const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  if (slot) {
    signal?.throwIfAborted();
    // The lease owner must finish restoration even if a refresh is cancelled.
    const script = fileURLToPath(new URL("../../scripts/Invoke-OctCaptureSession.ps1", import.meta.url));
    const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", script, "-Key", session.key, "-Digest", session.digest, "-Attempt", attempt, "-Slot", String(slot)],
    { cwd: folder, windowsHide: true, maxBuffer: 128 * 1024 });
    return JSON.parse(stdout);
  }
  const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", String.raw`
      $ErrorActionPreference = 'Stop'
      $py = (Get-ItemProperty 'HKCU:\Software\Python\PythonCore\3.13\InstallPath' -ErrorAction SilentlyContinue).ExecutablePath
      if (!$py) { $py = (Get-ItemProperty 'HKLM:\Software\Python\PythonCore\3.13\InstallPath').ExecutablePath }
      if (![IO.Path]::IsPathRooted($py)) { throw 'Python unavailable' }
      if ($env:OCT_SESSION_KEY) {
        & $py -I -B -X utf8 .\dashboard_capture.py $env:OCT_SESSION_KEY $env:OCT_SESSION_DIGEST $env:OCT_SESSION_ATTEMPT
      } else {
        & $py -I -B -X utf8 .\ui_library.py inventory
      }
      exit $LASTEXITCODE`], { cwd: folder, windowsHide: true, timeout: session ? 60_000 : 12_000,
    env: { ...process.env, OCT_SESSION_KEY: session?.key ?? "", OCT_SESSION_DIGEST: session?.digest ?? "",
      OCT_SESSION_ATTEMPT: attempt ?? "" }, maxBuffer: 512 * 1024, signal: signal ?? undefined });
  return JSON.parse(stdout.trimStart());
}

export async function runCaptureSession(root, session, attempt, target, signal, slot) {
  const result = await invokeSkill(root, signal, session, attempt, slot);
  return captureReport(result, session, attempt, target);
}

export function captureReport(result, session, attempt, target) {
  const { routes, checks, failures, nativeCases, harnessTests = 0, pending } = result;
  const { builds = 0, nativeRun = 0, nativePassed = 0 } = result;
  if (result.headOid !== target.headOid || result.attempt !== attempt || result.digest !== session.digest ||
      ![undefined, "busy", "needs_database", "needs_sample", "needs_driver", "build_failed", "native_failed", "ui_interrupted"].includes(pending) ||
      !["offline", "live"].includes(result.scope) || ![routes, checks, failures, nativeCases, harnessTests, builds, nativeRun, nativePassed]
        .every(n => Number.isSafeInteger(n) && n >= 0 && n <= 500) ||
      !routes || !checks || failures > checks || builds > 2 || nativePassed > nativeRun || nativeRun > nativeCases ||
      (nativeRun && !builds) || (builds && !session.live)) throw new Error("Invalid capture report");
  const counts = { routes, checks, failures, nativeCases, harnessTests, pending, builds, nativeRun, nativePassed };
  if (result.scope === "offline") return counts;
  const { runs } = result;
  const names = ["qt-review", "qt-analysis", "web-patient", "web-analysis"];
  if (!session.live || pending || failures || builds !== 2 || !nativeCases || nativePassed !== nativeCases ||
      routes !== names.length || !Array.isArray(runs) || runs.length !== routes ||
      !runs.every((row, i) => row?.name === names[i] && row.head === target.headOid &&
        row.exe === (i < 2 ? "VanGogh.exe" : "CaptureService.exe") && row.sha === runs[i < 2 ? 0 : 2]?.sha &&
        [row.sha, row.trace].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) &&
        [row.pid, row.hwnd, row.checks].every(n => Number.isSafeInteger(n) && n > 0) &&
        typeof row.created === "string" && Number.isFinite(Date.parse(row.created))) ||
      new Set(runs.map(row => row.trace)).size !== routes || runs[0].sha === runs[2].sha) {
    throw new Error("Incomplete live capture evidence");
  }
  const [desktop] = runs;
  return { ...counts, receipt: {
    attempt, headOid: target.headOid, status: "passed", buildSha256: desktop.sha, webBuildSha256: runs[2].sha,
    sessionDigest: session.digest, evidenceSha256: canonicalJsonDigest(result),
    runtime: { kind: "qt-desktop", exe: desktop.exe, exe_sha256: desktop.sha, head: desktop.head,
      attached_pid: desktop.pid, hwnd: desktop.hwnd, created_utc: desktop.created,
      source_build_binding_verified: true, running_build_binding_verified: true },
    cases: names.map(name => ({ name, status: "passed" })),
  } };
}

// Candidate runs, sample bindings, screenshots and recorded input never enter the planning prompt.
export async function readOctUiSkill(root, signal) {
  if (!root || process.platform !== "win32") return [];
  try {
    const result = await invokeSkill(root, signal);
    return result.registration === "candidate_only" && Array.isArray(result.items) ? result.items : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export function skillCoverage(items, title, files) {
  const scope = [title, ...files.filter(f => /^(Source|Projects)\//i.test(f))].join("\n");
  const families = new Set(Object.keys(groups).filter(name => groups[name].test(scope)));
  const points = items.filter(p => p?.scope === "definition_only" && families.has(p.family) &&
    typeof p.id === "string" && /^[a-z][a-z0-9._-]{0,79}$/.test(p.id) && typeof p.expect === "string" &&
    p.expect.length <= 320 && !/[\u0000-\u001f]|:\/\/|[a-z]:[\\/]|@|\d{7}/i.test(p.expect))
    .map(({ family, id, expect }) => ({ family, id, expect })).slice(0, 80);
  if (!points.length) return null;
  return { points, summary: { digest: canonicalJsonDigest(points), count: points.length,
    capture: points.some(point => point.family === "capture") } };
}
