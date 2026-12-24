"""Run the host's approved Qt cases under RepoPool. No Issue text or shell commands."""
import ctypes as ct
from ctypes import wintypes as wt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from oct_host import approved_origin, host

root = host["workspaceRoot"]
shared = root / "Runtime/Shared/VanGoghUiTest"
sys.path[1:1] = [str(host["automationRoot"]), str(shared / "python-packages")]
from oct_mesh_case import NeedsSample, available_sample, check_mesh, fixed_sample, match_exam, wait_for
from oct_ui_skill import DesktopChecks, database_ready, load_library
from oct_ui_script import execute_steps, steps_for
from background_input import background, check_background, wait_background, InputTaken
from cs_desktop import uia
from cs_desktop.qt_test_support import (
  BoundWindow, ResourceBusy, ResourceLease, new_attempt, physical_coordinates,
  process_identity, sha256, write_new_json,
)

key, request, profile_hash, attempt, *mode = sys.argv[1:]
if mode not in ([], ["prepared"]):
  raise ValueError("Unknown UI entry mode")
evidence = root / "Evidence/MyDashboard/QtUi" / attempt
profile = evidence / "plan.json" if mode else root / "Config/MyDashboard/QtUi" / (key + ".json")
receipt = {"requestId": request, "attempt": attempt, "profileHash": profile_hash}
def wait_turn(window):
  return wait_background(window, changed=lambda state: (evidence / "stage.txt").write_text(state, encoding="ascii"))

git = host["git"]
user = ct.windll.user32


def output(*argv, env=None):
  return subprocess.check_output(argv, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                                 timeout=30, stderr=subprocess.DEVNULL).strip()


def check_build(plan, exe):
  if type(plan["slot"]) is not int or plan["slot"] not in range(1, 9):
    raise ValueError("Invalid slot")
  repo = host["repoPoolRoot"] / ("repo" + str(plan["slot"]))
  origin = output(git, "remote", "get-url", "origin")
  if (repo != Path.cwd().resolve() or exe.resolve(strict=True) != exe or
      not approved_origin(origin.decode("ascii")) or
      output(git, "rev-parse", "HEAD").decode() != plan["headOid"] or
      output(git, "status", "--porcelain", "--untracked-files=all") or sha256(exe) != plan["buildSha256"]):
    raise ValueError("Changed checkout or build")
  generated = Path(".fastbuild/VanGogh-release-x64")
  if plan.get("region") == "USA":
    generated /= "usa"
  graph = ElementTree.parse(generated / "generated/VanGogh/VanGogh_safe.vcxproj")
  definitions = [group.findtext("{*}ClCompile/{*}PreprocessorDefinitions", "") for group in graph.findall("{*}ItemDefinitionGroup")
                 if "Release|x64" in group.get("Condition", "")]
  if len(definitions) != 1 or ("SV_BUILD_AREA_USA" in definitions[0]) != (plan.get("region") == "USA"):
    raise ValueError("Build region differs")


def check_database(plan, directory):
  config = directory / "configs/DatabaseParameters.cfg"
  if sha256(config) != plan["databaseSha256"]:
    raise ValueError("Unapproved configuration")
  cfg = ElementTree.parse(config).getroot()
  binding = json.loads((root / "Config/oct-runtime-reuse.json").read_text(encoding="utf-8-sig"))
  db = binding["lastVerifiedDataBinding"]["database"]
  if cfg.findtext("HostName") not in ("127.0.0.1", "localhost") or cfg.findtext("DbName") != db:
    raise ValueError("Unexpected database")
  source = Path("Source/Systems/Database/DatabaseUpgrader.cpp").read_bytes()
  def query(sql):
    return output(host["mysql"], "--no-defaults", "--protocol=TCP",
                  "--host=127.0.0.1", "--connect-timeout=3", "--batch", "--skip-column-names",
                  "--port=" + cfg.findtext("Port"), "--user=" + cfg.findtext("UserName"), "--database=" + db,
                  "--execute=START TRANSACTION READ ONLY; " + sql + "; ROLLBACK;",
                  env=dict(os.environ, MYSQL_PWD=cfg.findtext("Password")))
  try:
    return query if database_ready(source, query) else None
  except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
    return None


def launch(exe):
  if b"vangogh.exe" in output("tasklist.exe", "/FI", "IMAGENAME eq VanGogh.exe", "/FO", "CSV", "/NH").lower():
    raise ResourceBusy("ui")
  qt = host["qtRoot"]
  env = dict(os.environ, QT_PLUGIN_PATH=str(host["pluginRoot"]), QTWEBENGINEPROCESS_PATH=str(qt / "bin/QtWebEngineProcess.exe"),
             QTWEBENGINE_RESOURCES_PATH=str(qt / "resources"), QTWEBENGINE_LOCALES_PATH=str(qt / "translations/qtwebengine_locales"))
  env["PATH"] = ";".join([str(exe.parent), str(qt / "bin"), str(host["pluginRoot"]), *host["extraRuntimePaths"], env["PATH"]])
  startup = subprocess.STARTUPINFO()
  startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
  startup.wShowWindow = 4
  return subprocess.Popen([str(exe), "-mock"], cwd=exe.parent, env=env, startupinfo=startup,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def windows(identity):
  handles = []

  @ct.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
  def collect(hwnd, _):
    pid = wt.DWORD()
    user.GetWindowThreadProcessId(hwnd, ct.byref(pid))
    if pid.value == identity["pid"] and user.IsWindowVisible(hwnd) and user.IsWindowEnabled(hwnd):
      cls = ct.create_unicode_buffer(100)
      user.GetClassNameW(hwnd, cls, 100)
      if cls.value.startswith("Qt5QWindow") and not user.IsHungAppWindow(hwnd):
        handles.append(hwnd)
    return True

  user.EnumWindows(collect, 0)
  return [BoundWindow(**identity, hwnd=h) for h in handles]


def controls(window):
  if not window.verify()["enabled"]:
    raise ValueError("Unexpected modal")
  found = {}
  stack = [(uia.auto.ControlFromHandle(window.hwnd), 0)]
  while stack:
    control, depth = stack.pop()
    if depth > 16 or control.ProcessId != window.pid:
      continue
    kind = control.ControlTypeName
    # Leave cell and input access to explicitly selected cases.
    if kind in ("TableControl", "EditControl") and not control.IsOffscreen:
      found.setdefault((kind, ""), []).append(control)
    if kind in ("TableControl", "TreeControl", "ListControl", "DataGridControl", "EditControl", "DocumentControl"):
      continue
    if kind in ("TabItemControl", "ButtonControl", "TextControl", "RadioButtonControl") and not control.IsOffscreen:
      found.setdefault((kind, control.Name), []).append(control)
    stack.extend((child, depth+1) for child in control.GetChildren())
  return found


def idle_login(window, dialog):
  # A timeout can release a prepared slot only when the original, unattended
  # dialog is still the sole window. Never inspect the protected input value.
  try:
    foreground = user.GetForegroundWindow()
    pid = wt.DWORD()
    if not foreground or not user.GetWindowThreadProcessId(foreground, ct.byref(pid)) or pid.value == window.pid:
      return None
    login, = [c for (kind, name), group in dialog.items() if kind == "ButtonControl"
              and name in ("Login Enter", "Login", "登录") for c in group]
    leave, = [c for (kind, name), group in dialog.items() if kind == "ButtonControl"
              and name in ("Exit", "Exit Esc", "退出") for c in group]
    edits = dialog["EditControl", ""]
    account, = [c for c in edits if not c.IsPassword]
    protected, = [c for c in edits if c.IsPassword]
    if any(c.ProcessId != window.pid or not c.IsEnabled or c.IsOffscreen or c.HasKeyboardFocus
           for c in (login, leave, account, protected)):
      return None
    state = window.verify()
    if not state["enabled"]:
      return None
    stamp = (window.hwnd, state["client_rect"], account.GetValuePattern().Value, login.Name, leave.Name)
    return stamp, leave
  except Exception:
    return None


def exit_idle_login(proc, identity, original):
  if not original or proc.poll() is not None:
    return
  try:
    window, = windows(identity)
    current = idle_login(window, controls(window))
    if current and current[0] == original and [w.hwnd for w in windows(identity)] == [window.hwnd] and window.verify()["enabled"]:
      check_background(window)
      if uia.invoke(current[1]):
        proc.wait(timeout=30)
  except Exception:
    return  # Preserve an unconfirmed window. Never retry or terminate it.


def ready(proc, identity):
  end = time.monotonic() + 210
  login = False
  unattended = None
  while proc.poll() is None and time.monotonic() < end:
    time.sleep(1)
    active = windows(identity)
    if unattended and (len(active) != 1 or active[0].hwnd != unattended[0]):
      unattended = None
    for window in active:
      with physical_coordinates() as api:
        rect, work = wt.RECT(), wt.RECT()
        if not api.GetWindowRect(window.hwnd, ct.byref(rect)) or not api.SystemParametersInfoW(48, 0, ct.byref(work), 0):
          unattended = None
          continue
        if rect.right - rect.left < 850:
          try:
            dialog = controls(window)
          except Exception:
            unattended = None
            continue  # Qt replaces its splash provider during startup.
          if not login and any(("ButtonControl", label) in dialog for label in ("Login Enter", "Login", "登录")):
            write_new_json(evidence / "login.json", {"pid": proc.pid, "hwnd": window.hwnd})
            login = True
            end = time.monotonic() + 900
            if mode and len(active) == 1:
              first = idle_login(window, dialog)
              unattended = first[0] if first else None
          elif unattended:
            observation = idle_login(window, dialog)
            if not observation or observation[0] != unattended:
              unattended = None
          continue
        unattended = None
        # Qt 5.10 sometimes puts the border one pixel above the primary work area.
        if rect.top == work.top - 1 and rect.left == work.left and rect.right == work.right:
          if wait_turn(window):
            continue  # Re-read the current work area and geometry on the next pass.
          check_background(window)
          api.SetWindowPos(window.hwnd, None, 0, 0, work.right, work.bottom, 0x14)
          time.sleep(.4)
      tree = controls(window)
      if all(("TabItemControl", name) in tree for name in ("Patient", "Analysis", "Report")):
        if login:
          write_new_json(evidence / "ready.json", {"pid": proc.pid})
        return window
  if login and proc.poll() is None:
    exit_idle_login(proc, identity, unattended)
    return None
  raise TimeoutError("Qt main window did not become ready")


def select_tab(window, name):
  wait_turn(window)
  tab, = controls(window)[("TabItemControl", name)]
  check_background(window)
  if not tab.IsEnabled or not window.verify()["enabled"] or not uia.select(tab):
    raise ValueError("Navigation unavailable")
  time.sleep(.5)


def close(proc, identity, main):
  wait_turn(main)
  check_background(main)
  if proc.poll() is not None or not main.verify()["enabled"] or not user.PostMessageW(main.hwnd, 0x10, 0, 0):
    raise ValueError("Lost application")
  end = time.monotonic() + 15
  while proc.poll() is None and time.monotonic() < end:
    time.sleep(.4)
    for dialog in windows(identity):
      if dialog.hwnd == main.hwnd:
        continue
      wait_turn(dialog)
      tree = controls(dialog)
      if ("TextControl", "Do you want to close the software?") in tree:
        ok, = tree[("ButtonControl", "OK Enter")]
        check_background(dialog)
        if not ok.IsEnabled or not dialog.verify()["enabled"] or not uia.invoke(ok):
          raise ValueError("Close dialog changed")
        return proc.wait(timeout=90)
  return proc.wait(timeout=30)


def validate_case(case, region):
  if not re.fullmatch(r"[\w .-]{1,100}", case["name"]) or case.get("region", region) != region:
    raise ValueError("Invalid case")
  if case.get("scenario") in ("fixed-mesh", "patient-search"):
    if case.get("loadExam") or any(k in case for k in ("expect", "then", "view")):
      raise ValueError("Unexpected scenario controls")
    return
  if (case.get("scenario") or case.get("tab") not in ("Patient", "Analysis", "Report") or
      type(case.get("loadExam", False)) is not bool or (case.get("loadExam") and case["tab"] == "Patient")):
    raise ValueError("Invalid case")
  steps_for(case)


def tab_selected(window, name):
  if not window.verify()["enabled"]:
    return False
  tabs = controls(window).get(("TabItemControl", name), [])
  return len(tabs) == 1 and tabs[0].IsEnabled and tabs[0].GetSelectionItemPattern().IsSelected


def analysis_view(window, name):
  tree = controls(window)
  choices = tree.get(("RadioButtonControl", name), []) + tree.get(("TabItemControl", name), [])
  if len(choices) != 1 or not choices[0].IsEnabled:
    raise NeedsSample("No unique analysis view for this examination")
  return choices[0]


def check_case(window, case, sample, region):
  result = {"name": case["name"]}
  search = case.get("scenario") == "patient-search"
  if search or case.get("loadExam"):
    select_tab(window, "Patient")
    matched = match_exam(window, sample, controls, evidence, load=not search)
    result.update(matchedSha256=matched, region=region, sample="patient-search" if search else "loaded-exam")
    if search:
      return dict(result, status="passed", screenshotSha256=matched)
    # Do not select Analysis ourselves until the double-click has actually
    # navigated there. A tab-selection command alone is not evidence of loading.
    wait_for(lambda: tab_selected(window, "Analysis"), 75)

  def navigate(tab, view):
    if not tab_selected(window, tab):
      select_tab(window, tab)
      wait_for(lambda: tab_selected(window, tab))
    if view:
      wait_turn(window)
      control = analysis_view(window, view)
      if not control.GetSelectionItemPattern().IsSelected:
        check_background(window)
        if not uia.select(control):
          raise ValueError("Analysis view unavailable")
        wait_for(lambda: analysis_view(window, view).GetSelectionItemPattern().IsSelected)

  def observe(step):
    wait_turn(window)
    if not tab_selected(window, step["tab"]):
      raise ValueError("Tab changed before readback")
    if step.get("view") and not analysis_view(window, step["view"]).GetSelectionItemPattern().IsSelected:
      raise ValueError("View changed before readback")
    return controls(window)

  def save_patch(index, patch):
    write_new_json(evidence / ("repair-%02d.json" % len(receipt["cases"])),
                   dict(case=case["name"], step=index, expect=patch))

  trace = execute_steps(case, navigate, observe,
                        lambda: window.capture(new_attempt(evidence, "case"))["image_sha256"], save_patch)
  return dict(result, status=trace[-1]["status"], screenshotSha256=trace[-1]["screenshotSha256"], steps=trace)


def run():
  if profile.resolve(strict=True) != profile:
    raise ValueError("Unexpected plan path")
  raw = profile.read_bytes()
  if hashlib.sha256(raw).hexdigest() != profile_hash:
    raise ValueError("Changed profile")
  plan = json.loads(raw.decode("utf-8-sig"))
  region = plan.get("region", "CN")
  if region not in ("CN", "USA"):
    raise ValueError("Unknown region")
  exe = Path.cwd() / (".fastbuild/VanGogh-release-x64/usa/release/VanGogh.exe" if region == "USA"
                      else "Projects/Apps/build/release/VanGogh.exe")
  check_build(plan, exe)
  database = check_database(plan, exe.parent)
  if database is None:
    return "needs_database"
  cases = plan.get("cases", [])
  if not isinstance(cases, list) or len(cases) > 12 or len({case["name"] for case in cases}) != len(cases):
    raise ValueError("Invalid case list")
  for case in cases:
    validate_case(case, region)
  mesh = any(case.get("scenario") == "fixed-mesh" for case in cases)
  if mesh and (len(cases) != 1 or cases[0]["region"] != region):
    raise ValueError("Wrong case region")
  sample = fixed_sample(plan, database, exe.parent, shared) if mesh else None
  if any(case.get("scenario") == "patient-search" or case.get("loadExam") for case in cases):
    sample = available_sample(database)
  checks = DesktopChecks(load_library(root), evidence, plan["buildSha256"], receipt)
  proc = launch(exe)
  identity = process_identity(proc.pid)
  if Path(identity["exe_path"]) != exe:
    raise ValueError("Unexpected image")
  identity["exe_sha256"] = plan["buildSha256"]
  write_new_json(evidence / "launch.json", identity)
  main = ready(proc, identity)
  if not main:
    return "login_required"
  try:
    checks.check("patient_entry", "Open Patient", "New button is visible",
                 lambda: select_tab(main, "Patient"), lambda _: ("ButtonControl", "New") in controls(main))
    image = main.capture(new_attempt(evidence, "patient"))
    receipt["runtime"] = dict(kind="qt-desktop", head=plan["headOid"], region=region, exe=str(exe), exe_sha256=identity["exe_sha256"],
                              attached_pid=proc.pid, created_utc=identity["created_utc"], hwnd=main.hwnd,
                              source_build_binding_verified=True, running_build_binding_verified=True)
    receipt["smokeSha256"] = image["image_sha256"]
    if not cases:
      return "needs_cases"
    if mesh:
      result = checks.check("mesh_" + region.lower(), "Load fixed Mesh in Analysis",
                            "Single, Change and OU follow region rules",
                            lambda: check_mesh(main, sample, region, controls, evidence),
                            lambda row: row["status"] == "passed")
      result["name"] = cases[0]["name"]
      result["screenshotSha256"] = main.capture(new_attempt(evidence, "analysis"))["image_sha256"]
      receipt["cases"] = [result]
    else:
      receipt["cases"] = []
      for case in cases:
        search = case.get("scenario") == "patient-search"
        # Only fixed semantic IDs go to the shared library. Actual labels,
        # sample bindings and screenshots stay in the private attempt.
        row = checks.check("patient_search" if search else case["tab"].lower() + "_controls",
                           "Search for the bound examination" if search else "Open the requested tab",
                           "Unique matching examination" if search else "All required controls match their expected states",
                           lambda: check_case(main, case, sample, region), lambda row: row["status"] == "passed")
        receipt["cases"].append(row)
    check_build(plan, exe)
    return "passed" if all(case["status"] == "passed" for case in receipt["cases"]) else "failed"
  finally:
    error = sys.exc_info()[1]
    # Never resume cleanup after an interrupted input or a failed observation during takeover.
    if not isinstance(error, InputTaken) and (error is None or background(main.pid)) and close(proc, identity, main) != 0:
      raise ValueError("Abnormal exit")


try:
  with ResourceLease(shared / "locks", "ui"):
    receipt["state"] = run()
except ResourceBusy:
  receipt["state"] = "busy"
except NeedsSample:
  receipt["state"] = "needs_sample"
except Exception as error:
  import traceback
  # Store locations only. Exceptions from UIA can contain patient data.
  receipt.update(state="unavailable", error=type(error).__name__,
                 trace=[f"{frame.name}/{frame.lineno}" for frame in traceback.extract_tb(error.__traceback__)[-5:]])
write_new_json(evidence / "receipt.json", receipt)
