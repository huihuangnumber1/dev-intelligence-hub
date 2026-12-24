"""Checks shared by the local Qt skill and desktop runner."""
import hashlib
from pathlib import Path
import re
import sys


def database_ready(source, query):
  # The last migration is the version this build upgrades *to*. A later
  # schema needs separate compatibility evidence, not a blanket >= check.
  migrations = re.findall(rb'_upgradeMap\.insert\("(\d+\.\d+)"', source)
  if not migrations:
    return False
  target = max(migrations, key=lambda v: tuple(map(int, v.split(b"."))))
  version = query("SELECT DISTINCT Version FROM Version LIMIT 2")
  if version != target and (target, version) != (b"7.9", b"8.0"):
    return False
  # Resolve the columns used to open an exam, without reading any records.
  query("""SELECT p.ID, c.ID, c.CreateDateTime, c.SeriesInstanceUID, r.Description, e.Description
           FROM patient p JOIN capture c ON c.PatientID=p.ID
           JOIN protocol r ON c.ProtocolID=r.ID JOIN eye e ON c.EyeID=e.ID LIMIT 0""")
  return True


def check_upload_queue(cursor, ticket, phase, protect):
  """Compare this capture's queue with its own initial state, including edits at equal row counts."""
  if phase not in ("before", "after"):
    raise ValueError("Unknown capture phase")
  cursor.execute("SHOW CREATE TABLE dicomuploaditem")
  definition = cursor.fetchall()
  cursor.execute("SELECT * FROM dicomuploaditem ORDER BY ID")
  rows = cursor.fetchall()
  digest = hashlib.sha256(repr((definition, rows)).encode("utf8")).digest()
  if phase == "before":
    with ticket.open("xb") as stream:
      stream.write(protect(digest))
  if protect(ticket.read_bytes(), True) != digest:
    raise RuntimeError("Upload queue changed during capture")
  return len(rows)


def load_library(root):
  folder = Path(root) / "Artifacts/vangogh-quick-tests"
  script = folder / "ui_library.py"
  if not script.is_file() or script.resolve() != script:
    return None
  sys.path.insert(0, str(folder))
  try:
    import ui_library
    if Path(ui_library.__file__).resolve() != script:
      return None
    return ui_library
  finally:
    sys.path.pop(0)


class DesktopChecks:
  def __init__(self, library, directory, build, receipt):
    self.library, self.directory, self.build = library, directory, build
    self.entries = receipt["skillRuns"] = []

  def check(self, key, action, expect, perform, readback):
    """Do not replay input if the recorder fails after dispatch."""
    if not self.library:
      result = perform()
      if not readback(result) and not (isinstance(result, dict) and result.get("status") == "failed"):
        raise AssertionError("Desktop readback failed")
      return result
    feature = self.library.Feature(key, "Verified desktop build and bound window",
                                   action, expect, "Stop and inspect the private UI evidence")
    folder = self.directory / ("skill-%02d" % (len(self.entries) + 1))
    folder.mkdir()
    run = self.library.UiRun("dashboard", folder, self.build, "run-oct-ui.py")
    result = None

    def once():
      nonlocal result
      result = perform()
      return result

    try:
      with run:
        run.check(feature, once, lambda: readback(result))
    except AssertionError:
      # Keep a genuine negative business verdict for the repair loop.
      if not isinstance(result, dict) or result.get("status") != "failed":
        raise
    finally:
      self.entries.append(run.receipt or {"run": run.key, "outcome": "incomplete"})
    return result
