import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

function runPython(t, code) {
  const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
from background_input import wait_background, InputTaken
${code}
`, fileURLToPath(new URL("../scripts/", import.meta.url))], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (result.error?.code === "ENOENT" && !process.env.PYTHON) return t.skip("Python unavailable");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test("Qt waits through a long takeover and verifies the window before resuming", t => {
  runPython(t, `
for mode in ("resume", "modal", "deadline"):
  now = 0
  changes = []
  def sleep(delta):
    global now
    now += delta
    assert now < 905
  def probe(pid):
    return 1 <= now < 1.5 or now >= 901
  window = SimpleNamespace(pid=1, verify=lambda: {"enabled": mode != "modal"})
  options = {"timeout": 6} if mode == "deadline" else {}
  try:
    assert wait_background(window, clock=lambda: now, sleep=sleep, probe=probe,
                           changed=changes.append, **options)
  except InputTaken:
    assert mode != "resume" and changes == ["yielded"]
    assert now == (6 if mode == "deadline" else 902)
  else:
    assert mode == "resume" and changes == ["yielded", "testing"] and now == 902

now, changes = 0, []
try:
  wait_background(window, clock=lambda: now, sleep=sleep, probe=lambda _: None, changed=changes.append)
except InputTaken:
  assert 30 <= now < 31 and not changes
else:
  raise AssertionError("a missing window cannot authorize a resume")

now = 0
assert wait_background(window, clock=lambda: now, sleep=sleep, probe=lambda _: True if now > 2 else None,
                       changed=changes.append)
assert not changes
`);
});

test("capture child windows stay off the interactive desktop and cannot authorize a foreign PID", {
  skip: process.platform !== "win32",
}, t => {
  runPython(t, `
import ctypes as ct, os
from qt_test_desktop import isolated_worker
from background_input import verified_desktop
try:
  verified_desktop(ct.windll.user32, "QtTest" + "0" * 32)
except InputTaken:
  pass
else:
  raise AssertionError("a desktop name alone must not authorize input")

child = """
import ctypes as ct, ctypes.wintypes as wt, os, sys, subprocess
sys.path.insert(0, sys.argv[1])
from background_input import background, verified_desktop, _owns_window
u = ct.WinDLL("user32", use_last_error=True)
name = sys.argv[-1]
desk = verified_desktop(u, name)
os.environ["MYDASHBOARD_TEST_DESKTOP"] = name
if sys.argv[2] == "parent":
  sys.exit(subprocess.run([sys.executable, "-I", "-B", "-c", sys.argv[3], sys.argv[1], "child", name],
                          creationflags=subprocess.CREATE_NO_WINDOW).returncode)
u.CreateWindowExW.restype = wt.HWND
u.DestroyWindow.argtypes = [wt.HWND]
u.GetWindowThreadProcessId.argtypes = [wt.HWND, ct.POINTER(wt.DWORD)]
hwnd = u.CreateWindowExW(0, "STATIC", "Capture fixture", 0x10000000, 0, 0, 180, 90, None, None, None, None)
assert hwnd
try:
  assert _owns_window(u, desk, os.getpid())
  assert not _owns_window(u, desk, os.getppid())
  u.OpenInputDesktop.restype = wt.HANDLE
  u.CloseDesktop.argtypes = [wt.HANDLE]
  active = u.OpenInputDesktop(0, False, 1)
  if active:
    try:
      from background_input import _name
      assert _name(u, active) != name
      assert background(os.getpid()) == (_name(u, active) == "Default")
      assert not background(os.getppid())
    finally:
      u.CloseDesktop(active)
  else:
    assert not background(os.getpid())
finally:
  assert u.DestroyWindow(hwnd)
assert not _owns_window(u, desk, os.getpid())
sys.exit(23)
"""
assert isolated_worker(["-c", child, sys.argv[1], "parent", child]) == 23
`);
});

test("the installed capture entry uses the approved runner and refuses a changed file", {
  skip: process.platform !== "win32",
}, t => {
  runPython(t, `
import hashlib, os, shutil, subprocess, tempfile, uuid
from pathlib import Path
with tempfile.TemporaryDirectory() as tmp:
  root = Path(tmp)
  # The capture package only needs the launcher and its input guard.
  for module in ("qt_test_desktop.py", "background_input.py"):
    shutil.copyfile(Path(sys.argv[1]) / module, root / module)
  runner = root / "Artifacts/vangogh-quick-tests/dashboard_capture.py"
  runner.parent.mkdir(parents=True)
  runner.write_text("""
import ctypes as ct, os, sys
sys.path.insert(0, os.environ["OCT_UI_SCRIPTS"])
from background_input import verified_desktop
verified_desktop(ct.windll.user32, os.environ["MYDASHBOARD_TEST_DESKTOP"])
print("verified", sys.argv[-1])
""")
  env = dict(os.environ, OCT_CAPTURE_ROOT=tmp, OCT_UI_SCRIPTS=tmp,
             OCT_CAPTURE_RUNNER_HASH=hashlib.sha256(runner.read_bytes()).hexdigest())
  for changed in (False, True):
    if changed:
      runner.write_text('raise AssertionError("must not run")')
    attempt = str(uuid.uuid4())
    output = root / "Evidence/MyDashboard/QtUi" / attempt
    output.mkdir(parents=True)
    result = subprocess.run([sys.executable, "-I", "-B", str(root / "qt_test_desktop.py"),
                             "a"*64, "b"*64, attempt, "7"], env=env, creationflags=subprocess.CREATE_NO_WINDOW)
    assert result.returncode == int(changed)
    log = (output / "capture.log").read_text().strip()
    assert log == ("Capture runner changed since session validation" if changed else "verified 7")
`);
});
