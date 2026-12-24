import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";

const tabs = ["Patient", "Analysis", "Report"];
const controls = ["ButtonControl", "TextControl", "RadioButtonControl", "TabItemControl"];
// A view selects a known, read-only analysis page. The worker never invokes a
// model-supplied button, keyboard sequence, URL or program.
const views = ["", "Cube", "Angiography", "ONH", "Retina Thickness", "GCL+IPL Thickness",
  "Comprehensive Glaucoma", "Thickness", "Advanced Segmentation", "Choroidal Vessels"];
const regions = ["CN", "USA"];
const label = /^[A-Za-z][A-Za-z0-9 ._()/%+&:-]{0,63}$/;
const scopeFile = /^(?:Source|Projects)\/[A-Za-z0-9_./ -]{1,180}\.(?:cpp|cc|h|hpp|ui|qml)$/i;
const inScope = file => typeof file === "string" && scopeFile.test(file) && !file.includes("..");
const packaging = /^Scripts\/(?:SetupVG[-\w]*\.iss|Jenkinsfile(?:\.[\w-]+)?|PackOneClick\.bat|Tests\/(?:BasicPackageResources\.Tests\.py|Package-CaptureSigning\.Tests\.ps1))$/;

// The PR file summary omits rename sources. A partial patch cannot rule out
// moving application code into the packaging tree.
export function packagingOnly({ files, patch, patchTruncated }) {
  return !patchTruncated && !/^rename from /m.test(patch) && files.length > 0 &&
    new Set(files.map(file => file.path)).size === files.length &&
    files.every(file => typeof file.path === "string" && packaging.test(file.path) &&
      file.previousPath === undefined && file.status !== "renamed");
}

const observation = {
  tab: { type: "string", enum: tabs },
  view: { type: "string", enum: views },
  expect: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["kind", "name", "enabled"],
    properties: { kind: { type: "string", enum: controls }, name: { type: "string" }, enabled: { type: "boolean" } },
  } },
};

export const caseSchema = {
  type: "object", additionalProperties: false, required: ["region", "cases", "smoke"],
  properties: {
    region: { type: "string", enum: regions },
    smoke: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["surface", "setup", "action", "expected"],
      properties: {
        surface: { type: "string", enum: ["Qt", "Web", "Qt+Web", "Component"] },
        setup: { type: "string" }, action: { type: "string" }, expected: { type: "string" },
      },
    } },
    cases: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["name", ...Object.keys(observation), "then"],
      properties: {
        name: { type: "string" }, ...observation,
        then: { type: "array", items: {
          type: "object", additionalProperties: false, required: Object.keys(observation), properties: observation,
        } },
      },
    } },
  },
};

// Planning text is for the local operator. Never interpret it as driver input.
export function smokeChecks(input) {
  const checks = [];
  if (!Array.isArray(input)) return checks;
  for (const row of input.slice(0, 3)) {
    if (!caseSchema.properties.smoke.items.properties.surface.enum.includes(row?.surface)) continue;
    const { surface, setup, action, expected } = row;
    if (![setup, action, expected].every(s => typeof s === "string" && s.trim() && s.length <= 180 &&
      !/[\u0000-\u001f<>@]|:\/\/|[a-z]:[\\/]|\d{7}|(?:password|token|密码)\s*[:=]/iu.test(s))) continue;
    checks.push({ surface, setup, action, expected });
  }
  return checks;
}

const idFor = (region, test) => canonicalJsonDigest({ region, ...test, name: test.scenario ?? test.tab });

function observationStep(test) {
  if (!test || !tabs.includes(test.tab) || !Array.isArray(test.expect) || !test.expect.length ||
      test.expect.length > 8 || (test.view !== undefined && !views.includes(test.view)) ||
      (test.view && test.tab !== "Analysis")) return null;
  if (test.expect.some(e => !controls.includes(e?.kind) || typeof e.name !== "string" || !label.test(e.name) ||
      typeof e.enabled !== "boolean")) return null;
  if (!test.expect.some(e => e.kind !== "TabItemControl" && e.name !== test.view &&
      !["Patient", "Analysis", "Report", "New"].includes(e.name))) return null;
  return { tab: test.tab, ...(test.view && { view: test.view }),
    expect: test.expect.map(({ kind, name, enabled }) => ({ kind, name, enabled })) };
}

function assertion(test) {
  const first = observationStep(test);
  if (!first || typeof test.name !== "string" || !/^[A-Za-z][A-Za-z0-9 ._-]{2,79}$/.test(test.name)) return null;
  const rest = test.then === undefined ? [] : test.then;
  if (!Array.isArray(rest) || rest.length > 5 || (rest.length && first.tab === "Patient")) return null;
  const steps = rest.map(observationStep);
  if (steps.some(step => !step || step.tab === "Patient")) return null;
  return { name: test.name, ...first, ...(first.tab !== "Patient" && { loadExam: true }),
    ...(steps.length && { then: steps }) };
}

function builtin(scenario, region) {
  return { scenario, region, name: scenario === "patient-search" ? "Patient search and capture match"
    : region === "USA" ? "FDA fixed Mesh comparison access" : "CN fixed Mesh comparison access" };
}

export function reusableCase(region, input, paths) {
  if (!regions.includes(region) || !input || !Array.isArray(paths)) return null;
  const test = input.scenario === "fixed-mesh" || input.scenario === "patient-search"
    ? builtin(input.scenario, region) : assertion(input);
  if (!test) return null;
  const files = [...new Set(paths.filter(inScope))].sort().slice(0, 24);
  if (!test.scenario && !files.length) return null;
  const id = idFor(region, test);
  return { id, region, test, files };
}

// Use the changed feature, never an old pass, to decide which checks to repeat.
export async function selectOctCases({ title = "", files, diff = "", previous = [], suggest, signal, driverOnly = false }) {
  const scope = files.filter(inScope);
  const propose = () => suggest?.({ title: title.slice(0, 400), files: files.slice(0, 60),
    diff: diff.slice(0, 18000), signal });
  if (driverOnly) {
    await propose();
    return [];
  }
  const features = [title, ...scope];
  const text = features.join("\n");
  const usa = /\b(FDA|USA)\b|美国版|美版/iu.test(text) || /\bisFDA\(|SV_BUILD_AREA_USA/.test(diff);
  const mesh = features.some(feature => /mesh|网格/iu.test(feature) &&
    /fixed|旧|固定|对比|比较|comparison|Change|AnalysisPageID/iu.test(feature));
  let region = usa ? "USA" : "CN";
  if (mesh) return [reusableCase(region, builtin("fixed-mesh", region), files)];
  const patient = /patient.*(?:search|filter|query|list)|(?:search|filter|query).*patient|患者.*(?:查找|搜索|筛选|列表)/iu.test(text);
  const matches = previous.filter(row => row.region === region && !row.test.scenario &&
    row.files.some(file => scope.includes(file))).slice(0, 12);
  // A single shared source file cannot cover an unrelated change.
  if (matches.length && !patient && scope.every(file => matches.some(row => row.files.includes(file)))) return matches;
  if (patient) return [reusableCase(region, builtin("patient-search", region), files), ...matches.slice(0, 11)];
  // A generated assertion needs a supported source path to bind it to the change.
  if (!suggest || !scope.length) return [];
  const proposed = await propose();
  if (!regions.includes(proposed?.region) || !Array.isArray(proposed.cases) ||
      !proposed.cases.length || proposed.cases.length > 6) return [];
  if (!usa) region = proposed.region;
  const tests = proposed.cases.map(assertion);
  if (tests.includes(null) || new Set(tests.map(test => test.name)).size !== tests.length) return [];
  const cases = tests.map(test => reusableCase(region, test, files));
  if (cases.includes(null) || new Set(cases.map(row => row.id)).size !== cases.length) return [];
  const extra = matches.filter(row => row.region === region &&
    !cases.some(entry => entry.id === row.id || entry.test.name === row.test.name));
  return [...cases, ...extra].slice(0, 12);
}
