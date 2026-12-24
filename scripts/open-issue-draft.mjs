// Local owner command. Share one already sealed revision for testing without
// requesting review, acknowledging tests, or advancing the delivery ledger.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { issueDeliveryBranch, issueDeliveryPolicy } from "../src/domain/issue-delivery.js";
import { PREFIX } from "../src/lib/github-git.js";

const [number, head, title, file] = process.argv.slice(2);
if (!/^[1-9][0-9]*$/.test(number) || !/^[a-f0-9]{40}$/.test(head) || !title || !file) {
  throw new Error("Expected Issue number, candidate SHA, title and body file");
}
const body = readFileSync(file, "utf8");
const response = await fetch("http://127.0.0.1:4173/api/configuration", { redirect: "error" });
if (!response.ok) throw new Error("Configuration unavailable");
const config = (await response.json()).runtimeEffective.configuration;
function current() {
  const items = JSON.parse(readFileSync("data/work-ledger-state.json", "utf8")).items.filter(row =>
    row.event?.subject?.number === Number(number) && row.issueDelivery && row.issueDelivery.baseline.sourceOid === head &&
    ["queued", "waiting_user", "waiting_external"].includes(row.status));
  if (items.length !== 1) throw new Error("No unique current candidate");
  return items[0];
}
const item = current();
const { baseline, number: pr } = item.issueDelivery;
const settings = issueDeliveryPolicy(config, item);
if (!settings?.canPublish || pr || baseline.policyDigest !== settings.policyDigest || head === baseline.baseOid ||
    !body.includes(item.event.subject.repository + "#" + number)) throw new Error("Not a publishable Issue draft");
const { repository, baseBranch, actor, workspaceId } = settings;
const branch = issueDeliveryBranch(item);
const remote = "https://github.com/" + repository + ".git";
const source = config.codeExecutor.workspaces.find(w => w.id === workspaceId).sourceRoot;
function run(command, args) {
  return execFileSync(command, args, { windowsHide: true, encoding: "utf8", timeout: 60000,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } }).trim();
}
const gh = (...args) => run(config.githubActions.ghCommand, args);
const git = (...args) => run(config.codeExecutor.gitCommand, ["-C", source, ...PREFIX, ...args]);
const api = path => JSON.parse(gh("api", "repos/" + repository + "/" + path));
const unchanged = () => {
  if (current().revision !== item.revision || readFileSync(file, "utf8") !== body) throw new Error("Candidate changed");
};
if (gh("api", "user", "--jq", ".login") !== actor || branch === baseBranch ||
    api("branches/" + encodeURIComponent(baseBranch)).commit.sha !== baseline.baseOid) throw new Error("Actor or base changed");
git("merge-base", "--is-ancestor", baseline.baseOid, head);
git("diff", "--check", baseline.baseOid, head, "--");
if (!git("diff", "--name-only", baseline.baseOid, head, "--")) throw new Error("Empty diff");
const matches = api("pulls?state=all&head=" + encodeURIComponent(repository.split("/")[0] + ":" + branch));
if (!Array.isArray(matches) || matches.length > 1) throw new Error("Ambiguous PR");
let pullNumber = matches[0]?.number;
if (!matches.length) {
  const ref = "refs/heads/" + branch;
  const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  const readHead = () => git(...auth, "ls-remote", "--refs", remote, ref).split("\t")[0];
  const prior = readHead();
  if (prior && prior !== head) throw new Error("Remote branch changed");
  if (!prior) {
    unchanged();
    git(...auth, "push", "--no-follow-tags", "--", remote, head + ":" + ref);
    console.log("Branch pushed", branch);
    if (readHead() !== head) throw new Error("Push unconfirmed");
  }
  unchanged();
  const url = gh("pr", "create", "--draft", "--repo", repository, "--head", branch, "--base", baseBranch,
    "--title", title, "--body-file", file);
  console.log(url);
  pullNumber = Number(url.split("/").at(-1));
}
if (!Number.isSafeInteger(pullNumber)) throw new Error("Unconfirmed PR number");
const result = api("pulls/" + pullNumber);
if (result.state !== "open" || !result.draft || result.user.login !== actor || result.head.sha !== head ||
    result.base.ref !== baseBranch || result.head.ref !== branch || result.head.repo.full_name !== repository ||
    result.title !== title || result.body.replaceAll("\r\n", "\n").trim() !== body.trim()) throw new Error("PR mismatch");
console.log("Verified", result.html_url, result.head.sha);
