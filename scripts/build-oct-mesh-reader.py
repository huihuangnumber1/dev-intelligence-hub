"""Build the protocol probe from the current FastBuild graph inside a RepoPool run."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from oct_host import approved_origin, host, runtime_path

SOURCE = Path(__file__).resolve().with_name("oct_mesh_reader.cpp")
CL = host["compiler"]
LLD = host["fastBuildRoot"] / "lld-link.exe"
INJECT = host["injector"]
TOOLS = {
  CL: "16f970ee1d628e55a647dea39869e573945b5dc342bc8326aba098e799a539f2",
  LLD: "89f2d0a22ee690ded87a59c396ab38139dde7efe56a749e6b3ea21490af692ce",
  INJECT: "951882964a3660d83cce7211888fed7f955ba7a44b81bf7b6482ec0ec9fb6672",
}


def sha(path):
  with path.open("rb") as stream:
    return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_slot(repo, head, app, build_sha):
  pool = host["workspaceRoot"] / "Config/RepoPool" / ("slot" + repo.name[-1])
  state = json.loads(pool.with_suffix(".json").read_text(encoding="utf-8-sig"))
  if state["state"] != "occupied" or Path(state["path"]) != repo:
    raise ValueError("No active build slot")
  # The CRT collapses sharing violations and unrelated access errors into EACCES.
  kernel = ctypes.WinDLL("kernel32", use_last_error=True)
  kernel.CreateFileW.restype = ctypes.c_void_p
  handle = kernel.CreateFileW(str(pool.with_suffix(".lock")), 0x80000000, 7, None, 3, 0, None)
  if handle != ctypes.c_void_p(-1).value:
    kernel.CloseHandle(ctypes.c_void_p(handle))
    raise ValueError("No active RepoPool lock")
  if ctypes.get_last_error() != 32:
    raise ctypes.WinError(ctypes.get_last_error())

  def git(*args):
    return subprocess.check_output([host["git"], *args], cwd=repo,
                                   stderr=subprocess.DEVNULL, timeout=30, text=True).strip()

  if (repo != Path(git("rev-parse", "--show-toplevel")) or git("rev-parse", "HEAD") != head or
      not approved_origin(git("remote", "get-url", "origin")) or
      git("status", "--porcelain", "--untracked-files=all") or app.resolve(strict=True) != app or sha(app) != build_sha):
    raise ValueError("Checkout or VanGogh build changed")


def recipe(bff, region, app, object_dir):
  # Use exactly the C++ members in the current graph. A directory scan can
  # silently include orphaned objects from a previously checked-out branch.
  [compile_flags] = re.findall(r"\.CompilerOptions\s*=\s*'([^\r\n]* /EHsc [^\r\n]*)'", bff)
  [link_flags] = re.findall(r"\.LinkerOptions\s*=\s*'([^\r\n]*)'", bff)
  [linker] = re.findall(r"\.Linker\s*=\s*'([^']+)'", bff)
  [output] = re.findall(r"\.LinkerOutput\s*=\s*'([^']+)'", bff)
  [vs] = re.findall(r"\.VSBasePath\s*=\s*'([^']+)'", bff)
  [objects] = {Path(p) for p in re.findall(r'\.CompilerOutputPath\s*=\s*"([^"]+)"', bff)}
  areas = re.findall(r"\bSV_BUILD_AREA_(\w+)", compile_flags)
  if (objects != object_dir or Path(output) != app or Path(linker) != LLD or Path(vs) / "VC/bin/amd64/cl.exe" != CL or
      areas != (["USA"] if region == "USA" else []) or "VAN_GOGH_VERSION" in compile_flags or
      "/MACHINE:X64" not in link_flags or '/Fo"%2"' not in compile_flags or '/OUT:"%2"' not in link_flags or
      any(flags.count('"%1"') != 1 or flags.count('"%2"') != 1 or "@" in flags for flags in (compile_flags, link_flags))):
    raise ValueError("Mismatched FastBuild recipe")
  [inputs] = [group for group in re.findall(r"\.CompilerInputFiles\s*=\s*\{([^{}]+)\}", bff) if ".cpp'" in group]
  names = [Path(src).stem + ".obj" for src in re.findall(r"'([^']+)'", inputs)]
  if len(set(map(str.casefold, names))) != len(names) or not {"AutoFileReader.obj", "svScanProtocolUtils.obj"} <= set(names):
    raise ValueError("Incomplete or ambiguous FastBuild graph")
  paths = [objects / name for name in sorted(names) if name not in {"VanGogh.obj", "SvTest.obj"}]
  if any(path.resolve(strict=True) != path or path.parent != objects for path in paths):
    raise ValueError("Object outside the assigned build")
  # Keep the application PDB, manifest, executable and import libraries intact.
  compile_flags = re.sub(r'/F[dp]"[^"]*"', "", compile_flags)
  link_flags = re.sub(r'/(?:ManifestFile|PDB|MANIFESTUAC):"[^"]*"|"/MANIFESTDEPENDENCY:[^"]*"', "", link_flags)
  return paths, compile_flags, link_flags.replace("/DEBUG ", "/DEBUG:NONE ")


def inventory(paths):
  rows = []
  for path in paths:
    stat = path.stat()
    rows.append((str(path), stat.st_size, stat.st_mtime_ns, sha(path)))
  return rows


def build(repo, head, region, evidence, build_sha):
  if (repo.parent != host["repoPoolRoot"] or not re.fullmatch(r"repo[1-8]", repo.name, re.I) or repo.resolve(strict=True) != repo or
      not re.fullmatch("[a-f0-9]{40}", head) or not re.fullmatch("[a-f0-9]{64}", build_sha) or
      (host["workspaceRoot"] / "Evidence/MyDashboard") not in evidence.parents or evidence.resolve(strict=True) != evidence):
    raise ValueError("Invalid build binding")
  root = repo / ".fastbuild/VanGogh-release-x64"
  objects, runtime = repo / "Projects/Apps/VanGogh/release", repo / "Projects/Apps/build/release"
  if region == "USA":
    root /= "usa"
    objects, runtime = root / "obj", root / "release"
  project = root / "generated/VanGogh"
  graph = project / "VanGogh_safe.vcxproj_Release_x64.bff"
  app = runtime / "VanGogh.exe"
  verify_slot(repo, head, app, build_sha)
  if graph.resolve(strict=True) != graph or any(sha(tool) != digest for tool, digest in TOOLS.items()):
    raise ValueError("Unknown FastBuild toolchain or graph")
  bff = graph.read_text(encoding="utf-8-sig")
  paths, compile_flags, link_flags = recipe(bff, region, app, objects)
  cache = root / "dashboard-mesh"
  if cache.resolve() != cache:
    raise ValueError("Redirected probe directory")
  cache.mkdir(exist_ok=True)
  dest = cache / "ReadMeshProtocol.exe"
  logs = Path(tempfile.mkdtemp(prefix="mesh-reader-", dir=evidence))
  with tempfile.TemporaryDirectory(dir=cache) as tmp:
    out = Path(tmp)
    env = {"SystemRoot": os.environ["SystemRoot"], "TMP": tmp, "TEMP": tmp}
    env.update(re.findall(r'"(INCLUDE|LIB|LIBPATH|PATH)=([^"\r\n]*)"', bff))
    env["PATH"] = runtime_path(runtime, env["PATH"])

    def run(tag, tool, args, cwd=project):
      result = subprocess.run([tool, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, timeout=600, creationflags=subprocess.CREATE_NO_WINDOW)
      (logs / (tag + ".log")).write_bytes(result.stdout)
      if result.returncode:
        raise RuntimeError(tag + " failed")
      return result.stdout

    def rsp(tag, command):
      file = out / (tag + ".rsp")
      file.write_text(command, encoding="utf-16")
      return "@" + str(file)

    def quote(path):
      return '"' + path.as_posix() + '"'

    tool_obj, archive, probe = out / "probe.obj", out / "production.thin.lib", out / dest.name
    compile_flags = compile_flags.replace('"%1"', quote(SOURCE)).replace('"%2"', quote(tool_obj))
    link_flags = link_flags.replace('"%1"', quote(tool_obj) + "\n" + quote(archive)).replace('"%2"', quote(probe))
    link_flags += " /IMPLIB:" + quote(out / "probe.lib") + " iphlpapi.lib ws2_32.lib"
    manifest = inventory([graph, SOURCE, *paths])
    (logs / "objects.json").write_text(json.dumps(manifest), encoding="utf8")
    try:
      run("compile", CL, [rsp("compile", compile_flags)])
      run("archive", LLD, ["/lib", "/llvmlibthin", "/machine:x64", "/out:" + str(archive),
                           rsp("members", "\n".join(map(quote, paths)))])
      run("link", LLD, [rsp("link", link_flags)])
      run("redirect", INJECT, ["--force", "--inplace", probe], runtime)
      if ("reader=" + region).encode() not in run("verify", probe, ["--self-test"], runtime).splitlines():
        raise ValueError("Reader region or isolation failed")
    finally:
      if inventory([graph, SOURCE, *paths]) != manifest:
        raise ValueError("Production inputs changed while building reader")
    verify_slot(repo, head, app, build_sha)
    result = {"headOid": head, "region": region, "buildSha256": build_sha, "protocolSha256": sha(probe),
              "bffSha256": manifest[0][-1], "sourceSha256": manifest[1][-1], "archiveSha256": sha(archive)}
    probe.replace(dest)
    (logs / "reader.json").write_text(json.dumps(result), encoding="utf8")
    return result["protocolSha256"]


if __name__ == "__main__":
  parser = argparse.ArgumentParser()
  parser.add_argument("--repo", required=True, type=Path)
  parser.add_argument("--head", required=True)
  parser.add_argument("--region", required=True, choices=("CN", "USA"))
  parser.add_argument("--evidence", required=True, type=Path)
  parser.add_argument("--build-sha256", required=True, type=str.lower)
  args = parser.parse_args()
  print(json.dumps({"protocolSha256": build(args.repo, args.head, args.region, args.evidence, args.build_sha256)}))
