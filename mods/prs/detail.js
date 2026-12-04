// The PRs panel's detail view: one PR's merge status (and why), checks, reviews,
// unresolved threads, comments and description, without opening the browser; and
// the Merge button, which shows only on the person's own PR when GitHub calls it
// ready (CLEAN or HAS_HOOKS).

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec } from "herdr";
import { chipKind, plain } from "./github.js";
import { icon, GITHUB, stateLook, chipLook, ago, stop } from "./look.js";

const MERGE_GREEN = "#238636";
const SHOWN_COMMENTS = 5;
const when = (iso) => (iso ? ago(Date.parse(iso)) : "");
// Only web links: check URLs come from third-party apps, and `open` would also
// launch file:// paths and app schemes.
const openUrl = (url) => { if (/^https?:\/\//i.test(url ?? "")) exec("open", [url]); };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The person's own open PR that GitHub calls ready; with its detail `x`, also one
// they may merge and that is not already queued.
export function canMerge(pr, login, x = null) {
  return pr.state === "OPEN" && !pr.draft && pr.author === login && chipKind(pr) === "mergeable"
    && (!x || (x.canMerge && !x.inQueue));
}

// Why the PR can or cannot merge, as [{ tone: ok | bad | wait, text }].
export function readiness(x) {
  const p = x.pr, out = [];
  if (p.state === "MERGED") return [{ tone: "ok", text: "Merged" }];
  if (p.state === "CLOSED") return [{ tone: "bad", text: "Closed without merging" }];
  const failed = x.checks.filter((c) => c.state === "failed"), pending = x.checks.filter((c) => c.state === "pending");
  const by = (state) => x.reviews.filter((r) => r.state === state).map((r) => r.author);
  if (x.inQueue) out.push({ tone: "wait", text: "In the merge queue" });
  else if (x.auto) out.push({ tone: "wait", text: "Auto-merge is on: it merges when ready" });
  if (p.draft) out.push({ tone: "bad", text: "Draft: mark it ready for review first" });
  if (p.mergeable === "CONFLICTING" || p.mergeState === "DIRTY") out.push({ tone: "bad", text: `Conflicts with ${p.base}` });
  if (p.mergeState === "BEHIND") out.push({ tone: "bad", text: `Behind ${p.base}: update the branch` });
  if (failed.length) {
    const req = failed.filter((c) => c.required).length;
    out.push({ tone: "bad", text: `${plural(failed.length, "check")} failed${req ? ` (${req} required)` : ""}` });
  }
  if (pending.length) out.push({ tone: "wait", text: `${plural(pending.length, "check")} running` });
  else if (!failed.length && x.checks.length) out.push({ tone: "ok", text: "Checks passed" });
  if (by("CHANGES_REQUESTED").length) out.push({ tone: "bad", text: `Changes requested by ${by("CHANGES_REQUESTED").join(", ")}` });
  if (p.review === "APPROVED") out.push({ tone: "ok", text: by("APPROVED").length ? `Approved by ${by("APPROVED").join(", ")}` : "Approved" });
  else if (p.review === "REVIEW_REQUIRED") {
    out.push({ tone: "bad", text: `Needs an approving review${x.requested.length ? ` · waiting on ${x.requested.join(", ")}` : ""}` });
  }
  if (x.threads.length) out.push({ tone: "wait", text: plural(x.threads.length, "unresolved thread") });
  if (p.mergeState === "CLEAN" || p.mergeState === "HAS_HOOKS") {
    out.push({ tone: "ok", text: x.queue ? "Ready: Merge adds it to the merge queue" : "Ready to merge" });
  } else if (p.mergeState === "BLOCKED" && !out.some((o) => o.tone === "bad")) {
    out.push({ tone: "bad", text: "Blocked by a branch rule (GitHub does not say which)" });
  } else if (p.mergeState === "UNKNOWN") {
    out.push({ tone: "wait", text: "GitHub is still working out if it can merge" });
  }
  return out;
}

const TONE = (t) => ({ ok: { glyph: "check", color: GITHUB.open }, bad: { glyph: "x", color: GITHUB.closed }, wait: { glyph: "dot", color: t.working } });

// "Merge", then "Confirm merge" for a few seconds; a spinner while it runs.
export function mergeButton(v, t, pr, x, id) {
  const confirming = v.confirm === pr.url, busy = Boolean(v.merging[pr.url]);
  return h_flex().id(id).flex_none().h(22).px(9).gap(5).items_center().rounded(6).cursor_pointer()
    .bg(MERGE_GREEN).text_color("#ffffff").text_size(11.5).font_medium()
    .when(confirming, (el) => el.border_1().border_color("#ffffff"))
    .hover((s) => s.opacity(0.9))
    .tooltip(confirming ? "Click again to merge" : `Merge ${x?.queue ? "(adds it to the merge queue)" : "this PR"}; the branch stays`)
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); v.askMerge(pr, cx); })
    .child(busy ? svg(icon("spinner")).size(11).spin(900) : svg(icon("merge")).size(11))
    .child(busy ? "Merging…" : confirming ? "Confirm merge" : "Merge");
}

// The note a merge left on a PR: "Merged", "Added to the merge queue", or the error.
export function mergeNote(v, t, pr) {
  const n = v.mergeNote[pr.url];
  return n ? div().id(`mnote-${pr.url}`).text_size(11).text_color(n.ok ? GITHUB.open : GITHUB.closed).child(n.text) : null;
}

function box(t, title, count, ...rows) {
  return v_flex().w_full().gap(6).p(10).rounded(8).border_1().border_color(t.border)
    .child(h_flex().gap(6).items_center().text_size(12).font_semibold()
      .child(title).when(count !== null, (el) => el.child(div().text_size(11).font_normal().text_color(t.dim).child(String(count)))))
    .children(rows.flat().filter(Boolean));
}

// A clickable entry (review, thread, comment): a heading line and a plain-text body.
function entry(t, id, head, body, url) {
  return v_flex().id(id).w_full().gap(3).p(6).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click(() => openUrl(url))
    .child(h_flex().min_w(0).gap(6).items_center().text_size(11.5).children(head.filter(Boolean)))
    .when(Boolean(body), (el) => el.child(div().w_full().text_size(12).text_color(t.muted).child(body)));
}

const REVIEW = (t) => ({
  APPROVED: { label: "approved", color: GITHUB.open },
  CHANGES_REQUESTED: { label: "changes requested", color: GITHUB.closed },
  COMMENTED: { label: "commented", color: t.muted },
  DISMISSED: { label: "dismissed", color: t.dim },
  PENDING: { label: "pending", color: t.dim },
});

function checksBox(t, x) {
  const shown = x.checks.filter((c) => c.state === "failed" || c.state === "pending")
    .sort((a, b) => (a.state === b.state ? Number(b.required) - Number(a.required) : a.state === "failed" ? -1 : 1));
  const passed = x.checks.filter((c) => c.state === "passed").length, skipped = x.checks.filter((c) => c.state === "skipped").length;
  if (!x.checks.length) return null;
  return box(t, "Checks", x.checks.length,
    shown.map((c, i) => h_flex().id(`chk-${i}`).min_w(0).gap(6).px(4).h(22).items_center().rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => openUrl(c.url))
      .child(svg(icon(c.state === "failed" ? "x" : "dot")).size(12).flex_none().text_color(c.state === "failed" ? GITHUB.closed : t.working))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.name))
      .when(c.required, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("required")))),
    div().text_size(11.5).text_color(t.dim).child(`${passed} passed${skipped ? ` · ${skipped} skipped` : ""}`));
}

// On my own open PR: "Re-request" for a person who reviewed, "requested" while
// their request is pending.
function reRequest(v, t, x, r, login) {
  const p = x.pr;
  if (r.bot || r.author === login || p.author !== login || p.state !== "OPEN") return null;
  if (x.requested.includes(r.author)) return div().flex_none().text_size(10.5).text_color(t.dim).child("requested");
  const key = `${p.url}\0${r.author}`, busy = Boolean(v.requesting[key]);
  return h_flex().id(`rereq-${r.author}`).flex_none().h(20).px(7).gap(4).items_center().rounded(6).border_1().border_color(t.border)
    .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
    .tooltip(`Ask ${r.author} to review again`)
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); v.reRequest(p, r.author, cx); })
    .when(busy, (el) => el.child(svg(icon("spinner")).size(10).spin(900)))
    .child(busy ? "Requesting…" : "Re-request");
}

function reviewsBox(v, t, x, login) {
  if (!x.reviews.length && !x.requested.length) return null;
  const look = REVIEW(t);
  return box(t, "Reviews", x.reviews.length,
    x.reviews.map((r, i) => {
      const l = look[r.state] ?? { label: r.state.toLowerCase(), color: t.muted };
      return entry(t, `rev-${i}`, [
        div().flex_none().font_medium().child(r.author),
        r.bot ? div().flex_none().text_size(10.5).text_color(t.dim).child("bot") : null,
        div().flex_none().text_color(l.color).child(l.label),
        div().flex_1(),
        div().flex_none().text_size(11).text_color(t.dim).child(when(r.at)),
        reRequest(v, t, x, r, login),
      ], plain(r.body, r.bot ? 300 : 600), r.url);
    }),
    x.requested.length ? div().text_size(11.5).text_color(t.dim).child(`Waiting on ${x.requested.join(", ")}`) : null,
    v.requestNote[x.pr.url] ? div().text_size(11).text_color(GITHUB.closed).child(v.requestNote[x.pr.url]) : null);
}

function threadsBox(t, x) {
  if (!x.threads.length) return x.resolved ? box(t, "Review threads", null, div().text_size(11.5).text_color(t.dim).child(`All ${x.resolved} resolved`)) : null;
  return box(t, "Unresolved threads", x.threads.length,
    x.threads.map((th, i) => entry(t, `thr-${i}`, [
      div().flex_1().min_w(0).truncate().text_color(t.accent).child(`${th.path}${th.line ? `:${th.line}` : ""}`),
      th.outdated ? div().flex_none().text_size(10.5).text_color(t.dim).child("outdated") : null,
    ], `${th.author} · ${when(th.at)}${th.replies ? ` · ${plural(th.replies, "reply")}`.replace("replys", "replies") : ""}\n${plain(th.body, 300)}`, th.url)),
    x.resolved ? div().text_size(11.5).text_color(t.dim).child(`${x.resolved} resolved`) : null);
}

function commentsBox(v, t, x) {
  const bots = x.comments.filter((c) => c.bot).length;
  const shown = x.comments.filter((c) => v.showBots || !c.bot).slice(-SHOWN_COMMENTS);
  if (!x.comments.length) return null;
  return box(t, "Comments", x.comments.length,
    shown.map((c, i) => entry(t, `com-${i}`, [
      div().flex_none().font_medium().child(c.author),
      c.bot ? div().flex_none().text_size(10.5).text_color(t.dim).child("bot") : null,
      div().flex_1(),
      div().flex_none().text_size(11).text_color(t.dim).child(when(c.at)),
    ], plain(c.body, 400), c.url)),
    bots ? div().id("bots-toggle").text_size(11.5).text_color(t.accent).cursor_pointer()
      .on_click((_e, cx) => { v.showBots = !v.showBots; cx.notify(); })
      .child(v.showBots ? "Hide bot comments" : `Show ${plural(bots, "bot comment")}`) : null);
}

// The header bar and scrolling body of the detail view, for the panel to frame.
export function detailView(v, t, login) {
  const d = v.detail, x = d.x, p = x?.pr ?? d.pr;
  const look = stateLook(p), chip = chipLook(chipKind(p), t), tone = TONE(t);
  const iconButton = (id, glyph, tip, act, spin = false) => div().id(id).size(24).flex().items_center().justify_center().rounded(6)
    .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
    .on_click(act).child(spin ? svg(icon(glyph)).size(14).spin(900) : svg(icon(glyph)).size(14));
  const header = h_flex().h(42).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
    .child(h_flex().id("det-back").h(26).pl(2).pr(8).gap(4).items_center().rounded(6).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => v.closeDetail(cx))
      .child(svg(icon("chevron-left")).size(14)).child(div().text_size(12.5).child("PRs")))
    .child(div().flex_1())
    .child(iconButton("det-refresh", "refresh", "Refresh this PR", (_e, cx) => v.loadDetail(d.pr, cx), d.loading))
    .child(h_flex().id("det-open").h(26).px(8).gap(4).items_center().rounded(6).border_1().border_color(t.border).cursor_pointer()
      .text_size(12).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("Open on GitHub")
      .on_click(() => openUrl(p.url))
      .child("GitHub").child(svg(icon("arrow-up-right")).size(12)));
  const title = v_flex().w_full().gap(4)
    .child(h_flex().gap(6).items_start()
      .child(svg(icon(look.icon)).size(15).mt(2).flex_none().text_color(look.color))
      .child(div().flex_1().min_w(0).text_size(14).font_semibold()
        .child(`${p.title}  `).child(div().text_color(t.dim).font_normal().child(`#${p.number}`))))
    .child(h_flex().gap(6).items_center().flex_wrap().text_size(11.5).text_color(t.muted)
      .child(p.repoName).child("·").child(p.author)
      .child(div().px(6).h(17).flex().items_center().rounded(9).border_1().border_color(chip.color).text_color(chip.color).text_size(10.5).child(chip.label))
      .when(Boolean(x), (el) => el.child(div().text_color(GITHUB.open).child(`+${x.additions}`))
        .child(div().text_color(GITHUB.closed).child(`−${x.deletions}`)).child(div().text_color(t.dim).child(plural(x.files, "file")))))
    .child(div().text_size(11).text_color(t.dim).truncate().child(`${p.base} ← ${p.head}`));
  const rows = [title];
  if (d.error) rows.push(div().text_size(12).text_color(GITHUB.closed).child(`Could not load the PR: ${d.error}`));
  if (!x && !d.error) rows.push(div().text_size(12).text_color(t.dim).child("Loading…"));
  if (x) {
    rows.push(box(t, "Merge status", null,
      readiness(x).map((r, i) => h_flex().id(`why-${i}`).gap(6).items_center().text_size(12)
        .child(svg(icon(tone[r.tone].glyph)).size(12).flex_none().text_color(tone[r.tone].color))
        .child(div().flex_1().min_w(0).child(r.text))),
      canMerge(p, login, x) ? h_flex().pt(2).gap(8).items_center().child(mergeButton(v, t, p, x, "det-merge"))
        .child(div().text_size(11).text_color(t.dim).child(x.queue ? "merge queue" : `${x.method.toLowerCase()} · branch kept`)) : null,
      mergeNote(v, t, p)));
    rows.push(checksBox(t, x), reviewsBox(v, t, x, login), threadsBox(t, x), commentsBox(v, t, x));
    rows.push(box(t, "Description", null, div().w_full().text_size(12).text_color(t.muted).child(plain(x.body, 1500) || "No description")));
  }
  const body = div().flex_1().min_h(0).relative()
    .child(v_flex().id("prs-detail").absolute().inset_0().overflow_y_scroll().p(10).pb(14).gap(10).children(rows.filter(Boolean)))
    .child(Scrollbar.vertical("prs-detail").absolute().inset_0());
  return [header, body];
}
