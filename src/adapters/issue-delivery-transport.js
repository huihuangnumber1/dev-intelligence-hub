import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { issueDeliveryBranch, observeIssueReviews } from "../domain/issue-delivery.js";
import { validGitHubToken } from "../lib/github-credential-source.js";
import { PREFIX, environment, githubGitEnvironment } from "../lib/github-git.js";
import { BinaryExecFileRunner, GitObjectSnapshotter } from "./git-object-snapshotter.js";

const fail = code => { throw Object.assign(new Error(code), { code }); };
const oid = value => /^[a-f0-9]{40}$/.test(value) ? value : fail("ISSUE_GIT_OID_INVALID");
const same = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

// Use a private empty repository and index with the preflighted object store.
// No checkout, index, hooks or remotes from the developer's repository are used.
async function withGit({ config, settings, signal }, runner, operation) {
  const { gitCommand, workspaces } = config.codeExecutor;
  const { sourceRoot } = workspaces.find(entry => entry.id === settings.workspaceId);
  const boundary = await new GitObjectSnapshotter({ gitCommand }).preflight({ sourceRoot });
  const cwd = await mkdtemp(path.join(tmpdir(), "dih-issue-"));
  async function git(args, { input, token, optional = false } = {}) {
    signal?.throwIfAborted();
    const env = token ? githubGitEnvironment(gitCommand, token) : environment(gitCommand);
    if (args[0] !== "init") env.GIT_OBJECT_DIRECTORY = path.join(boundary.absoluteGitDir, "objects");
    const result = await runner.run({ command: gitCommand, cwd, args: [...PREFIX, ...args],
      env, input, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 });
    if (result.exitCode !== 0 && !optional) fail("ISSUE_GIT_FAILED");
    return result.exitCode === 0 ? result.stdout : null;
  }
  try {
    await git(["init", "--bare", "--template=", "--quiet", "."]);
    return await operation(git);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

export class IssueDeliveryTransport {
  constructor(credentialSource, request = fetch, gitRunner = new BinaryExecFileRunner()) {
    this.credentials = credentialSource;
    this.request = request;
    this.gitRunner = gitRunner;
  }

  async #remote(request, operation) {
    const { repository, settings, config } = request;
    const timeout = config.githubActions.timeoutMs ?? 60_000;
    const timer = AbortSignal.timeout(timeout);
    const signal = request.signal ? AbortSignal.any([timer, request.signal]) : timer;
    const lease = await this.credentials.acquire({ actorAccountId: settings.actor, signal, deadline: Date.now() + timeout });
    return lease.use(async token => {
      if (!validGitHubToken(token)) fail("ISSUE_GITHUB_CREDENTIAL_INVALID");
      const api = async (resource, data) => {
        if (data) await request.beforeWrite();
        const url = "https://api.github.com/" + (resource === "user" ? resource : "repos/" + repository + "/" + resource);
        const response = await this.request(url, { signal, redirect: "error",
          headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
          ...(data ? { method: "POST", body: JSON.stringify(data) } : {}) });
        if (!response.ok) fail("ISSUE_GITHUB_UNAVAILABLE");
        return response.json();
      };
      if (!same((await api("user")).login, settings.actor)) fail("ISSUE_GITHUB_ACTOR_CHANGED");
      return operation(api, token, "https://github.com/" + repository + ".git");
    });
  }

  async readBase(request) {
    return this.#remote(request, async (api, token, remote) => {
      const base = oid((await api("git/ref/heads/" + request.settings.baseBranch)).object.sha);
      return withGit(request, this.gitRunner, async git => {
        if (!(await git(["cat-file", "-e", base + "^{commit}"], { optional: true }))) {
          await git(["fetch", "--depth=1", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--", remote, base], { token });
        }
        return base;
      });
    });
  }

  async hasPackage(request, packageId) {
    return withGit(request, this.gitRunner, async git => {
      const commit = await git(["cat-file", "commit", oid(request.delivery.baseline.sourceOid)]);
      // The original host format ended the message with a bare package ID.
      const lines = commit.toString().trimEnd().split("\n");
      return lines.at(-1) === packageId || lines.includes("Change-package: " + packageId);
    });
  }

  async prepare(request) {
    const { manifest, packageReader, delivery, job } = request;
    const { sourceOid, baseOid } = delivery.baseline;
    return withGit(request, this.gitRunner, async git => {
      await git(["read-tree", oid(sourceOid)]);
      const updates = [];
      const { created, modified, deleted } = manifest.changes;
      for (const change of [...created, ...modified, ...deleted]) {
        const name = change.path;
        const prior = (await git(["--literal-pathspecs", "ls-tree", "-z", sourceOid, "--", name])).toString();
        if (change.beforeSha256) {
          if (!/^100(644|755) blob /.test(prior)) fail("ISSUE_SOURCE_CHANGED");
          const original = await git(["cat-file", "blob", sourceOid + ":" + name]);
          if (createHash("sha256").update(original).digest("hex") !== change.beforeSha256) fail("ISSUE_SOURCE_CHANGED");
        } else if (prior) fail("ISSUE_SOURCE_CHANGED");
        if (!change.blob) updates.push("0 " + "0".repeat(40) + "\t" + name);
        else {
          const input = await packageReader.readFile({ packageId: manifest.packageId, path: name });
          const blob = oid((await git(["hash-object", "-w", "--stdin"], { input })).toString().trim());
          updates.push((prior.slice(0, 6) || "100644") + " " + blob + "\t" + name);
        }
      }
      if (!updates.length) fail("ISSUE_EMPTY_CHANGE");
      await git(["update-index", "-z", "--index-info"], { input: Buffer.from(updates.join("\0") + "\0") });
      const tree = oid((await git(["write-tree"])).toString().trim());
      const author = "MyDashboard <mydashboard@users.noreply.github.com> " + Math.floor(Date.parse(job.createdAt) / 1000) + " +0000";
      // Keep post-test identifiers outside the tested tree. Editing a tracked
      // report to add its own package identity would invalidate that identity.
      const verification = [
        "Change-package: " + manifest.packageId,
        "Tested-workspace: " + manifest.workspace.workspaceRevision,
        ...manifest.passedProfiles.map(profile => "Passed-profile: " + profile.id + " " + profile.actionId),
      ].join("\n");
      const message = "tree " + tree + "\nparent " + sourceOid + "\nauthor " + author + "\ncommitter " + author +
        "\n\nfix: resolve " + job.subject.repository + "#" + job.subject.number + "\n\n" + verification + "\n";
      const candidate = oid((await git(["hash-object", "-t", "commit", "-w", "--stdin"],
        { input: Buffer.from(message) })).toString().trim());
      const diff = (await git(["diff", "--no-ext-diff", "--no-textconv", oid(baseOid), candidate, "--"])).toString();
      return { oid: candidate, diff, verification };
    });
  }

  async publish(request) {
    const { item, delivery, branch, settings, beforeWrite } = request;
    const headOid = oid(delivery.baseline.sourceOid);
    if (branch !== issueDeliveryBranch(item) || branch === settings.baseBranch) fail("ISSUE_BRANCH_INVALID");
    return this.#remote(request, async (api, token, remote) => {
      const owner = request.repository.split("/")[0];
      const matches = await api("pulls?state=all&head=" + encodeURIComponent(owner + ":" + branch));
      if (!Array.isArray(matches) || matches.length > 1) fail("ISSUE_PR_AMBIGUOUS");
      const pr = matches[0];
      if ((delivery.number && pr?.number !== delivery.number) ||
          (pr && (!this.#matches(request, pr) || ![headOid, delivery.headOid].includes(pr.head.sha)))) fail("ISSUE_PR_CHANGED");
      await withGit(request, this.gitRunner, async git => {
        const ref = "refs/heads/" + branch;
        const remoteLine = (await git(["ls-remote", "--refs", remote, ref], { token })).toString().trim();
        const observed = remoteLine ? oid(remoteLine.split("\t")[0]) : null;
        if (observed === headOid) return;
        if (observed !== delivery.headOid) fail("ISSUE_BRANCH_CHANGED");
        await git(["merge-base", "--is-ancestor", observed ?? delivery.baseline.baseOid, headOid]);
        await beforeWrite();
        await git(["push", "--no-follow-tags", "--force-with-lease=" + ref + ":" + (observed ?? ""),
          "--", remote, headOid + ":" + ref], { token });
      });
      const issue = item.event.subject.repository + "#" + item.event.subject.number;
      const current = pr ? await api("pulls/" + pr.number) : await api("pulls", {
        title: "Resolve " + issue, base: settings.baseBranch, head: branch,
        body: ["Refs " + issue, "", "QA", ...settings.requiredChecks.map(name => "- [ ] " + name)].join("\n"),
      });
      if (!this.#matches(request, current) || current.head.sha !== headOid) fail("ISSUE_PR_CHANGED");
      return { number: current.number, headOid };
    });
  }

  #matches(request, pr) {
    return pr.state === "open" && pr.draft === false && same(pr.user.login, request.settings.actor) &&
      pr.head.ref === request.branch && pr.base.ref === request.settings.baseBranch &&
      same(pr.head.repo?.full_name, request.repository) && same(pr.base.repo?.full_name, request.repository);
  }

  async observe(request) {
    const { delivery, settings } = request;
    return this.#remote(request, async api => {
      const resource = "pulls/" + delivery.number;
      const reviews = [];
      const seen = new Set();
      for (let page = 1; ; page++) {
        const rows = await api(resource + "/reviews?per_page=100&page=" + page);
        if (!Array.isArray(rows) || rows.length > 100) fail("ISSUE_REVIEWS_INCOMPLETE");
        for (const row of rows) {
          if (!Number.isSafeInteger(row?.id) || row.id < 1 || seen.has(row.id)) fail("ISSUE_REVIEWS_INCOMPLETE");
          seen.add(row.id);
          if (row.commit_id !== delivery.headOid || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(row.state)) continue;
          reviews.push({ id: String(row.id), author: row.user?.login, submittedAt: row.submitted_at,
            headOid: row.commit_id, state: row.state, body: row.body });
        }
        if (rows.length < 100) break;
      }
      // The provider may associate an older approval with the new Head.
      // Check the immutable commit before accepting a review or a QA verdict.
      let currentReviews = [];
      if (reviews.length) {
        const commit = await api("git/commits/" + oid(delivery.headOid));
        const committedAt = Date.parse(commit?.committer?.date);
        if (commit?.sha !== delivery.headOid || !Number.isFinite(committedAt)) fail("ISSUE_REVIEWS_INCOMPLETE");
        currentReviews = reviews.filter(review => Date.parse(review.submittedAt) >= committedAt);
      }
      const pr = await api(resource);
      if (!this.#matches(request, pr) || pr.head.sha !== delivery.headOid) fail("ISSUE_PR_CHANGED");
      const facts = { number: pr.number, state: pr.state, draft: pr.draft, headOid: pr.head.sha, author: pr.user.login,
        baseBranch: pr.base.ref, complete: true, reviews: currentReviews };
      const { next, requestReviewer } = observeIssueReviews(delivery, settings, facts);
      if (requestReviewer && !pr.requested_reviewers.some(user => same(user.login, requestReviewer))) {
        await api(resource + "/requested_reviewers", { reviewers: [requestReviewer] });
      }
      return next;
    });
  }
}
