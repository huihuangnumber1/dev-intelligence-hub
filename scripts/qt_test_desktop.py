"""Run the pinned unattended capture session on its own non-input Win32 desktop."""
import ctypes as ct
from ctypes import wintypes as wt
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import uuid


class Startup(ct.Structure):
  _fields_ = [("cb", wt.DWORD), ("reserved", wt.LPWSTR), ("desktop", wt.LPWSTR), ("title", wt.LPWSTR)] + [
    (field, wt.DWORD) for field in ("x", "y", "width", "height", "cols", "rows", "fill", "flags")
  ] + [("show", wt.WORD), ("size", wt.WORD), ("data", wt.LPVOID),
       ("stdin", wt.HANDLE), ("stdout", wt.HANDLE), ("stderr", wt.HANDLE)]


class Process(ct.Structure):
  _fields_ = [("process", wt.HANDLE), ("thread", wt.HANDLE), ("pid", wt.DWORD), ("tid", wt.DWORD)]


def isolated_worker(arguments):
  # STARTUPINFO.lpDesktop binds the whole process tree. A thread-only binding
  # leaves Qt children on the interactive desktop. Never switch the input desktop.
  user = ct.WinDLL("user32", use_last_error=True)
  kernel = ct.WinDLL("kernel32", use_last_error=True)
  user.CreateDesktopW.restype = wt.HANDLE
  user.CreateDesktopW.argtypes = [wt.LPCWSTR, wt.LPCWSTR, wt.LPVOID, wt.DWORD, wt.DWORD, wt.LPVOID]
  user.CloseDesktop.argtypes = [wt.HANDLE]
  kernel.CreateProcessW.argtypes = [wt.LPCWSTR, wt.LPWSTR, wt.LPVOID, wt.LPVOID, wt.BOOL, wt.DWORD,
                                    wt.LPVOID, wt.LPCWSTR, ct.POINTER(Startup), ct.POINTER(Process)]
  kernel.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
  kernel.GetExitCodeProcess.argtypes = [wt.HANDLE, ct.POINTER(wt.DWORD)]
  kernel.CloseHandle.argtypes = [wt.HANDLE]
  name = "QtTest" + uuid.uuid4().hex
  desktop = user.CreateDesktopW(name, None, None, 0, 0x0087, None)
  if not desktop:
    raise ct.WinError(ct.get_last_error())
  try:
    startup = Startup(cb=ct.sizeof(Startup), desktop=name)
    process = Process()
    command = ct.create_unicode_buffer(subprocess.list2cmdline([sys.executable, "-I", "-B", "-X", "utf8",
                                                                 *arguments, name]))
    if not kernel.CreateProcessW(sys.executable, command, None, None, False, subprocess.CREATE_NO_WINDOW,
                                 None, None, ct.byref(startup), ct.byref(process)):
      raise ct.WinError(ct.get_last_error())
    kernel.CloseHandle(process.thread)
    try:
      code = wt.DWORD()
      if kernel.WaitForSingleObject(process.process, 0xffffffff) != 0 or not kernel.GetExitCodeProcess(
          process.process, ct.byref(code)):
        raise ct.WinError(ct.get_last_error())
      return code.value
    finally:
      kernel.CloseHandle(process.process)
  finally:
    user.CloseDesktop(desktop)


def run_session(key, digest, attempt, slot, name):
  sys.path.insert(0, str(Path(__file__).resolve().parent))
  from background_input import verified_desktop
  verified_desktop(ct.WinDLL("user32", use_last_error=True), name)
  os.environ["MYDASHBOARD_TEST_DESKTOP"] = name
  root = Path(os.environ.pop("OCT_CAPTURE_ROOT"))
  runner = root / "Artifacts/vangogh-quick-tests/dashboard_capture.py"
  log = root / "Evidence/MyDashboard/QtUi" / str(uuid.UUID(attempt)) / "capture.log"
  with log.open("xb") as stream:
    if hashlib.sha256(runner.read_bytes()).hexdigest() != os.environ.pop("OCT_CAPTURE_RUNNER_HASH").lower():
      stream.write(b"Capture runner changed since session validation\n")
      return 1
    return subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(runner), key, digest, attempt, slot],
                          stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT,
                          creationflags=subprocess.CREATE_NO_WINDOW).returncode


if __name__ == "__main__":
  if len(sys.argv) == 5:
    sys.exit(isolated_worker(sys.argv))
  sys.exit(run_session(*sys.argv[1:]))
