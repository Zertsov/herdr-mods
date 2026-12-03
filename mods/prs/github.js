// GitHub data for the PRs panel: three `gh api graphql` searches (mine, review
// requested, merged in the last 7 days), PRs looked up by URL, stacks, and the
// status chip each row shows.

import { exec } from "herdr";

// The app's PATH usually has gh; Finder launches sometimes don't.
const GH = ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const DAY = 86400000;

const FIELDS = `number title url state isDraft isCrossRepository authorAssociation author { login } baseRefName headRefName headRefOid
  mergeable mergeStateStatus reviewDecision repository { nameWithOwner name owner { login } }
  statusCheckRollup { state }`;
const SEARCH = `query($q: String!) { search(query: $q, type: ISSUE, first: 50) {
  nodes { ... on PullRequest { ${FIELDS} } } } }`;

// exec rejects when a program can't start, and also on a timeout: only the
// first means "try the next path".
export const notFound = (e) => /not found|no such file|enoent|can't start|cannot start|failed to spawn/i.test(String(e?.message ?? e));

// Runs gh; throws a readable error when gh is missing or not logged in. A
// failed run's error carries its stdout (gh api graphql exits 1 on partial errors).
export async function gh(args, timeout = 60000) {
  for (const bin of GH) {
    let r;
    try { r = await exec(bin, args, { timeout }); } catch (e) { if (notFound(e)) continue; throw e; }
    if (r.code === 0) return r.stdout;
    const err = (r.stderr || r.stdout || "").trim();
    if (/auth login|not logged in|authentication/i.test(err)) throw new Error("gh is not logged in: run `gh auth login`");
    throw Object.assign(new Error(err.split("\n")[0] || `gh exited with ${r.code}`), { stdout: r.stdout });
  }
  throw new Error("gh is not installed (looked in PATH, /opt/homebrew/bin, /usr/local/bin)");
}

async function graphql(query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push("-f", `${k}=${v}`);
  let out;
  try { out = await gh(args); } catch (e) {
    // Partial data (one unreadable PR among several) still counts.
    try { if (JSON.parse(e.stdout).data) out = e.stdout; } catch {}
    if (out === undefined) throw e;
  }
  const body = JSON.parse(out);
  if (body.errors?.length && !body.data) throw new Error(body.errors[0].message);
  return body.data;
}

const toPr = (n) => ({
  url: n.url,
  number: n.number,
  title: n.title,
  state: n.state, // OPEN | CLOSED | MERGED
  draft: n.isDraft,
  author: n.author?.login ?? "ghost",
  base: n.baseRefName,
  head: n.headRefName,
  sha: n.headRefOid,
  mergeable: n.mergeable, // MERGEABLE | CONFLICTING | UNKNOWN
  mergeState: n.mergeStateStatus, // BEHIND | BLOCKED | CLEAN | DIRTY | DRAFT | HAS_HOOKS | UNKNOWN | UNSTABLE
  review: n.reviewDecision, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
  ci: n.statusCheckRollup?.state ?? null, // SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | null
  repo: n.repository.nameWithOwner,
  repoName: n.repository.name,
  owner: n.repository.owner.login,
  fork: n.isCrossRepository, // head branch lives in a fork: its name says nothing here
  association: n.authorAssociation, // OWNER | MEMBER | COLLABORATOR | CONTRIBUTOR | NONE | ...
});

// A PR whose code an agent may run with no permission prompts: a branch in the
// repo itself (not a fork), by an org member or owner. Anything else could plant
// instructions (CLAUDE.md, comments, .claude/ settings) for the review agent.
export const trusted = (pr) => !pr.fork && (pr.association === "MEMBER" || pr.association === "OWNER");

const search = async (q) => (await graphql(SEARCH, { q })).search.nodes.filter((n) => n?.url).map(toPr);

// { login, mine, review, merged }: the three lists, fetched in parallel.
export async function fetchLists() {
  const since = new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10);
  const [viewer, mine, review, merged] = await Promise.all([
    graphql("query { viewer { login } }"),
    search("is:pr is:open author:@me archived:false"),
    search("is:pr is:open review-requested:@me archived:false"),
    search(`is:pr is:merged author:@me merged:>=${since}`),
  ]);
  return { login: viewer.viewer.login, mine, review, merged };
}

// PRs by URL (reviews whose request went away once reviewed): one query, aliased.
export async function fetchByUrl(urls) {
  if (!urls.length) return [];
  const parts = urls.map((u, i) => `p${i}: resource(url: ${JSON.stringify(u)}) { ... on PullRequest { ${FIELDS} } }`);
  const data = await graphql(`query { ${parts.join("\n")} }`);
  return Object.values(data ?? {}).filter((n) => n?.url).map(toPr);
}

// The PR's state from `gh pr view`: the check before deleting a worktree.
export async function prState(url) {
  return JSON.parse(await gh(["pr", "view", url, "--json", "state"])).state;
}

// Commits on `to` since `from`: a number, or null when `from` is not an
// ancestor any more (force-pushed) or GitHub no longer has it.
export async function newCommits(repo, from, to) {
  try {
    const r = JSON.parse(await gh(["api", `repos/${repo}/compare/${from}...${to}`, "--jq", "{status: .status, ahead: .ahead_by}"]));
    return r.status === "ahead" || r.status === "identical" ? r.ahead : null;
  } catch {
    return null;
  }
}

// The filter box: digits (with or without "#") match PR numbers that start with
// them, so "249" finds #24914 and #24928; any other text matches the title, repo
// or author, case ignored. An empty query matches everything.
export function matches(pr, query) {
  const q = query.trim().toLowerCase().replace(/^#$/, ""); // a lone "#" is a number not typed yet
  if (!q) return true;
  const digits = q.match(/^#?(\d+)$/);
  if (digits) return String(pr.number).startsWith(digits[1]);
  return `${pr.title}\n${pr.repoName}\n${pr.author}`.toLowerCase().includes(q);
}

// Stacks: within one repo, PR A sits on PR B when A's base branch is B's head
// branch. Returns groups in first-seen order; each group lists its PRs bottom
// first (depth-first, so a branching stack keeps each branch together), with
// `depth` from the bottom. A lone PR is a group of one.
export function stacks(prs) {
  const byHead = new Map();
  for (const p of prs) {
    if (p.fork) continue; // a fork's "main" is not this repo's main
    const k = `${p.repo}\0${p.head}`, cur = byHead.get(k);
    // Two PRs from one branch (an old merged one, a new open one): the open one is the head.
    if (!cur || (cur.state !== "OPEN" && p.state === "OPEN") || (cur.state === p.state && p.number > cur.number)) byHead.set(k, p);
  }
  const parent = new Map(), children = new Map();
  for (const p of prs) {
    const under = byHead.get(`${p.repo}\0${p.base}`);
    if (!under || under === p) continue;
    parent.set(p, under);
    if (!children.has(under)) children.set(under, []);
    children.get(under).push(p);
  }
  const seen = new Set(), groups = [];
  const walk = (p, depth, out) => {
    if (seen.has(p)) return;
    seen.add(p);
    out.push({ pr: p, depth });
    for (const c of (children.get(p) ?? []).sort((a, b) => a.number - b.number)) walk(c, depth + 1, out);
  };
  for (const p of prs) {
    // Climb to the bottom; a cycle (A on B on A) stops where it repeats.
    let bottom = p;
    const climbed = new Set([p]);
    while (parent.has(bottom) && !climbed.has(parent.get(bottom))) { bottom = parent.get(bottom); climbed.add(bottom); }
    if (seen.has(bottom)) continue;
    const members = [];
    walk(bottom, 0, members);
    if (members.length) groups.push(members);
  }
  return groups;
}

// The one chip a row shows. First match wins:
//   merged > closed > draft > conflicts > CI failed > changes requested
//   > CI pending > mergeable > approved > review needed
// Conflicts and CI failures come first among open PRs because they block a merge
// whatever the reviews say; changes requested is a person's block and beats CI
// that has not finished. "mergeable" is GitHub's CLEAN (or HAS_HOOKS): every
// requirement met. "approved" is approved but still blocked (behind, missing
// checks). Everything else is waiting for a review.
export function chipKind(pr) {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.draft) return "draft";
  if (pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY") return "conflicts";
  if (pr.ci === "FAILURE" || pr.ci === "ERROR") return "ci_failed";
  if (pr.review === "CHANGES_REQUESTED") return "changes_requested";
  if (pr.ci === "PENDING" || pr.ci === "EXPECTED") return "ci_pending";
  if (pr.mergeState === "CLEAN" || pr.mergeState === "HAS_HOOKS") return "mergeable";
  if (pr.review === "APPROVED") return "approved";
  return "review_needed";
}
