// AI reviews: a detached worktree per PR under ~/git/mono/workspaces/reviews,
// a Claude tab in the "Reviews" space, and records in shared "prs.reviews":
//   { [pr url]: { tab, space, head, at, dir, repo } }
// `repo` is the local clone the worktree belongs to (null when there is no clone
// and the review ran in the mono root). Cleanup only ever deletes under REVIEWS.

import { exec, home, shared, setShared, spaces } from "herdr";
import { notFound, trusted } from "./github.js";

export const KEY = "prs.reviews";
export const MONO = `${home()}/git/mono`;
export const REVIEWS = `${MONO}/workspaces/reviews`;
const SPACE = "Reviews";
// Trusted PRs (github.js trusted()) skip permission prompts like Mitch's own
// Reviews tabs. Any other PR gets Claude that asks before commands and writes and
// ignores the checkout's own config: no project/local settings (their hooks and
// allow rules run code), no .mcp.json servers.
const AGENT = ["claude", "--dangerously-skip-permissions"];
const AGENT_UNTRUSTED = ["claude", "--permission-mode", "default", "--setting-sources", "user", "--strict-mcp-config"];
const FETCH_TIMEOUT = 300000;

export const records = () => {
  const r = shared(KEY);
  return r && typeof r === "object" && !Array.isArray(r) ? r : {};
};
const save = (next) => setShared(KEY, next);

async function git(args, timeout = 60000) {
  const r = await exec("git", args, { timeout });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[2]} failed`).trim().split("\n").pop());
  return r.stdout.trim();
}

const exists = async (path) => (await exec("test", ["-e", path])).code === 0;

// The only folders cleanup may delete: one level under REVIEWS, nothing else.
export function assertReviewDir(dir) {
  const ok = typeof dir === "string" && dir.startsWith(`${REVIEWS}/`)
    && !dir.slice(REVIEWS.length + 1).includes("/") && !dir.split("/").includes("..") && dir.length > REVIEWS.length + 1;
  if (!ok) throw new Error(`refusing to touch ${dir}: not under ${REVIEWS}`);
  return dir;
}

// GitHub clerk/<name> -> ~/git/mono/repos/<name> when that clone exists.
export async function localRepo(pr) {
  if (pr.owner !== "clerk") return null;
  const dir = `${MONO}/repos/${pr.repoName}`;
  return (await exists(`${dir}/.git`)) ? dir : null;
}

// A detached worktree at the PR's head (made, or moved there on a re-review).
// Returns { dir, repo, head }. Without a local clone: the mono root, no worktree.
export async function prepare(pr, step) {
  const repo = await localRepo(pr);
  if (!repo) return { dir: MONO, repo: null, head: pr.sha, made: false };
  const dir = assertReviewDir(`${REVIEWS}/${pr.repoName}-${pr.number}`);
  step("Fetching…");
  await git(["-C", repo, "fetch", "--quiet", "origin", `pull/${pr.number}/head`], FETCH_TIMEOUT);
  // GitHub's head can move between the list and the fetch: review what was fetched.
  const head = await git(["-C", repo, "rev-parse", "FETCH_HEAD^{commit}"]);
  const made = !(await exists(dir));
  if (!made) {
    step("Updating worktree…");
    // Worktrees share the clone's objects: the fetch above is enough.
    await git(["-C", dir, "checkout", "--quiet", "--detach", head]);
  } else {
    step("Adding worktree…");
    await exec("mkdir", ["-p", REVIEWS]);
    await git(["-C", repo, "worktree", "add", "--quiet", "--detach", dir, head]);
  }
  return { dir, repo, head, made };
}

// herdr-app do prints what it made ({ space, tab, terminal }); run() returns null.
async function herdr(command, args) {
  for (const bin of ["herdr-app", `${home()}/.local/bin/herdr-app`]) {
    let r;
    // Never retry after a start: a timeout may still have made the tab.
    try { r = await exec(bin, ["do", command, JSON.stringify(args)]); } catch (e) { if (notFound(e)) continue; throw e; }
    let out;
    try { out = JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout || `${command} failed`).trim()); }
    if (r.code !== 0 || out.error) throw new Error(out.error ?? `${command} failed`);
    return out;
  }
  throw new Error("herdr-app is not on PATH");
}

// Opens the review tab in the Reviews space (made if missing), in the background.
// `agent` overrides argv/task (a cheap model and harmless task for testing).
export async function launch(pr, dir, agent = null) {
  const name = `#${pr.number} ${pr.repoName}`;
  const argv = agent?.argv ?? (trusted(pr) ? AGENT : AGENT_UNTRUSTED), task = agent?.task ?? `/code-review ${pr.url}`;
  const space = spaces().find((s) => s.name === SPACE && !s.machine);
  const made = space
    ? await herdr("tab.new", { space: space.id, name, folder: dir, argv, task, focus: false })
    : await herdr("space.new", { name: SPACE, tab: name, folder: dir, argv, task, focus: false });
  if (!made.tab) throw new Error("the new tab's id did not come back");
  return { tab: made.tab, space: made.space ?? space?.id ?? null };
}

export async function start(pr, step, agent) {
  const { dir, repo, head, made } = await prepare(pr, step);
  step("Opening tab…");
  let opened;
  try {
    opened = await launch(pr, dir, agent);
  } catch (e) {
    // No record means cleanup would never find it: remove a worktree made just now.
    if (made) await removeWorktree({ repo, dir }).catch(() => {});
    throw e;
  }
  const { tab, space } = opened;
  save({ ...records(), [pr.url]: { tab, space, head, at: Date.now(), dir, repo } });
}

// The live tab of a record, with its space, or null when it was closed.
export function tabOf(rec) {
  for (const s of spaces()) {
    const tab = s.tabs.find((t) => t.id === rec.tab);
    if (tab) return { space: s, tab };
  }
  return null;
}

async function removeWorktree(rec) {
  if (!rec.repo) return; // reviewed in the mono root: nothing of ours to delete
  const dir = assertReviewDir(rec.dir);
  if (await exists(dir)) await git(["-C", rec.repo, "worktree", "remove", "--force", dir]);
  await git(["-C", rec.repo, "worktree", "prune"]);
}

// Drops records (and their worktrees) whose PR is merged or closed, and with
// `closedTabs` also those whose tab is gone. `known`: url -> state from the
// latest fetch. A PR the fetch saw open is kept; any other is asked of
// `gh pr view` before its worktree is deleted. Returns { removed, errors }.
export async function cleanup(known, prState, { closedTabs }) {
  const removed = [], errors = [];
  for (const [url, rec] of Object.entries(records())) {
    try {
      const state = known.get(url) === "OPEN" ? "OPEN" : await prState(url);
      const done = state === "MERGED" || state === "CLOSED";
      if (!done && !(closedTabs && !tabOf(rec))) continue;
      // A review started meanwhile replaced the record: leave the new one alone.
      if (records()[url]?.at !== rec.at) continue;
      await removeWorktree(rec);
      const next = { ...records() };
      delete next[url];
      save(next);
      removed.push(url);
    } catch (e) {
      errors.push(`${url}: ${e?.message ?? e}`);
    }
  }
  return { removed, errors };
}
