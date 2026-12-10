// PRs panel: my open PRs, PRs waiting for my review, and mine merged in the last
// 7 days, with stacks grouped and one status chip per PR. A row opens its detail
// view (detail.js: merge status, checks, reviews, threads, comments, and Merge on
// my own ready PRs); its arrow opens the PR on GitHub. "Start AI review" checks the PR out in a detached worktree and opens a
// Claude /code-review tab in the Reviews space (reviews.js); the row then follows
// that tab. Refreshes on mount, on the refresh button, and every 2 minutes.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { exec, run, theme, checking, shared, setShared } from "herdr";
import { fetchLists, fetchByUrl, fetchDetail, merge, requestReview, prState, newCommits, stacks, chipKind, verdict, trusted, matches } from "./github.js";
import { detailView, canMerge, mergeButton, mergeNote } from "./detail.js";
import { records, start, cleanup, tabOf, fillAuthors } from "./reviews.js";
import { icon, GITHUB, stateLook, chipLook, ago, message, stop } from "./look.js";

const EVERY = 2 * 60000;
// The last fetched lists, { data, at }, kept in shared state (which outlives the mod).
// Saving any file in this folder (config.json from Mod settings, say) reloads the mod;
// a reload shows these at once and refreshes behind them instead of starting empty.
const CACHE = "prs.cache";
const LISTS = ["mine", "review", "merged", "tracked"];

function cached() {
  const c = shared(CACHE), d = c?.data;
  const ok = d && typeof d === "object" && typeof d.login === "string" && LISTS.every((k) => Array.isArray(d[k])) && Number.isFinite(c.at);
  return ok ? c : null;
}
const SECTIONS = [
  ["mine", "Mine"],
  ["review", "Review requested"],
  ["tracked", "Reviewed · no longer requested"],
  ["merged", "Merged · last 7 days"],
];
// Sections of other people's PRs, shown under author headers.
const BY_AUTHOR = new Set(["review", "tracked"]);

export default class Prs extends View {
  init(_props, cx) {
    const c = cached();
    this.data = c?.data ?? null; // { login, mine, review, merged, tracked }
    this.error = null;
    this.loading = false;
    this.at = c?.at ?? null;
    this.busy = {}; // url -> progress text of a review being started
    this.failed = {}; // url -> why the last start failed
    this.moved = {}; // url -> { key: "old..new", n: new commits | null }
    this.note = null; // the footer's last cleanup result
    this.detail = null; // the PR the detail view shows: { pr, x (fetchDetail), error, loading }
    this.confirm = null; // url whose Merge button asks for a second click
    this.merging = {}; // url -> true while gh merges it
    this.mergeNote = {}; // url -> { ok, text }: what the last merge did
    this.showBots = false; // bot comments in the detail view
    this.requesting = {}; // "url\0login" -> true while a re-request runs
    this.requestNote = {}; // url -> the last re-request error
    // Folded sections by key, saved. Merged starts folded (an older "mergedOpen" carries over).
    try { this.folded = JSON.parse(localStorage.getItem("folded") ?? "null"); } catch { this.folded = null; }
    if (!this.folded || typeof this.folded !== "object") this.folded = { merged: localStorage.getItem("mergedOpen") !== "true" };
    // The org chip: "all", or one GitHub owner login. Saved.
    this.org = localStorage.getItem("org") || "all";
    this.query = "";
    this.search = InputState.new({ placeholder: "Filter: #number, title, repo, author" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(EVERY, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let ok = false;
      try {
        const lists = await fetchLists();
        const seen = new Set([...lists.mine, ...lists.review, ...lists.merged].map((p) => p.url));
        // Tracked reviews are extras: their failure must not hide the lists.
        const tracked = await fetchByUrl(Object.keys(records()).filter((u) => !seen.has(u))).catch(() => []);
        this.data = { ...lists, tracked };
        this.error = null;
        this.at = Date.now();
        setShared(CACHE, { data: this.data, at: this.at });
        ok = true;
      } catch (e) {
        this.error = message(e);
      } finally {
        this.loading = false;
        cx.notify();
      }
      if (!ok) return;
      fillAuthors(new Map(this.all().map((p) => [p.url, p.author])));
      await this.checkMoved();
      // Merged and closed PRs only (their review tabs close too); closed tabs wait for the Clean up button.
      const r = await this.tidy(false);
      if (r?.removed.length || r?.errors.length) this.note = this.summary(r, "Auto clean up");
      cx.notify();
    });
  }

  // Every fetched PR once (a PR in two lists keeps the first).
  all() {
    const d = this.data, out = new Map();
    if (!d) return [];
    for (const p of [...d.mine, ...d.review, ...d.tracked, ...d.merged]) if (!out.has(p.url)) out.set(p.url, p);
    return [...out.values()];
  }

  // A PR shows when it matches the filter box and the org chip.
  visible(pr) {
    return matches(pr, this.query) && (this.org === "all" || pr.owner.toLowerCase() === this.org.toLowerCase());
  }

  // [owner, count] for the org chips: every owner in the lists (so chips don't
  // jump while typing), counting open PRs that match the filter box. Your own
  // account first so personal PRs never sink below work ones, then by count,
  // then by name. A chosen org with no PRs left stays listed so it can be switched off.
  orgs() {
    const counts = new Map(), login = this.data?.login ?? "";
    for (const p of this.all()) counts.set(p.owner, (counts.get(p.owner) ?? 0) + (p.state === "OPEN" && matches(p, this.query) ? 1 : 0));
    if (this.org !== "all" && ![...counts.keys()].some((o) => o.toLowerCase() === this.org.toLowerCase())) counts.set(this.org, 0);
    return [...counts.entries()].sort(([a, n], [b, m]) =>
      (b === login) - (a === login) || m - n || a.localeCompare(b));
  }

  setOrg(org, cx) {
    this.org = org;
    localStorage.setItem("org", org);
    cx.notify();
  }

  // Stack groups per section. A stack goes to the section of its first open
  // member (mine before review before tracked), else Merged.
  grouped() {
    const d = this.data, where = new Map();
    for (const [key] of SECTIONS) for (const p of d[key]) if (!where.has(p.url)) where.set(p.url, key);
    const out = Object.fromEntries(SECTIONS.map(([key]) => [key, []]));
    for (const g of stacks(this.all())) {
      const open = g.filter((m) => m.pr.state === "OPEN").map((m) => where.get(m.pr.url));
      const key = g.length === 1 ? where.get(g[0].pr.url) : (["mine", "review", "tracked"].find((k) => open.includes(k)) ?? "merged");
      out[key].push(g);
    }
    return out;
  }

  async checkMoved() {
    const recs = records();
    for (const pr of this.all()) {
      const rec = recs[pr.url];
      if (!rec || rec.head === pr.sha) continue;
      const key = `${rec.head}..${pr.sha}`;
      if (this.moved[pr.url]?.key === key) continue;
      const n = await newCommits(pr.repo, rec.head, pr.sha);
      // A failed compare shows "head moved" and is asked again next refresh.
      this.moved[pr.url] = { key: n === null ? null : key, n };
    }
  }

  async tidy(closedTabs) {
    if (this.cleaning || Object.keys(this.busy).length) return null;
    this.cleaning = true;
    try {
      return await cleanup(new Map(this.all().map((p) => [p.url, p.state])), prState, { closedTabs });
    } finally {
      this.cleaning = false;
    }
  }

  summary(r, what) {
    const n = r.removed.length;
    const head = `${what}: removed ${n} review${n === 1 ? "" : "s"}`;
    return r.errors.length ? `${head}, ${r.errors.length} failed: ${r.errors[0]}` : head;
  }

  openDetail(pr, cx) {
    this.detail = { pr, x: null, error: null, loading: false };
    this.loadDetail(pr, cx);
  }

  closeDetail(cx) {
    this.detail = null;
    cx.notify();
  }

  loadDetail(pr, cx) {
    const d = this.detail;
    if (!d || d.pr.url !== pr.url || d.loading) return;
    d.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const x = await fetchDetail(pr);
        d.x = x;
        d.error = null;
      } catch (e) {
        d.error = message(e);
      } finally {
        d.loading = false;
        cx.notify();
      }
    });
  }

  reRequest(pr, login, cx) {
    const key = `${pr.url}\0${login}`;
    if (this.requesting[key]) return;
    this.requesting[key] = true;
    delete this.requestNote[pr.url];
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await requestReview(pr, login);
      } catch (e) {
        this.requestNote[pr.url] = `Re-request of ${login} failed: ${message(e)}`;
      } finally {
        delete this.requesting[key];
        cx.notify();
        if (this.detail?.pr.url === pr.url) this.loadDetail(this.detail.pr, cx);
      }
    });
  }

  // First click arms the button for 5 seconds; the second merges. Before merging,
  // GitHub is asked again: the head must still be the commit the person saw, and
  // the PR must still be ready.
  askMerge(pr, cx) {
    if (this.merging[pr.url]) return;
    if (this.confirm !== pr.url) {
      this.confirm = pr.url;
      delete this.mergeNote[pr.url];
      cx.timer.after(5000, (cx) => { if (this.confirm === pr.url) { this.confirm = null; cx.notify(); } });
      cx.notify();
      return;
    }
    this.confirm = null;
    this.merging[pr.url] = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const fresh = await fetchDetail(pr);
        if (fresh.pr.sha !== pr.sha) throw new Error("new commits since you looked: refresh and check again");
        if (!canMerge(fresh.pr, this.data?.login, fresh)) throw new Error(`not ready any more (${String(fresh.pr.mergeState).toLowerCase()})`);
        await merge(pr.url, pr.sha, fresh);
        this.mergeNote[pr.url] = { ok: true, text: fresh.queue ? "Added to the merge queue" : "Merged" };
      } catch (e) {
        this.mergeNote[pr.url] = { ok: false, text: `Merge failed: ${message(e)}` };
      } finally {
        delete this.merging[pr.url];
        cx.notify();
        this.refresh(cx);
        if (this.detail?.pr.url === pr.url) this.loadDetail(this.detail.pr, cx);
      }
    });
  }

  cleanUp(cx) {
    this.note = "Cleaning up…";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.tidy(true);
      this.note = r ? this.summary(r, "Clean up") : "Busy: a review is starting or a clean up is running";
      cx.notify();
    });
  }

  review(pr, cx) {
    if (this.busy[pr.url]) return;
    if (this.cleaning) { this.failed[pr.url] = "A clean up is running: try again in a moment"; cx.notify(); return; }
    this.busy[pr.url] = "Starting…";
    delete this.failed[pr.url];
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await start(pr, (step) => { this.busy[pr.url] = step; cx.notify(); });
        delete this.moved[pr.url];
      } catch (e) {
        this.failed[pr.url] = message(e);
      } finally {
        delete this.busy[pr.url];
        cx.notify();
      }
    });
  }

  // "reviewing…" / "reviewed @sha", new commits since, and a jump to the tab.
  indicator(pr, rec, t) {
    const live = tabOf(rec), status = live?.tab.status ?? null;
    const moved = this.moved[pr.url];
    const since = rec.head === pr.sha ? null : moved?.n ? `${moved.n} new commit${moved.n === 1 ? "" : "s"}` : "head moved";
    return h_flex().h(18).gap(6).items_center().text_size(11).text_color(t.muted)
      .when(status === "working", (el) => el
        .child(svg(icon("spinner")).size(11).flex_none().text_color(t.working).spin(900))
        .child(div().text_color(t.working).child("reviewing…")))
      .when(status === "blocked", (el) => el.child(div().size(6).rounded(3).bg(t.blocked)).child(div().text_color(t.blocked).child("review needs you")))
      .when(status !== "working" && status !== "blocked", (el) => el.child(`reviewed @${rec.head.slice(0, 7)}`))
      .when(Boolean(since), (el) => el.child(div().text_color(t.blocked).child(`· ${since}`)))
      .when(!live, (el) => el.child(div().text_color(t.dim).child("· tab closed")))
      .when(Boolean(live), (el) => el.child(h_flex().id(`jump-${pr.url}`).gap(2).items_center().px(4).rounded(4).cursor_pointer()
        .text_color(t.accent).hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("space.select", { id: live.space.id });
          run("tab.select", { id: rec.tab });
        })
        .child("open tab").child(svg(icon("arrow-up-right")).size(10))));
  }

  // A check (approved) or a changes icon beside the chip, unless the chip says it already.
  verdictIcon(pr, kind, t) {
    const v = verdict(pr);
    if (!v || kind === "approved" || (v.kind === "changes" && kind === "changes_requested")) return null;
    const approved = v.kind === "approved";
    const who = v.by.length ? ` by ${v.by.join(", ")}` : "";
    const tip = approved ? `Approved${who}${v.more ? " · more approvals required" : ""}` : `Changes requested${who}`;
    return div().id(`verdict-${pr.url}`).flex_none().flex().items_center().tooltip(tip)
      .child(svg(icon(approved ? "check" : "changes")).size(12).text_color(approved ? GITHUB.open : t.blocked));
  }

  row(pr, t, login, faded = false) {
    const look = stateLook(pr), kind = chipKind(pr), chip = chipLook(kind, t);
    const mark = this.verdictIcon(pr, kind, t);
    const rec = records()[pr.url], busy = this.busy[pr.url], failed = this.failed[pr.url];
    const others = pr.author !== login && pr.state === "OPEN";
    // A review still working, or waiting on the person, is not offered again.
    const status = rec ? tabOf(rec)?.tab.status : null;
    const again = rec && (rec.head !== pr.sha || !tabOf(rec)) && status !== "working" && status !== "blocked";
    const detail = `mergeable ${pr.mergeable} · merge state ${pr.mergeState} · checks ${pr.ci ?? "none"} · review ${pr.review ?? "none"}`;
    return h_flex().id(`row-${pr.url}`).w_full().when(faded, (el) => el.opacity(0.4)).px(8).py(5).gap(8).items_start().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((e, cx) => (e.modifiers.platform ? exec("open", [pr.url]) : this.openDetail(pr, cx)))
      .child(svg(icon(look.icon)).size(15).mt(2).flex_none().text_color(look.color))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().min_w(0).gap(5)
          .child(div().flex_none().text_color(t.dim).child(`#${pr.number}`))
          .child(div().flex_1().min_w(0).truncate().child(pr.title))
          .child(div().id(`gh-${pr.url}`).flex_none().p(3).rounded(4).text_color(t.muted).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open on GitHub (or ⌘-click the row)")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [pr.url]); })
            .child(svg(icon("arrow-up-right")).size(13))))
        .child(h_flex().h(20).gap(6).items_center().text_size(11).text_color(t.muted)
          .child(div().min_w(0).truncate().child(pr.repoName))
          .child(div().flex_none().text_color(t.dim).child("·"))
          .child(div().flex_none().child(pr.author))
          .child(div().id(`chip-${pr.url}`).flex_none().px(6).h(17).flex().items_center().rounded(9).border_1()
            .border_color(chip.color).text_color(chip.color).text_size(10.5).tooltip(detail).child(chip.label))
          .when(Boolean(mark), (el) => el.child(mark))
          .child(div().flex_1())
          .when(Boolean(busy), (el) => el.child(h_flex().flex_none().gap(4).items_center()
            .child(svg(icon("spinner")).size(11).text_color(t.working).spin(900)).child(busy)))
          .when(others && !trusted(pr), (el) => el.child(div().id(`untrusted-${pr.url}`).flex_none().text_size(10.5).text_color(t.dim)
            .tooltip(`${pr.fork ? "From a fork" : `Author is ${String(pr.association ?? "unknown").toLowerCase()}`}: the review agent asks before commands and writes`)
            .child("untrusted")))
          .when(!busy && canMerge(pr, login), (el) => el.child(mergeButton(this, t, pr, null, `merge-${pr.url}`)))
          .when(!busy && others && (!rec || again), (el) => el.child(div().id(`review-${pr.url}`).flex_none().h(20).px(8).flex().items_center()
            .rounded(6).bg(t.solid).text_color(t.solid_foreground).text_size(11)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.review(pr, cx); })
            .child(rec ? "Re-review" : "Start AI review"))))
        .when(Boolean(rec), (el) => el.child(this.indicator(pr, rec, t)))
        .when(Boolean(this.mergeNote[pr.url]), (el) => el.child(mergeNote(this, t, pr)))
        .when(Boolean(failed), (el) => el.child(div().id(`err-${pr.url}`).text_size(11).text_color(GITHUB.closed).truncate()
          .tooltip(failed ?? "").child(`Review failed: ${failed}`))));
  }

  group(members, t, login) {
    if (members.length === 1) return this.row(members[0].pr, t, login);
    const bottom = members[0].pr;
    return h_flex().id(`stack-${bottom.url}`).w_full().my(3).items_stretch()
      .child(div().w(6).ml(4).flex_none().border_l(2).border_t(2).border_b(2).border_color(t.input).rounded_l(4))
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().h(18).px(8).gap(6).items_center().text_size(10.5).text_color(t.dim)
          .child(`stack (${members.length})`).child(`· ${bottom.repoName}`).child(`· on ${bottom.base}`))
        // A filter keeps the whole stack for context and fades the PRs it did not match.
        .children(members.map((m) => this.row(m.pr, t, login, !this.visible(m.pr)))));
  }

  section(key, title, all, t, login) {
    const filtering = Boolean(this.query.trim()) || this.org !== "all";
    const groups = all.filter((g) => g.some((m) => this.visible(m.pr)));
    const count = groups.reduce((n, g) => n + g.filter((m) => this.visible(m.pr)).length, 0);
    if ((key === "tracked" || filtering) && !count) return null;
    // Typing in the filter box opens every section so its matches show; the saved folds stay.
    const open = Boolean(this.query.trim()) || !this.folded[key];
    // With every org shown and more than one in this section, PRs sit under org headers.
    const byOrg = new Map();
    for (const g of groups) {
      const owner = g[0].pr.owner;
      if (!byOrg.has(owner)) byOrg.set(owner, []);
      byOrg.get(owner).push(g);
    }
    const split = this.org === "all" && byOrg.size > 1;
    const order = this.orgs().map(([o]) => o).filter((o) => byOrg.has(o));
    return v_flex().w_full()
      .child(h_flex().id(`sec-${key}`).h(32).mt(6).px(6).gap(6).items_center().rounded(6).cursor_pointer()
        .text_size(13).font_semibold().text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.folded = { ...this.folded, [key]: !this.folded[key] };
          localStorage.setItem("folded", JSON.stringify(this.folded));
          cx.notify();
        })
        .child(svg(icon(open ? "chevron-down" : "chevron-right")).size(14).text_color(t.muted))
        .child(title)
        .child(div().px(6).rounded(4).bg(t.raised).text_size(11).font_normal().text_color(t.dim).child(String(count))))
      .when(open && !count, (el) => el.child(div().px(10).py(4).text_size(12).text_color(t.dim).child("None")))
      .when(open && !split, (el) => el.children(this.list(key, "all", groups, t, login)))
      .when(open && split, (el) => el.children(order.map((owner) => v_flex().w_full()
        .child(h_flex().h(22).mt(2).px(10).gap(6).items_center().text_size(11).text_color(t.muted)
          .child(owner === login ? `${owner} (you)` : owner)
          .child(div().text_color(t.dim).child(String(byOrg.get(owner).reduce((n, g) => n + g.filter((m) => this.visible(m.pr)).length, 0)))))
        .children(this.list(key, owner, byOrg.get(owner), t, login)))));
  }

  // A section's stacks for one org (or the whole section). In sections of other
  // people's PRs they sit under folding author headers, A-Z; a stack goes under the
  // author of its first PR the filter shows.
  list(key, scope, groups, t, login) {
    if (!BY_AUTHOR.has(key)) return groups.map((g) => this.group(g, t, login));
    const byAuthor = new Map();
    for (const g of groups) {
      const author = (g.find((m) => this.visible(m.pr)) ?? g[0]).pr.author;
      if (!byAuthor.has(author)) byAuthor.set(author, []);
      byAuthor.get(author).push(g);
    }
    const names = [...byAuthor.keys()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    return names.map((author) => {
      const fold = `author:${key}:${scope}:${author}`;
      const open = Boolean(this.query.trim()) || !this.folded[fold];
      const shown = byAuthor.get(author);
      const n = shown.reduce((c, g) => c + g.filter((m) => this.visible(m.pr)).length, 0);
      return v_flex().w_full()
        .child(h_flex().id(`au-${fold}`).h(24).mt(1).pl(12).pr(6).gap(5).items_center().rounded(6).cursor_pointer()
          .text_size(12).font_medium().text_color(t.foreground).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.folded = { ...this.folded, [fold]: !this.folded[fold] };
            localStorage.setItem("folded", JSON.stringify(this.folded));
            cx.notify();
          })
          .child(svg(icon(open ? "chevron-down" : "chevron-right")).size(11).text_color(t.dim))
          .child(author === login ? `${author} (you)` : author)
          .child(div().text_size(11).font_normal().text_color(t.dim).child(String(n))))
        .when(open, (el) => el.child(v_flex().w_full().pl(10).children(shown.map((g) => this.group(g, t, login)))));
    });
  }

  render(cx) {
    const t = theme(), d = this.data;
    if (this.detail) {
      return v_flex().id("prs").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
        .text_color(t.foreground).text_size(13).children(detailView(this, t, d?.login));
    }
    const groups = d ? this.grouped() : null;
    const tracked = Object.keys(records()).length;
    const body = !d
      ? [div().p(12).text_size(12).text_color(this.error ? GITHUB.closed : t.dim)
          .child(this.error ? `Could not load pull requests: ${this.error}` : "Loading pull requests…")]
      : [
          ...(this.error ? [div().id("refresh-error").mx(8).my(4).text_size(11).text_color(GITHUB.closed).truncate()
            .tooltip(this.error).child(`Refresh failed: ${this.error}`)] : []),
          ...SECTIONS.map(([key, title]) => this.section(key, title, groups[key], t, d.login)).filter(Boolean),
        ];
    if (d && (this.query.trim() || this.org !== "all") && !SECTIONS.some(([key]) => groups[key].some((g) => g.some((m) => this.visible(m.pr)))))
      body.push(div().px(10).py(8).text_size(12).text_color(t.dim)
        .child(this.query.trim() ? `No PRs match "${this.query.trim()}"` : `No PRs in ${this.org}`));
    const orgs = d ? this.orgs() : [];
    const chip = (id, label, n, on, pick) => h_flex().id(`org-${id}`).flex_none().h(22).px(8).gap(5).items_center().rounded(11)
      .border_1().border_color(on ? t.accent : t.border).text_size(11).text_color(on ? t.foreground : t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(pick)
      .child(label).when(n !== null, (el) => el.child(div().text_color(t.dim).child(String(n))));
    return v_flex().id("prs").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("PRs"))
        .when(Boolean(d), (el) => el.child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted)
          .child(`${d.mine.length} mine · ${d.review.length} to review`)))
        .child(div().flex_1())
        .when(Boolean(this.at), (el) => el.child(div().text_size(11).text_color(t.dim).child(ago(this.at))))
        .child(div().id("prs-refresh").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
          .on_click((_e, cx) => this.refresh(cx))
          .child(this.loading ? svg(icon("refresh")).size(14).spin(900) : svg(icon("refresh")).size(14))))
      .child(h_flex().flex_none().h(40).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().id("prs-search").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(7).border_1()
          .border_color(this.query ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.search).h_full().text_size(12).text_color(t.foreground)))
        .when(Boolean(this.query), (el) => el.child(div().id("prs-search-clear").size(24).flex().items_center().justify_center()
          .rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Clear filter")
          .on_click((_e, cx) => { this.search.set_value(""); this.query = ""; cx.notify(); })
          .child("×"))))
      .when(orgs.length > 1 || this.org !== "all", (el) => el.child(h_flex().id("prs-orgs").flex_none().px(10).py(6).gap(5).flex_wrap()
        .border_b(1).border_color(t.border)
        .child(chip("all", "All orgs", null, this.org === "all", (_e, cx) => this.setOrg("all", cx)))
        .children(orgs.map(([o, n]) => chip(o, o === d.login ? `${o} (you)` : o, n, this.org.toLowerCase() === o.toLowerCase(),
          (_e, cx) => this.setOrg(this.org.toLowerCase() === o.toLowerCase() ? "all" : o, cx))))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("prs-list").absolute().inset_0().overflow_y_scroll().p(6).pb(10).children(body))
        .child(Scrollbar.vertical("prs-list").absolute().inset_0()))
      .child(h_flex().flex_none().h(44).px(10).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().id("prs-cleanup").flex_none().h(28).px(12).flex().items_center().rounded(7).border_1().border_color(t.border)
          .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Remove review worktrees whose PR is merged or closed, or whose tab is closed")
          .on_click((_e, cx) => this.cleanUp(cx)).child("Clean up"))
        .child(div().id("prs-note").flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .tooltip(this.note ?? "").child(this.note ?? `${tracked} review${tracked === 1 ? "" : "s"} tracked`)));
  }
}
