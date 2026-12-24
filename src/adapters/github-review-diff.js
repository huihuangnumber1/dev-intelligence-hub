import { createReviewSourceFailure as failure } from "../domain/review-source-failure.js";

function invalid() {
  throw failure("PR_REVIEW_READ_DIFF_INVALID");
}

function gitPath(value) {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"')) invalid();
  const bytes = [];
  for (let index = 1; index < value.length - 1; index += 1) {
    const character = value[index];
    if (character !== "\\") {
      const code = value.codePointAt(index);
      bytes.push(...Buffer.from(String.fromCodePoint(code)));
      if (code > 0xffff) index += 1;
      continue;
    }
    const escaped = value[++index];
    const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
    if (Object.hasOwn(simple, escaped)) bytes.push(simple[escaped]);
    else if (/^[0-7]$/.test(escaped ?? "")) {
      const octal = value.slice(index, index + 3);
      if (!/^[0-3][0-7]{2}$/.test(octal)) invalid();
      bytes.push(Number.parseInt(octal, 8));
      index += 2;
    } else invalid();
  }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes)); }
  catch { invalid(); }
}

function fileHeader(value, prefix) {
  const decoded = gitPath(value.endsWith("\t") ? value.slice(0, -1) : value);
  if (decoded === "/dev/null") return null;
  if (!decoded.startsWith(prefix)) invalid();
  return decoded.slice(prefix.length);
}

function sameHeaderPath(value) {
  // Mode-only and binary changes do not always have ---/+++ headers.
  // A same-path header has an unambiguous matching a/ and b/ suffix.
  if (value.startsWith('"')) {
    const tokens = value.match(/^((?:"(?:[^"\\]|\\.)*")) ((?:"(?:[^"\\]|\\.)*"))$/u);
    if (!tokens) invalid();
    const before = fileHeader(tokens[1], "a/");
    const after = fileHeader(tokens[2], "b/");
    if (before !== after) invalid();
    return after;
  }
  for (let split = value.indexOf(" b/"); split >= 0; split = value.indexOf(" b/", split + 1)) {
    const before = value.slice(0, split);
    const after = value.slice(split + 1);
    if (before.startsWith("a/") && before.slice(2) === after.slice(2)) return after.slice(2);
  }
  invalid();
}

function headerMatches(value, before, after) {
  for (let split = value.indexOf(" "); split >= 0; split = value.indexOf(" ", split + 1)) {
    try {
      if (fileHeader(value.slice(0, split), "a/") === before &&
          fileHeader(value.slice(split + 1), "b/") === after) return true;
    } catch { /* A space inside a filename is not its header separator. */ }
  }
  return false;
}

// GitHub caps both REST and GraphQL PR file listings at 3,000 entries. Its
// immutable comparison diff can still contain every file. Recover metadata only
// from a structurally complete diff, never from a partial filename listing.
export function parseCompleteReviewDiff(text) {
  if (typeof text !== "string" || !text.startsWith("diff --git ") || text.includes("\u0000")) invalid();
  if (!text.endsWith("\n")) throw failure("PR_REVIEW_READ_DIFF_INCOMPLETE");
  const files = [];
  let file = null;
  let hunk = null;
  const finishHunk = () => {
    if (hunk && (hunk.old !== 0 || hunk.new !== 0)) throw failure("PR_REVIEW_READ_DIFF_INCOMPLETE");
    hunk = null;
  };
  const finishFile = () => {
    if (!file) return;
    finishHunk();
    if (!file.hasHunk && !file.binary && !file.created && !file.deleted &&
        file.renameFrom === undefined && !(file.oldMode && file.newMode)) {
      throw failure("PR_REVIEW_READ_DIFF_INCOMPLETE");
    }
    if ((file.created || file.deleted) && !file.hasHunk && !file.binary && !file.hasIndex) {
      throw failure("PR_REVIEW_READ_DIFF_INCOMPLETE");
    }
    const previousPath = file.renameFrom ?? file.before;
    const targetPath = file.renameTo ?? file.after;
    const path = targetPath ?? previousPath ?? sameHeaderPath(file.header);
    if (!path || (file.before === undefined) !== (file.after === undefined) ||
        (file.renameFrom === undefined) !== (file.renameTo === undefined) ||
        (file.before !== undefined && file.before !== null && previousPath !== file.before) ||
        (file.after !== undefined && file.after !== null && targetPath !== file.after) ||
        (previousPath !== undefined && targetPath !== undefined &&
          !headerMatches(file.header, previousPath ?? targetPath, targetPath ?? previousPath))) invalid();
    const status = file.renameFrom !== undefined ? file.copy ? "copied" : "renamed"
      : file.before === null || file.created ? "added" : file.after === null || file.deleted ? "removed" : "modified";
    files.push({ path, status, additions: file.additions, deletions: file.deletions,
      ...(file.renameFrom === undefined ? {} : { previousPath }) });
  };
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("diff --git ")) {
      finishFile();
      file = { header: line.slice(11), additions: 0, deletions: 0 };
      continue;
    }
    if (!file) invalid();
    if (line.startsWith("@@ ")) {
      finishHunk();
      if (file.before === undefined || file.after === undefined) invalid();
      const match = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@[^\n]*$/u);
      if (!match) invalid();
      file.hasHunk = true;
      hunk = { old: Number(match[1] ?? 1), new: Number(match[2] ?? 1) };
      continue;
    }
    if (line === "\\ No newline at end of file") continue;
    if (hunk) {
      if (hunk.old === 0 && hunk.new === 0) finishHunk();
      else {
        if (line.startsWith("+")) { hunk.new -= 1; file.additions += 1; }
        else if (line.startsWith("-")) { hunk.old -= 1; file.deletions += 1; }
        else if (line.startsWith(" ")) { hunk.old -= 1; hunk.new -= 1; }
        else throw failure("PR_REVIEW_READ_DIFF_INCOMPLETE");
        if (hunk.old < 0 || hunk.new < 0) invalid();
        continue;
      }
    }
    if (line.startsWith("--- ")) file.before = fileHeader(line.slice(4), "a/");
    else if (line.startsWith("+++ ")) file.after = fileHeader(line.slice(4), "b/");
    else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      file.copy = line.startsWith("copy ");
      file.renameFrom = gitPath(line.slice(file.copy ? 10 : 12));
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) file.renameTo = gitPath(line.slice(line.startsWith("copy ") ? 8 : 10));
    else if (/^new file mode [0-7]{6}$/u.test(line)) file.created = true;
    else if (/^deleted file mode [0-7]{6}$/u.test(line)) file.deleted = true;
    else if (/^old mode [0-7]{6}$/u.test(line)) file.oldMode = true;
    else if (/^new mode [0-7]{6}$/u.test(line)) file.newMode = true;
    else if (/^index [a-f0-9]{1,64}\.\.[a-f0-9]{1,64}(?: [0-7]{6})?$/u.test(line)) file.hasIndex = true;
    else if (/^Binary files .* differ$/u.test(line)) file.binary = true;
    else if (line === "" && index === lines.length - 1) continue;
    else if (!/^(?:similarity|dissimilarity) index (?:100|[0-9]{1,2})%$/u.test(line)) invalid();
  }
  finishFile();
  if (new Set(files.map(file => file.path)).size !== files.length) invalid();
  return files;
}
