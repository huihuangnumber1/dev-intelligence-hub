import assert from "node:assert/strict";
import test from "node:test";
import { parseCompleteReviewDiff } from "../src/adapters/github-review-diff.js";

test("complete diff metadata includes text, rename, binary and mode-only changes", () => {
  const text = [
    "diff --git a/a.js b/a.js", "index a..b 100644", "--- a/a.js", "+++ b/a.js", "@@ -1,2 +1,3 @@", " same", "-old", "+new", "+extra",
    "diff --git a/old name.js b/new name.js", "similarity index 100%", "rename from old name.js", "rename to new name.js",
    'diff --git "a/\\344\\270\\255.png" "b/\\344\\270\\255.png"', 'index a..b 100644', 'Binary files "a/\\344\\270\\255.png" and "b/\\344\\270\\255.png" differ',
    "diff --git a/script.sh b/script.sh", "old mode 100644", "new mode 100755", "",
  ].join("\n");
  assert.deepEqual(parseCompleteReviewDiff(text), [
    { path: "a.js", status: "modified", additions: 2, deletions: 1 },
    { path: "new name.js", previousPath: "old name.js", status: "renamed", additions: 0, deletions: 0 },
    { path: "中.png", status: "modified", additions: 0, deletions: 0 },
    { path: "script.sh", status: "modified", additions: 0, deletions: 0 },
  ]);
});

test("new and deleted files preserve null-device identity and missing newline markers", () => {
  assert.deepEqual(parseCompleteReviewDiff([
    "diff --git a/new b/new", "new file mode 100644", "--- /dev/null", "+++ b/new", "@@ -0,0 +1 @@", "+new", "\\ No newline at end of file",
    "diff --git a/old b/old", "deleted file mode 100644", "--- a/old", "+++ /dev/null", "@@ -1 +0,0 @@", "-old", "",
  ].join("\n")), [
    { path: "new", status: "added", additions: 1, deletions: 0 },
    { path: "old", status: "removed", additions: 0, deletions: 1 },
  ]);
});

test("quoted rename paths preserve an initial Unicode BOM", () => {
  const diff = [
    'diff --git "a/\\357\\273\\277old" "b/\\357\\273\\277new"',
    "similarity index 100%", 'rename from "\\357\\273\\277old"', 'rename to "\\357\\273\\277new"', "",
  ].join("\n");
  assert.deepEqual(parseCompleteReviewDiff(diff), [
    { path: "\ufeffnew", previousPath: "\ufeffold", status: "renamed", additions: 0, deletions: 0 },
  ]);
});

test("truncated or inconsistent hunks cannot establish a complete file manifest", () => {
  const prefix = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-old\n+new\n";
  assert.throws(() => parseCompleteReviewDiff(prefix), { code: "PR_REVIEW_READ_DIFF_INCOMPLETE" });
  assert.throws(() => parseCompleteReviewDiff(prefix + "+extra\n+unexpected\n"), { code: "PR_REVIEW_READ_DIFF_INVALID" });
  const complete = prefix + "+extra\n";
  assert.throws(() => parseCompleteReviewDiff(complete + complete), { code: "PR_REVIEW_READ_DIFF_INVALID" });
  assert.throws(() => parseCompleteReviewDiff(complete.replace("+++ b/a", "+++ b/substituted")), { code: "PR_REVIEW_READ_DIFF_INVALID" });
  assert.throws(() => parseCompleteReviewDiff("diff --git a/a b/a\nindex a..b 100644\n"), { code: "PR_REVIEW_READ_DIFF_INCOMPLETE" });
  assert.throws(() => parseCompleteReviewDiff("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+partial"), { code: "PR_REVIEW_READ_DIFF_INCOMPLETE" });
  assert.throws(() => parseCompleteReviewDiff("diff --git a/a b/a\nnew file mode \n"), { code: "PR_REVIEW_READ_DIFF_INVALID" });
  assert.throws(() => parseCompleteReviewDiff("diff --git a/a b/a\nold mode 100644\nnew mode \n"), { code: "PR_REVIEW_READ_DIFF_INVALID" });
  assert.throws(() => parseCompleteReviewDiff("diff --git a/new b/new\nnew file mode 100644\n"), { code: "PR_REVIEW_READ_DIFF_INCOMPLETE" });
  assert.deepEqual(parseCompleteReviewDiff("diff --git a/new b/new\nnew file mode 100644\nindex 0000000..e69de29\n"), [
    { path: "new", status: "added", additions: 0, deletions: 0 },
  ]);
});
