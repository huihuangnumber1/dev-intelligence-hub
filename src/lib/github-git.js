import path from "node:path";

export const NULL_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
export const PREFIX = Object.freeze([
  "--no-lazy-fetch", "--no-pager", "--no-replace-objects",
  "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
  "-c", `core.hooksPath=${NULL_FILE}`, "-c", "core.commitGraph=false",
  "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
  "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
  "-c", "core.askPass=",
  "-c", "credential.helper=", "-c", "credential.interactive=false",
  "-c", "maintenance.auto=false", "-c", "gc.auto=0",
  "-c", "fetch.writeCommitGraph=false", "-c", "fetch.recurseSubmodules=false",
  "-c", "submodule.recurse=false",
]);

export function environment(gitCommand) {
  const env = {
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "", GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_FILE, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: NULL_FILE,
    GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", LANG: "C", LC_ALL: "C",
    PATH: path.dirname(gitCommand),
  };
  if (process.platform === "win32" && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
    env.PATH += `${path.delimiter}${path.join(process.env.SystemRoot, "System32")}`;
  }
  return env;
}

export function githubGitEnvironment(gitCommand, token) {
  return { ...environment(gitCommand),
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}
