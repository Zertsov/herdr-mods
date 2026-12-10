// GitHub data for the PRs panel: three `gh api graphql` searches (mine, review
// requested, merged in the last 7 days), PRs looked up by URL, stacks, and the
// status chip each row shows.

import { exec } from "herdr";

// The app's PATH usually has gh; Finder launches sometimes don't.
const GH = ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const DAY = 86400000;

const FIELDS = `number title url state isDraft isCrossRepository authorAssociation author { login } baseRefName headRefName headRefOid
  mergeable mergeStateStatus reviewDecision repository { nameWithOwner name owner { login } }
  statusCheckRollup { state } latestOpinionatedReviews(first: 20) { nodes { state author { login } } }`;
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
  // -F sends numbers typed (Int!); -f sends strings as they are.
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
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

const reviewers = (n, state) => (n.latestOpinionatedReviews?.nodes ?? [])
  .filter((r) => r?.state === state && r.author?.login && r.author.login !== n.author?.login).map((r) => r.author.login);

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
  // Each reviewer's latest approval or change request (the author's own left out).
  // reviewDecision is null where the base branch requires no reviews; these are not.
  approvedBy: reviewers(n, "APPROVED"),
  changesBy: reviewers(n, "CHANGES_REQUESTED"),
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
// The review verdict on an open PR, for the row's icon: "changes" when anyone's
// latest review asks for changes, else "approved" when anyone approved, else null.
// `more`: GitHub still requires another approval. Lists cached before these fields
// existed have no approvedBy/changesBy: reviewDecision alone decides there.
export function verdict(pr) {
  if (pr.state !== "OPEN") return null;
  const changes = pr.changesBy ?? [], approved = pr.approvedBy ?? [];
  if (pr.review === "CHANGES_REQUESTED" || changes.length) return { kind: "changes", by: changes, more: false };
  if (pr.review === "APPROVED" || approved.length) return { kind: "approved", by: approved, more: pr.review === "REVIEW_REQUIRED" };
  return null;
}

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

// ---- One PR in full: the panel's detail view, and merging from it ----

const DETAIL = `query($url: URI!, $n: Int!) { resource(url: $url) { ... on PullRequest {
  ${FIELDS}
  body additions deletions changedFiles isMergeQueueEnabled isInMergeQueue autoMergeRequest { enabledAt }
  repository { viewerDefaultMergeMethod viewerPermission }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
  reviews(last: 50) { nodes { author { login __typename } state body submittedAt url } }
  reviewThreads(first: 100) { nodes { isResolved isOutdated path line
    comments(first: 1) { totalCount nodes { author { login } body url createdAt } } } }
  comments(last: 20) { nodes { author { login __typename } body url createdAt } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name conclusion status detailsUrl isRequired(pullRequestNumber: $n) }
    ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $n) } } } } } } }
} } }`;

// A check's outcome: failed | pending | passed | skipped.
function checkState(c) {
  if (c.__typename === "StatusContext") {
    if (c.state === "SUCCESS") return "passed";
    return c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : "failed";
  }
  if (c.status !== "COMPLETED") return "pending";
  if (c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL") return "passed";
  return c.conclusion === "SKIPPED" ? "skipped" : "failed";
}

const isBot = (a) => a?.__typename === "Bot" || /\[bot\]$/.test(a?.login ?? "");
const VERDICT = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

// One entry per reviewer (not the PR's author: their thread replies count as
// reviews too), oldest first. State: their last approval, change request or
// dismissal, else "commented"; text and time: their latest review with text,
// else their latest. Built from all reviews because latestReviews drops a
// reviewer as soon as they are re-requested.
function perReviewer(nodes, author) {
  const by = new Map();
  for (const r of nodes) {
    const login = r.author?.login ?? "ghost";
    if (login === author) continue;
    const cur = by.get(login) ?? { author: login, bot: isBot(r.author), state: "COMMENTED", body: "", at: null, url: null };
    if (VERDICT.has(r.state)) cur.state = r.state;
    if (r.body?.trim() || !cur.body) Object.assign(cur, { body: r.body ?? "", at: r.submittedAt, url: r.url });
    by.delete(login);
    by.set(login, cur); // latest reviewer last
  }
  return [...by.values()];
}

// Everything the detail view shows about one PR, fetched fresh.
export async function fetchDetail(pr) {
  const n = (await graphql(DETAIL, { url: pr.url, n: pr.number })).resource;
  if (!n?.url) throw new Error("GitHub did not return the PR");
  const contexts = n.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const threads = n.reviewThreads.nodes;
  return {
    pr: toPr(n),
    body: n.body ?? "",
    additions: n.additions, deletions: n.deletions, files: n.changedFiles,
    queue: n.isMergeQueueEnabled, inQueue: n.isInMergeQueue, auto: Boolean(n.autoMergeRequest),
    method: n.repository.viewerDefaultMergeMethod, // MERGE | SQUASH | REBASE
    canMerge: ["WRITE", "MAINTAIN", "ADMIN"].includes(n.repository.viewerPermission),
    requested: n.reviewRequests.nodes.map((r) => r.requestedReviewer?.login ?? r.requestedReviewer?.name).filter(Boolean),
    reviews: perReviewer(n.reviews.nodes, n.author?.login),
    threads: threads.filter((t) => !t.isResolved).map((t) => {
      const c = t.comments.nodes[0];
      return { path: t.path, line: t.line, outdated: t.isOutdated, replies: t.comments.totalCount - 1, author: c?.author?.login ?? "ghost", body: c?.body ?? "", url: c?.url, at: c?.createdAt };
    }),
    resolved: threads.filter((t) => t.isResolved).length,
    comments: n.comments.nodes.map((c) => ({ author: c.author?.login ?? "ghost", bot: isBot(c.author), body: c.body ?? "", url: c.url, at: c.createdAt })),
    checks: contexts.map((c) => ({ name: c.name ?? c.context, state: checkState(c), required: Boolean(c.isRequired), url: c.detailsUrl ?? c.targetUrl ?? null })),
  };
}

// Merges exactly the commit the person saw (`sha`): GitHub refuses if the head
// moved. With a merge queue gh queues it (no method); otherwise the repo's default
// method. The branch stays: PRs stacked on it would close with it.
export async function merge(url, sha, { queue, method }) {
  const args = ["pr", "merge", url, "--match-head-commit", sha];
  if (!queue) args.push({ MERGE: "--merge", SQUASH: "--squash", REBASE: "--rebase" }[method] ?? "--merge");
  return (await gh(args, 120000)).trim();
}

// Asks `login` to review the PR again (GitHub's re-request: a reviewer who
// already reviewed gets a fresh request and a notification).
export async function requestReview(pr, login) {
  await gh(["api", "-X", "POST", `repos/${pr.repo}/pulls/${pr.number}/requested_reviewers`, "-f", `reviewers[]=${login}`]);
}

// Markdown as plain text for a narrow panel: no HTML comments, tags or images,
// links as their text, at most `max` characters.
export function plain(md, max = 400) {
  const s = String(md ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\r/g, "")
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, "") // rules: --- *** ___
    .replace(/^\s{0,3}#{1,6}\s+/gm, "") // heading marks
    .replace(/^\s*>\s?/gm, "") // quote marks
    .replace(/(\*\*|__)(.+?)\1/g, "$2") // bold
    .replace(/`([^`\n]+)`/g, "$1") // inline code
    .replace(/^```.*$/gm, "") // code fences
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}
