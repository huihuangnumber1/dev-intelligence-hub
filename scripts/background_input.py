"""Yield to a user working in the test process. Never inject or record global input."""
import ctypes
from ctypes import wintypes as wt
import os
import re
import time


class InputTaken(RuntimeError):
  pass


def _name(api, desktop):
  api.GetUserObjectInformationW.argtypes = [wt.HANDLE, wt.INT, wt.LPVOID, wt.DWORD, ctypes.POINTER(wt.DWORD)]
  name = ctypes.create_unicode_buffer(256)
  if desktop and api.GetUserObjectInformationW(desktop, 2, name, ctypes.sizeof(name), ctypes.byref(wt.DWORD())):
    return name.value
  return None


def verified_desktop(api, expected):
  api.GetThreadDesktop.restype = wt.HANDLE
  desk = api.GetThreadDesktop(ctypes.windll.kernel32.GetCurrentThreadId())
  if not re.fullmatch(r"QtTest[a-f0-9]{32}", expected) or _name(api, desk) != expected:
    raise InputTaken("Capture worker is outside its assigned desktop")
  return desk


def _owns_window(api, desktop, pid):
  # A private desktop often has no foreground HWND. Require a real top-level
  # window for this PID on this desktop, including during the hidden startup.
  callback = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
  api.EnumDesktopWindows.argtypes = [wt.HANDLE, callback, wt.LPARAM]
  found = False

  @callback
  def visit(hwnd, _):
    nonlocal found
    owner = wt.DWORD()
    if api.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)) and owner.value == pid:
      found = True
      return False
    return True

  api.EnumDesktopWindows(desktop, visit, 0)
  return found


def background(pid):
  api = ctypes.WinDLL("user32", use_last_error=True)
  api.GetForegroundWindow.restype = wt.HWND
  api.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
  api.OpenInputDesktop.restype = wt.HANDLE
  api.CloseDesktop.argtypes = [wt.HANDLE]
  desktop = api.OpenInputDesktop(0, False, 1)
  if not desktop:
    return False
  try:
    if _name(api, desktop) != "Default":
      return False
    expected = os.environ.get("MYDASHBOARD_TEST_DESKTOP")
    if expected is not None:
      # No target yet is different from a locked desktop. Startup may take a
      # few seconds, but a missing process cannot be fixed by waiting for input.
      return True if _owns_window(api, verified_desktop(api, expected), pid) else None
    owner = wt.DWORD()
    hwnd = api.GetForegroundWindow()
    return bool(hwnd and api.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)) and owner.value and owner.value != pid)
  finally:
    api.CloseDesktop(desktop)


def wait_background(window, *, timeout=None, probe=background, changed=None, clock=time.monotonic, sleep=time.sleep):
  """Only wait before dispatch. Callers must resolve the target again after a pause."""
  ready = probe(window.pid)
  if ready:
    return False
  yielded = ready is False
  if changed and yielded:
    changed("yielded")
  # User time is outside the test budget. A caller may still set an explicit deadline.
  end = None if timeout is None else clock() + timeout
  since = None
  missing = None
  while end is None or clock() < end:
    sleep(.25)
    ready = probe(window.pid)
    if ready is None:
      missing = clock() if missing is None else missing
      if clock() - missing >= 30:
        raise InputTaken("No bound window on the capture desktop")
    else:
      missing = None
    if not ready:
      if changed and ready is False and not yielded:
        yielded = True
        changed("yielded")
      since = None
    elif since is None:
      since = clock()
    elif clock() - since >= 1:
      try:
        enabled = window.verify()["enabled"]
      except Exception as error:
        raise InputTaken("Window identity changed during takeover") from error
      if not enabled:
        raise InputTaken("Window or modal changed during takeover")
      if probe(window.pid):
        if changed and yielded:
          changed("testing")
        return True
      since = None
  raise InputTaken("User still owns the test window")


def check_background(window):
  # No waiting with stale coordinates or inside a partly submitted gesture.
  if not background(window.pid):
    raise InputTaken("Input ownership changed before dispatch")
