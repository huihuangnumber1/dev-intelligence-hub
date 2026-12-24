"""Interpret ordered Qt observations. Repairs may change locators, never actions or assertions."""

VIEWS = {"Cube", "Angiography", "ONH", "Retina Thickness", "GCL+IPL Thickness",
         "Comprehensive Glaucoma", "Thickness", "Advanced Segmentation", "Choroidal Vessels"}


def steps_for(case):
  rest = case.get("then", [])
  if not isinstance(rest, list) or len(rest) > 5 or (rest and not case.get("loadExam")):
    raise ValueError("Invalid observation sequence")
  steps = [case, *rest]
  for index, step in enumerate(steps):
    if not isinstance(step, dict) or step.get("tab") not in ("Patient", "Analysis", "Report"):
      raise ValueError("Unknown tab")
    if index and (step["tab"] == "Patient" or set(step) - {"tab", "view", "expect"}):
      raise ValueError("Unexpected action after loading examination")
    if "view" in step and (step["tab"] != "Analysis" or step["view"] not in VIEWS or not case.get("loadExam")):
      raise ValueError("Unknown analysis view")
    expected = step.get("expect")
    if not isinstance(expected, list) or not 1 <= len(expected) <= 8 or not all(
        row["kind"] in {"ButtonControl", "TextControl", "RadioButtonControl", "TabItemControl"}
        and isinstance(row["name"], str) and row["name"] and type(row["enabled"]) is bool for row in expected):
      raise ValueError("Expected visible controls required")
  return steps


def repair_locators(expected, tree):
  # Qt may expose the shortcut marker instead of the painted button label.
  # A different text, duplicate, role or enabled state is not a locator repair.
  amended = []
  for row in expected:
    kind, name = row["kind"], row["name"]
    found = tree.get((kind, name), [])
    if not found and kind in ("ButtonControl", "RadioButtonControl") and "&" not in name:
      alternate = "&" + name
      found = tree.get((kind, alternate), [])
      amended.append({**row, "locator": alternate})
    else:
      amended.append(row)
    if len(found) != 1 or bool(found[0].IsEnabled) != row["enabled"]:
      return None
  return amended if amended != expected else None


def matches(expected, tree):
  for row in expected:
    kind, label = row["kind"], row["name"]
    if "locator" in row and tree.get((kind, label)):
      return False
    found = tree.get((kind, row.get("locator", label)), [])
    if len(found) != 1 or bool(found[0].IsEnabled) != row["enabled"]:
      return False
  return True


def execute_steps(case, navigate, observe, capture, save_patch):
  trace = []
  repaired = False
  for index, step in enumerate(steps_for(case)):
    navigate(step["tab"], step.get("view"))
    expected = step["expect"]
    tree = observe(step)
    passed = matches(expected, tree)
    result = {"tab": step["tab"], "view": step.get("view", "")}
    if not passed and not repaired:
      patch = repair_locators(expected, tree)
      if patch:
        save_patch(index, patch)
        repaired = result["repaired"] = True
        # Repeat just this readback on a new tree. Do not re-dispatch navigation.
        passed = matches(patch, observe(step))
    result.update(status="passed" if passed else "failed", screenshotSha256=capture())
    trace.append(result)
    if not passed:
      break
  return trace
