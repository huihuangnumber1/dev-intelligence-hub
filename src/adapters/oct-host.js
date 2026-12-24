import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const repository = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const paths = ["workspaceRoot", "repoPoolRoot", "captureRoot", "git", "fastBuildRoot", "qtRoot", "compiler",
  "buildRuntime", "buildManifest", "sdkRoot", "injector", "pluginRoot", "dllRoot", "mysql", "automationRoot"];

function localPath(value) {
  return typeof value === "string" && /^[A-Za-z]:[\\/][^:;*?"<>|\x00-\x1f]+$/u.test(value) &&
    value.slice(3).split(/[\\/]/u).every(part => part && !/[. ]$/u.test(part));
}

// The installation belongs to the Windows user. Never take tool locations
// from a repository checkout, a task payload or an HTTP request.
export function loadOctHost(directory) {
  if (!directory || !path.isAbsolute(directory)) return null;
  const file = path.join(directory, "MyDashboard", "oct-host.json");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 65536 || path.relative(file, realpathSync(file))) return null;
    const host = JSON.parse(readFileSync(file, "utf8").trimStart());
    if (host?.schemaVersion !== 1 || ![host.repository, host.issueRepository, ...(host.webRepository === undefined ? [] : [host.webRepository])]
      .every(name => typeof name === "string" && repository.test(name)) ||
        !paths.every(name => localPath(host[name])) || !Array.isArray(host.extraRuntimePaths) ||
        !host.extraRuntimePaths.every(localPath)) return null;
    Object.freeze(host.extraRuntimePaths);
    return Object.freeze(host);
  } catch {
    return null;
  }
}

export const octHost = process.platform === "win32" ? loadOctHost(process.env.LOCALAPPDATA) : null;
