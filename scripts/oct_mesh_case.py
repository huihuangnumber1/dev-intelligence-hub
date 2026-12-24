"""Read an approved local sample and exercise CaptureTableView without desktop-wide input."""
from collections import defaultdict
from datetime import datetime
from pathlib import Path
import os
import re
import subprocess
import time

from cs_desktop import uia
from background_input import InputTaken, check_background, wait_background
from cs_desktop.qt_test_support import new_attempt, physical_coordinates, sha256
from oct_host import host, runtime_path

CAPTURE_ROOT = host["captureRoot"]
QUERY = """SELECT c.PatientID,DATE_FORMAT(c.CreateDateTime,'%Y-%m-%d_%H-%i-%s'),
                  p.Description,e.Description,c.SeriesInstanceUID
           FROM capture c JOIN protocol p ON c.ProtocolID=p.ID JOIN eye e ON c.EyeID=e.ID
           WHERE e.Description IN ('OD','OS')"""


class NeedsSample(Exception):
  """No unambiguous local record with an available capture."""


def samples(database, mesh=False):
  query = QUERY + (" AND LOWER(p.Description) LIKE '%mesh%'" if mesh else "") + " ORDER BY c.CreateDateTime DESC LIMIT 32"
  for line in database(query).decode("utf8").splitlines():
    patient, stamp, protocol, eye, series = line.split("\t")
    if (len(patient) < 4 or patient == "NULL" or Path(patient).name != patient or not protocol or protocol == "NULL"
        or eye not in ("OD", "OS")):
      continue
    try:
      created = datetime.strptime(stamp, "%Y-%m-%d_%H-%M-%S")
    except ValueError:
      continue
    folder = CAPTURE_ROOT / patient
    if not folder.is_dir() or folder.resolve() != folder:
      continue
    paths = [f for f in folder.rglob("*.encg") if f.resolve() == f and f.is_file() and f.stat().st_size > 0 and
             (stamp in str(f.relative_to(folder)) or series not in ("", "NULL") and series in str(f.relative_to(folder)))]
    if len(paths) >= (3 if mesh else 1):
      yield (patient, created, protocol, eye), paths


def available_sample(database):
  for sample, _ in samples(database):
    return sample
  raise NeedsSample()


def fixed_sample(plan, database, runtime, tools):
  if plan.get("protocolLocal") is True:
    generated = Path.cwd() / ".fastbuild/VanGogh-release-x64"
    if plan.get("region") == "USA":
      generated /= "usa"
    reader = generated / "dashboard-mesh/ReadMeshProtocol.exe"
  else:
    reader = tools / "Mesh" / plan["headOid"] / "ReadMeshProtocol.exe"
  if reader.resolve(strict=True) != reader or sha256(reader) != plan["protocolSha256"]:
    raise ValueError("Wrong protocol reader")
  records = list(samples(database, mesh=True))
  files = [(index, f) for index, (_, paths) in enumerate(records) for f in paths]
  if not files:
    raise NeedsSample()
  env = dict(os.environ, PATH=runtime_path(runtime, os.environ["PATH"]))
  result = subprocess.run([str(reader)], cwd=runtime, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                          input="\n".join(str(f) for _, f in files).encode("utf8"), timeout=90,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
  tags = re.findall(rb"protocol\[(\d+)\]=(fixed|adjustable|unknown)", result.stdout)
  if [int(i) for i, _ in tags] != list(range(len(files))):
    raise ValueError("Incomplete protocol classification")
  grouped = defaultdict(set)
  for (index, _), (_, kind) in zip(files, tags):
    if kind != b"unknown":
      grouped[index].add(kind)
  for index, kinds in grouped.items():
    if kinds == {b"fixed"}:
      return records[index][0]
  raise NeedsSample()


def click(window, parent, cell, double=False):
  state = window.verify()
  if not state["enabled"] or not all(c.ProcessId == window.pid and c.IsEnabled and not c.IsOffscreen for c in (parent, cell)):
    raise ValueError("Inactive target")
  with physical_coordinates() as user:
    r, p = cell.BoundingRectangle, parent.BoundingRectangle
    x, y = (r.left+r.right)//2, (r.top+r.bottom)//2
    left, top, right, bottom = state["client_rect"]
    if not (left <= x < right and top <= y < bottom and p.left <= x < p.right and p.top <= y < p.bottom and
            r.width() > 1 and r.height() > 1 and state == window.verify()):
      raise ValueError("Changed cell geometry")
    point = ((y-top) << 16) | (x-left)
    messages = [(0x201, 1), (0x202, 0)]
    if double:
      messages += [(0x203, 1), (0x202, 0)]
    for message, buttons in messages:
      check_background(window)
      if not user.PostMessageW(window.hwnd, message, buttons, point):
        raise ValueError("Window did not accept input")


def cells(table):
  return [c for c in table.GetChildren() if c.ControlTypeName == "DataItemControl" and not c.IsOffscreen]


def table_for(tables, label):
  matches = [t for t in tables if any(c.ControlTypeName == "HeaderControl" and c.Name == label for c in t.GetChildren())]
  if len(matches) > 1:
    raise ValueError("Ambiguous table")
  return matches[0] if matches else None


def capture_cell(table, stamp, protocol, eye):
  headers = {c.BoundingRectangle.left: c.Name for c in table.GetChildren()
             if c.ControlTypeName == "HeaderControl" and not c.IsOffscreen}
  rows = defaultdict(dict)
  for cell in cells(table):
    r = cell.BoundingRectangle
    rows[r.top][headers.get(r.left)] = cell
  expected = {"Time": stamp.strftime("%Y/%m/%d %H:%M:%S"), "Oculus": eye, "Protocol": protocol}
  matched = [row["Protocol"] for row in rows.values() if all(k in row and row[k].Name == v for k, v in expected.items())]
  if len(matched) > 1:
    raise ValueError("Ambiguous examination")
  return matched[0] if matched else None


def wait_for(read, timeout=12):
  end = time.monotonic() + timeout
  while time.monotonic() < end:
    time.sleep(.4)
    result = read()
    if result:
      return result
  raise TimeoutError("Expected Qt state not observed")


def match_exam(main, sample, controls, evidence, load=False):
  def wait_turn():
    return wait_background(main, changed=lambda state: (evidence / "stage.txt").write_text(state, encoding="ascii"))
  wait_turn()
  patient, stamp, protocol, eye = sample
  tree = controls(main)
  label, = [c for (kind, name), group in tree.items() if kind == "TextControl" and name.rstrip("*: ") == "Patient ID" for c in group]
  r = label.BoundingRectangle
  edit, = [c for c in tree["EditControl", ""] if r.right <= c.BoundingRectangle.left <= r.right+35
           and abs(c.BoundingRectangle.top-r.top) <= 5]
  if edit.ProcessId != main.pid or not edit.IsEnabled or edit.IsPassword or edit.IsOffscreen or not main.verify()["enabled"]:
    raise ValueError("Patient filter unavailable")
  value = edit.GetValuePattern().Value
  if value not in ("", patient):
    raise ValueError("Patient filter unavailable")
  check_background(main)
  if not value and not uia.set_value(edit, patient):
    raise ValueError("Filter unsupported")
  wait_for(lambda: edit.GetValuePattern().Value == patient)
  # Qt recreates both table providers when the query changes. Reacquire
  # them after each transition, including the final pre-double-click check.
  def locate(label, predicate):
    table = table_for(controls(main).get(("TableControl", ""), []), label)
    found = predicate(table) if table else None
    return (table, found) if found else None

  def match(table):
    ids = {h.BoundingRectangle.left for h in table.GetChildren() if h.ControlTypeName == "HeaderControl"
           and not h.IsOffscreen and h.Name.rstrip("*: ") in ("Patient ID", "ID")}
    matches = [c for c in cells(table) if c.Name == patient and (not ids or c.BoundingRectangle.left in ids)]
    if len(matches) > 1:
      raise ValueError("Ambiguous patient")
    return matches[0] if matches else None

  def exam():
    return locate("Protocol", lambda table: capture_cell(table, stamp, protocol, eye))

  try:
    patients, cell = wait_for(lambda: locate("Last Visit", match))
    if wait_turn():
      current = locate("Last Visit", match)
      if not current or edit.GetValuePattern().Value != patient:
        raise InputTaken("Selection changed while paused")
      patients, cell = current
    click(main, patients, cell)
    wait_for(exam)
  except TimeoutError:
    raise NeedsSample() from None
  resumed = wait_turn()
  before = main.capture(new_attempt(evidence, "matched"))
  if not locate("Last Visit", match) or edit.GetValuePattern().Value != patient:
    raise (InputTaken if resumed else ValueError)("Selection changed")
  current = exam()
  if not current:
    raise (InputTaken if resumed else ValueError)("Examination changed")
  if load:
    click(main, *current, double=True)
  return before["image_sha256"]


def check_mesh(main, sample, region, controls, evidence):
  matched = match_exam(main, sample, controls, evidence, load=True)

  def read_modes():
    if not main.verify()["enabled"]:
      return None
    tree = controls(main)
    values = {}
    for name in ("Single", "Change", "OU"):
      buttons = tree.get(("RadioButtonControl", name), [])
      if len(buttons) != 1:
        return None
      values[name] = bool(buttons[0].IsEnabled)
    return values if values["Single"] else None

  modes = wait_for(read_modes, 75)
  time.sleep(1)
  if modes != read_modes():
    raise ValueError("Unstable analysis page")
  passed = not modes["Change"] and not modes["OU"] if region == "USA" else modes["Change"]
  return {"status": "passed" if passed else "failed", "sample": "fixed-posterior-mesh",
          "region": region, "matchedSha256": matched, "modes": modes}
