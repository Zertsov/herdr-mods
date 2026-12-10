// AI reviews: a detached worktree per PR under the configured `worktrees` folder,
// a Claude tab in the configured space, and records in shared "prs.reviews":
//   { [pr url]: { tab, terminal, trusted, author, space, head, at, dir, repo } }
// `author` (the PR's GitHub login) lets space-tree group review tabs by author.
// `repo` is the local clone the worktree belongs to (null when there is no clone
// and the review ran in `root`). Cleanup only ever deletes under `worktrees`.
//
// Where things live comes from mods/prs/config.json (git-ignored; see
// config.example.json), read on every use so edits apply at once:
//   space      the space review tabs open in (made if missing)
//   root       where a review starts when the PR's repo has no local clone
//   worktrees  the folder review worktrees go in, one per PR
//   clones     { "<github owner>": "<folder of clones named like the repo>" }
//   prompt     what the review agent is told; "{url}" becomes the PR's URL
// Paths may start with "~/". Without the file: space "Reviews", root home,
// worktrees ~/.cache/herdr-prs/reviews, no clones (reviews start in root),
// prompt "/code-review {url}".

import { exec, home, appHome, panes, readTextFile, run, shared, setShared, spaces } from "herdr";
import { notFound, trusted } from "./github.js";

export const KEY = "prs.reviews";
const CONFIG = `${appHome()}/mods/prs/config.json`;
// Trusted PRs (github.js trusted()) skip permission prompts like the person's
// own agents. Any other PR gets Claude that asks before commands and writes and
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

const expand = (p) => (p === "~" ? home() : p.startsWith("~/") ? `${home()}${p.slice(1)}` : p).replace(/\/+$/, "");

// The config, defaults filled in. A broken file is an error, not silent defaults:
// cleanup must never guess which folder it may delete in.
export async function config() {
  const text = await readTextFile(CONFIG);
  let c = {};
  if (text !== null) {
    try { c = JSON.parse(text); } catch (e) { throw new Error(`mods/prs/config.json: ${e?.message ?? e}`); }
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("mods/prs/config.json must be an object");
  }
  const worktrees = expand(String(c.worktrees ?? "~/.cache/herdr-prs/reviews"));
  // A worktree folder of "/" or home would let cleanup delete any top-level folder there.
  if (!worktrees.startsWith("/") || worktrees === home() || worktrees.split("/").filter(Boolean).length < 2)
    throw new Error(`mods/prs/config.json: worktrees must be an absolute folder two or more levels deep and not home, not ${worktrees}`);
  const clones = {};
  for (const [owner, dir] of Object.entries(c.clones ?? {})) clones[owner.toLowerCase()] = expand(String(dir));
  // One line: hc send presses enter after the paste, so a newline would send early.
  const prompt = String(c.prompt ?? "/code-review {url}").replace(/\s+/g, " ").trim();
  if (!prompt.includes("{url}")) throw new Error('mods/prs/config.json: prompt must contain "{url}"');
  return { space: String(c.space ?? "Reviews"), root: expand(String(c.root ?? "~")), worktrees, clones, prompt };
}

async function git(args, timeout = 60000) {
  const r = await exec("git", args, { timeout });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[2]} failed`).trim().split("\n").pop());
  return r.stdout.trim();
}

const exists = async (path) => (await exec("test", ["-e", path])).code === 0;

// The only folders cleanup may delete: one level under `worktrees`, nothing else.
export function assertReviewDir(dir, worktrees) {
  const ok = typeof dir === "string" && dir.startsWith(`${worktrees}/`)
    && !dir.slice(worktrees.length + 1).includes("/") && !dir.split("/").includes("..") && dir.length > worktrees.length + 1;
  if (!ok) throw new Error(`refusing to touch ${dir}: not under ${worktrees}`);
  return dir;
}

// GitHub <owner>/<name> -> <clones[owner]>/<name> when that clone exists.
async function localRepo(pr, cfg) {
  const base = cfg.clones[pr.owner.toLowerCase()];
  if (!base) return null;
  const dir = `${base}/${pr.repoName}`;
  return (await exists(`${dir}/.git`)) ? dir : null;
}

// A detached worktree at the PR's head (made, or moved there on a re-review).
// Returns { dir, repo, head }. Without a local clone: `root`, no worktree.
async function prepare(pr, step, cfg) {
  const repo = await localRepo(pr, cfg);
  if (!repo) return { dir: cfg.root, repo: null, head: pr.sha, made: false };
  const dir = assertReviewDir(`${cfg.worktrees}/${pr.repoName}-${pr.number}`, cfg.worktrees);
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
    await exec("mkdir", ["-p", cfg.worktrees]);
    await git(["-C", repo, "worktree", "add", "--quiet", "--detach", dir, head]);
  }
  return { dir, repo, head, made };
}

// The first of a herdr command line tool found: on PATH, else in ~/.local/bin.
async function tool(name, args) {
  for (const bin of [name, `${home()}/.local/bin/${name}`]) {
    try { return await exec(bin, args); } catch (e) { if (notFound(e)) continue; throw e; }
  }
  throw new Error(`${name} is not on PATH`);
}

// The Claude this module started for a review, still running in its terminal, or
// null (tab closed, Claude exited and only its shell is left, or an older record
// that did not save its terminal).
export function agentPane(rec) {
  if (!rec.terminal) return null;
  return panes().find((p) => p.tab === rec.tab && p.terminal === rec.terminal && (p.app === "claude-code" || p.program?.key === "claude")) ?? null;
}

// herdr-app do prints what it made ({ space, tab, terminal }); run() returns null.
async function herdr(command, args) {
  // Never retry after a start: a timeout may still have made the tab.
  const r = await tool("herdr-app", ["do", command, JSON.stringify(args)]);
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout || `${command} failed`).trim()); }
  if (r.code !== 0 || out.error) throw new Error(out.error ?? `${command} failed`);
  return out;
}

const task = (pr, cfg) => cfg.prompt.replaceAll("{url}", pr.url);

// Opens the review tab in the configured space (made if missing), in the background.
// `agent` overrides argv/task (a cheap model and harmless task for testing).
async function launch(pr, dir, cfg, agent = null) {
  const name = `#${pr.number} ${pr.repoName}`;
  const argv = agent?.argv ?? (trusted(pr) ? AGENT : AGENT_UNTRUSTED), prompt = agent?.task ?? task(pr, cfg);
  const space = spaces().find((s) => s.name === cfg.space && !s.machine);
  const made = space
    ? await herdr("tab.new", { space: space.id, name, folder: dir, argv, task: prompt, focus: false })
    : await herdr("space.new", { name: cfg.space, tab: name, folder: dir, argv, task: prompt, focus: false });
  if (!made.tab) throw new Error("the new tab's id did not come back");
  return { tab: made.tab, terminal: made.terminal ?? null, space: made.space ?? space?.id ?? null };
}

// A re-review whose Claude still runs in its tab goes to that Claude, so it keeps
// what it learned; otherwise a new tab opens.
export async function start(pr, step, agent) {
  const cfg = await config();
  const rec = records()[pr.url], old = rec ? tabOf(rec) : null;
  // Moving the worktree under a busy agent, or typing into its prompt, breaks its
  // review. Checked on the whole tab, whatever runs in it.
  if (old && (old.tab.status === "working" || old.tab.status === "blocked")) throw new Error("the review in its tab is not finished");
  // Reuse only the Claude started with the permissions this PR gets now: a PR that
  // lost trust since (author left the org) must not reach a Claude that skips prompts.
  const pane = rec && !agent?.argv && rec.trusted === trusted(pr) ? agentPane(rec) : null;
  // Any other old tab closes before the worktree moves, so no agent started with other
  // permissions is left beside the new head. The last tab of a space would close the
  // space: refuse instead.
  if (old && !pane) {
    if (old.space.tabs.length <= 1) throw new Error("close the old review tab first: it is the last tab of its space");
    run("tab.close", { id: rec.tab });
  }
  const { dir, repo, head, made } = await prepare(pr, step, cfg);
  if (pane && dir === rec.dir) {
    step("Sending to agent…");
    const r = await tool("hc", ["send", pane.terminal, agent?.task ?? task(pr, cfg)]);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc send failed").trim());
    save({ ...records(), [pr.url]: { ...rec, author: pr.author, head, at: Date.now() } });
    return;
  }
  step("Opening tab…");
  let opened;
  try {
    opened = await launch(pr, dir, cfg, agent);
  } catch (e) {
    // No record means cleanup would never find it: remove a worktree made just now.
    if (made) await removeWorktree({ repo, dir }, cfg).catch(() => {});
    throw e;
  }
  const { tab, terminal, space } = opened;
  save({ ...records(), [pr.url]: { tab, terminal, trusted: agent?.argv ? null : trusted(pr), author: pr.author, space, head, at: Date.now(), dir, repo } });
  // A reused agent whose worktree moved (config changed): the new tab replaces it.
  if (rec && rec.tab !== tab) closeTab(rec);
}

// Adds the author to records made before records saved it. `authors`: url -> login.
export function fillAuthors(authors) {
  const all = records();
  const missing = Object.keys(all).filter((u) => !all[u].author && authors.get(u));
  if (missing.length) save({ ...all, ...Object.fromEntries(missing.map((u) => [u, { ...all[u], author: authors.get(u) }])) });
}

// The live tab of a record, with its space, or null when it was closed.
export function tabOf(rec) {
  for (const s of spaces()) {
    const tab = s.tabs.find((t) => t.id === rec.tab);
    if (tab) return { space: s, tab };
  }
  return null;
}

async function removeWorktree(rec, cfg) {
  if (!rec.repo) return; // reviewed in `root`: nothing of ours to delete
  const dir = assertReviewDir(rec.dir, cfg.worktrees);
  if (await exists(dir)) await git(["-C", rec.repo, "worktree", "remove", "--force", dir]);
  await git(["-C", rec.repo, "worktree", "prune"]);
}

// Closes a finished review's tab before its folder is deleted. The last tab of
// a space is left open: closing it would close the whole space.
function closeTab(rec) {
  const live = tabOf(rec);
  if (live && live.space.tabs.length > 1) run("tab.close", { id: rec.tab });
}

// Drops records (and their worktrees, and for a merged or closed PR its tab) whose PR is merged or closed, and with
// `closedTabs` also those whose tab is gone. `known`: url -> state from the
// latest fetch. A PR the fetch saw open is kept; any other is asked of
// `gh pr view` before its worktree is deleted. Returns { removed, errors }.
export async function cleanup(known, prState, { closedTabs }) {
  const removed = [], errors = [];
  let cfg;
  try { cfg = await config(); } catch (e) { return { removed, errors: [e?.message ?? String(e)] }; }
  for (const [url, rec] of Object.entries(records())) {
    try {
      const state = known.get(url) === "OPEN" ? "OPEN" : await prState(url);
      const done = state === "MERGED" || state === "CLOSED";
      if (!done && !(closedTabs && !tabOf(rec))) continue;
      // A review started meanwhile replaced the record: leave the new one alone.
      if (records()[url]?.at !== rec.at) continue;
      if (done) closeTab(rec);
      await removeWorktree(rec, cfg);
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
