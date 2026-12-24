"""Read the operator's machine binding before importing desktop tools."""
import json
import os
from pathlib import Path
import re


def local_path(value):
  if (not isinstance(value, str) or not re.fullmatch(r'[A-Za-z]:[\\/][^:;*?"<>|\x00-\x1f]+', value)
      or any(part in ("", ".", "..") or part.endswith((" ", ".")) for part in re.split(r"[\\/]", value[3:]))):
    raise ValueError("Invalid local tool path")
  return Path(value)


def read_host():
  file = local_path(os.environ["LOCALAPPDATA"]) / "MyDashboard/oct-host.json"
  if file.resolve(strict=True) != file or not file.is_file() or file.stat().st_size > 65536:
    raise ValueError("Invalid local binding")
  config = json.loads(file.read_text(encoding="utf-8-sig"))
  if type(config.get("schemaVersion")) is not int or config["schemaVersion"] != 1:
    raise ValueError("Invalid local binding version")
  for name in ("repository", "issueRepository"):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9_.-]*", config[name]):
      raise ValueError("Invalid repository binding")
  for name in ("workspaceRoot", "repoPoolRoot", "captureRoot", "git", "fastBuildRoot", "qtRoot", "compiler",
               "injector", "pluginRoot", "dllRoot", "mysql", "automationRoot"):
    config[name] = local_path(config[name])
  if not isinstance(config["extraRuntimePaths"], list):
    raise ValueError("Invalid runtime paths")
  config["extraRuntimePaths"] = [str(local_path(value)) for value in config["extraRuntimePaths"]]
  return config


host = read_host()


def approved_origin(origin):
  return any(origin == prefix + host["repository"] + suffix
             for prefix in ("https://github.com/", "git@github.com:") for suffix in ("", ".git"))


def runtime_path(runtime, inherited):
  return ";".join([str(runtime), str(host["qtRoot"] / "bin"), str(host["pluginRoot"]), str(host["dllRoot"]), inherited])
