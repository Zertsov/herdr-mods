// Spaces as folders with their tabs inside: one sidebar list in place of the
// separate Spaces and Agents lists. A tab row shows its lead pane (an agent
// first): icon, title, pane count, status. Pinned tabs come first, across spaces.
// Chevron folds a space, its name shows it, right-click opens Herdr's menus.
// Helpers marked "from mods/agents" / "shipped mods" are adapted from Herdr's own mods (Apache-2.0).
//
// Snoozed: tabs put away to come back to later (the clock on a row, or
// "space-tree.snooze" in keys.json for the shown tab). A snoozed tab leaves the
// tree and Pinned and waits in a folding section at the bottom, above the weekly
// limits. Only you wake it (the x, or the key again); closing the tab drops it.
//
// History: every tab shown, across spaces, like a browser's or Slack's history.
// "space-tree.back" / "space-tree.forward" (cmd-[ / cmd-] in keys.json) walk it;
// a tab shown after going back drops the forward part; closed tabs are skipped.
//
// By author: a space's layers button groups its tabs under the GitHub login of the
// PR each one reviews (from the prs mod's "prs.reviews" records), in folding groups;
// tabs that review no PR go under "Other". Meant for the Reviews space.
//
// Machines: once another machine is connected (hc machine ls), spaces sit under a
// folding header per machine, this computer first. A folded machine shows how many
// spaces it holds and its loudest status; one that is offline or still connecting
// says so. "space-tree.machines" (ctrl-b m in keys.json) folds every other machine
// away, or brings them back.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, machines, run, openOverlay, theme, shared, setShared, setAgentOrder, nextCommand, layout, exec, hc, readTextFile, home, checking } from "herdr";

// Space avatar colors, kept in shared "space.colors" the same way every shipped mod does.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const PINS = "space-tree.pins"; // shared: tab ids, in pin order
const SNOOZED = "space-tree.snoozed"; // shared: [{ id: tab id, at: ms it was snoozed }]
const BY_AUTHOR = "space-tree.byAuthor"; // shared: ids of spaces shown grouped by author
const REVIEWS = "prs.reviews"; // shared, written by the prs mod: { [pr url]: { tab, author, … } }
const OTHER = "Other";
const HISTORY_MAX = 100;
const machineKey = (name) => `machine:${name ?? ""}`; // its entry in the folded set

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
// The sidebar's rail goes by its width (as in the shipped mods).
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Drops an agent's status glyph or spinner before its title (from mods/agents).
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop();

// Each tab's lead pane: first agent, else the focused terminal, else the first terminal.
function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const cur = leads.get(p.tab);
    if (!cur || (!cur.program?.agent && (p.program?.agent || (!cur.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

// A named tab keeps its name; otherwise the agent's own title when it says
// something, else "program · folder" (never a bare tab number).
function label(tab, l) {
  const prog = l?.program?.name;
  const raw = l?.title ?? "";
  const live = clean(raw);
  const path = /^[~/]/.test(raw.replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== l?.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  if (tab.named && tab.name !== prog) return tab.name;
  if (telling) return live;
  if (!l) return tab.name;
  const where = base(l.cwd);
  return where ? `${prog ?? "terminal"} · ${where}` : (prog ?? tab.name);
}

// ---- Git line: where a tab's lead pane works, its branch, and that branch's PR ----
//
// A Claude Code agent's terminal stays in the folder it started in (often a monorepo root);
// its Bash tool moves. Claude Code writes ~/.claude/sessions/<pid>.json (sessionId,
// start cwd) and a transcript whose lines carry the Bash tool's `cwd`: the last
// one is where the agent works now. Other programs: the pane's own folder.
// Local machine only for now.
const LOOK_EVERY = 15000; // folders and git
const PR_EVERY = 120000; // gh, per repo + branch
const DEFAULT_BRANCH = (b) => b === "main" || b === "master";
const dirname = (p) => p.replace(/\/+$/, "").split("/").slice(0, -1).join("/");

async function claudeFolder(address) {
  const r = await hc(["get", address, "--json"]);
  if (r.code !== 0) return null;
  const pid = JSON.parse(r.stdout).foreground?.pid;
  if (!pid) return null;
  const s = await readTextFile(`${home()}/.claude/sessions/${pid}.json`);
  if (!s) return null;
  const { sessionId, cwd } = JSON.parse(s);
  if (!sessionId || !cwd) return null;
  const transcript = `${home()}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;
  const tail = await exec("tail", ["-c", "262144", transcript]);
  if (tail.code !== 0) return cwd;
  // The first line may be cut by tail -c: lines that don't parse are skipped.
  const lines = tail.stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"cwd"')) continue;
    try {
      const d = JSON.parse(lines[i]);
      if (typeof d.cwd === "string") return d.cwd;
    } catch {}
  }
  return cwd;
}

async function gitAt(folder) {
  const [top, common, head] = await Promise.all([
    exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd: folder }),
    exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder }),
    exec("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd: folder }),
  ]);
  if (top.code !== 0 || common.code !== 0) return null;
  const t = top.stdout.trim(), c = common.stdout.trim();
  const repo = c.endsWith("/.git") ? base(c.slice(0, -5)) : base(c).replace(/\.git$/, "");
  return { top: t, common: c, linked: c !== `${t}/.git`, repo, branch: head.code === 0 ? head.stdout.trim() : null };
}

// The branch's newest PR: { number, state: OPEN|CLOSED|MERGED, isDraft, url }, null for
// none, undefined when gh couldn't say (not installed, not GitHub, not logged in).
async function prFor(top, branch) {
  for (const gh of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    let r;
    try { r = await exec(gh, ["pr", "list", "--head", branch, "--state", "all", "--limit", "1", "--json", "number,state,isDraft,url"], { cwd: top }); } catch { continue; }
    if (r.code !== 0) return undefined;
    try { return JSON.parse(r.stdout)[0] ?? null; } catch { return undefined; }
  }
  return undefined;
}

function prLook(t, pr) {
  if (pr.isDraft && pr.state === "OPEN") return { word: "draft", color: t.dim };
  if (pr.state === "OPEN") return { word: "open", color: MARK.ansi2 };
  if (pr.state === "MERGED") return { word: "merged", color: MARK.ansi5 };
  return { word: "closed", color: MARK.ansi1 };
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function icon(p, size, color) {
  if (!p?.icon) return svg("mods/workspace-chrome/terminal.svg").size(size).flex_none().text_color(color);
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function spaceColors(sp) {
  const ids = new Set(sp.map((p) => p.id));
  const all = shared("space.colors") ?? {};
  const kept = Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(all).length;
  for (const p of sp) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PALETTE.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}

export default class SpaceTree extends View {
  init(_props, cx) {
    try { this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]")); } catch { this.folded = new Set(); }
    try { this.snoozeOpen = localStorage.getItem("snoozeOpen") !== "false"; } catch { this.snoozeOpen = true; }
    this.hovered = null;
    this.scroll = ScrollHandle.new();
    cx.timer.every(30000, (cx) => cx.notify()); // keeps the "5m" times fresh
    this.git = {}; // tab id -> { folder, top, linked, repo, branch, pr } | null
    this.prs = {}; // "common\0branch" -> { pr, at }
    if (!checking()) {
      this.lookAll(cx);
      cx.timer.every(LOOK_EVERY, (cx) => this.lookAll(cx));
    }
    this.history = []; // tab ids, oldest first
    this.at = -1; // index of the shown tab in history
    this.going = null; // the tab back/forward is moving to: not a new visit
    // Key commands from keys.json ("ctrl-b d": "space-tree.snooze").
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "snooze") {
          const tab = spaces().find((w) => w.active)?.tabs.find((tab) => tab.active);
          if (tab) this.toggleSnooze(tab.id);
        }
        if (c === "back") this.go(-1);
        if (c === "forward") this.go(1);
        if (c === "machines") this.foldRemotes();
        cx.notify();
      }
    });
  }

  // Notes the shown tab as a visit, unless back/forward moved to it.
  track(sp) {
    const shown = sp.find((w) => w.active)?.tabs.find((tab) => tab.active)?.id;
    if (!shown || shown === this.history[this.at]) return;
    if (shown === this.going) {
      this.going = null;
      return;
    }
    this.going = null;
    this.history = [...this.history.slice(0, this.at + 1), shown].slice(-HISTORY_MAX);
    this.at = this.history.length - 1;
  }

  // Moves `step` (-1 back, 1 forward) to the nearest tab in history that still exists.
  go(step) {
    const live = new Set(spaces().flatMap((w) => w.tabs.map((tab) => tab.id)));
    for (let i = this.at + step; i >= 0 && i < this.history.length; i += step) {
      const id = this.history[i];
      if (!live.has(id) || id === this.history[this.at]) continue;
      this.at = i;
      this.going = id;
      run("tab.select", { id });
      return;
    }
  }

  // One pass over every tab's lead pane, one at a time; a pass never overlaps the last.
  lookAll(cx) {
    if (this.looking) return;
    this.looking = true;
    cx.spawn(async (cx) => {
      const leads = leadPanes(panes());
      for (const [tab, p] of leads) {
        if (p.pane.includes("/")) continue; // on another machine
        try {
          const claude = p.app === "claude-code" || p.program?.key === "claude";
          const folder = (claude ? await claudeFolder(p.terminal) : null) ?? p.cwd;
          const g = folder ? await gitAt(folder) : null;
          let pr = null;
          if (g?.branch && !DEFAULT_BRANCH(g.branch)) {
            const key = `${g.common}\u0000${g.branch}`;
            const hit = this.prs[key];
            if (!hit || Date.now() - hit.at > PR_EVERY) {
              const found = await prFor(g.top, g.branch);
              // gh couldn't say: keep the last answer.
              this.prs[key] = { pr: found === undefined ? (hit?.pr ?? null) : found, at: Date.now() };
            }
            pr = this.prs[key].pr;
          }
          this.git[tab] = g ? { ...g, folder, pr } : null;
        } catch {
          // A folder gone or a program away: keep what the row showed.
        }
      }
      for (const id of Object.keys(this.git)) if (!leads.has(id)) delete this.git[id];
      this.looking = false;
      cx.notify();
    });
  }

  // "workspace/repo · branch" for a worktree, "repo · branch" for a checkout, and the PR.
  gitLine(t, info, id) {
    const where = info.linked ? `${base(dirname(info.top))}/${base(info.top)}` : info.repo;
    const look = info.pr ? prLook(t, info.pr) : null;
    return h_flex().min_w(0).gap(5).items_center().text_size(11).text_color(t.dim)
      .child(svg(`mods/workspace-chrome/${info.linked ? "git-branch" : "folder"}.svg`).size(10).flex_none())
      .child(div().min_w(0).truncate().child(info.branch ? `${where} · ${info.branch}` : `${where} · detached`))
      .when(Boolean(look), (el) => el.child(div().id(`pr-${id}`).flex_none().px(5).h(15).rounded(4)
        .flex().items_center().text_size(10.5).font_medium()
        .bg(look.color + "26").text_color(look.color).cursor_pointer()
        .tooltip(`${info.pr.url} (click to open)`)
        .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [info.pr.url]); })
        .child(`#${info.pr.number} ${look.word}`)));
  }

  snoozed() {
    const v = shared(SNOOZED);
    return Array.isArray(v) ? v : [];
  }

  toggleSnooze(id) {
    const s = this.snoozed();
    setShared(SNOOZED, s.some((e) => e.id === id) ? s.filter((e) => e.id !== id) : [...s, { id, at: Date.now() }]);
  }

  // Drops closed tabs, but only once every machine's tabs are known (a remote
  // machine still loading would look like its tabs were closed).
  pruneSnoozed(tabIds) {
    const s = this.snoozed();
    if (!machines().every((m) => m.layout === "ready")) return s;
    const kept = s.filter((e) => tabIds.has(e.id));
    if (kept.length !== s.length) setShared(SNOOZED, kept);
    return kept;
  }

  foldSnoozed(cx) {
    this.snoozeOpen = !this.snoozeOpen;
    try { localStorage.setItem("snoozeOpen", String(this.snoozeOpen)); } catch {}
    cx.notify();
  }

  pins() {
    const v = shared(PINS);
    return Array.isArray(v) ? v : [];
  }

  togglePin(id) {
    const pins = this.pins();
    setShared(PINS, pins.includes(id) ? pins.filter((x) => x !== id) : [...pins, id]);
  }

  byAuthor() {
    const v = shared(BY_AUTHOR);
    return Array.isArray(v) ? v : [];
  }

  toggleByAuthor(id) {
    const on = this.byAuthor();
    setShared(BY_AUTHOR, on.includes(id) ? on.filter((x) => x !== id) : [...on, id]);
  }

  // A grouped space's tabs as [{ key, name, tabs }]: authors A-Z, then "Other";
  // null for a space not grouped. Tabs keep their order inside a group.
  groups(w, tabs) {
    if (!this.byAuthor().includes(w.id)) return null;
    const recs = shared(REVIEWS);
    const authorOf = new Map(Object.values(recs && typeof recs === "object" ? recs : {})
      .filter((r) => r?.tab && r.author).map((r) => [r.tab, String(r.author)]));
    const by = new Map();
    for (const tab of tabs) {
      const name = authorOf.get(tab.id) ?? OTHER;
      by.set(name, [...(by.get(name) ?? []), tab]);
    }
    const names = [...by.keys()].filter((n) => n !== OTHER).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    if (by.has(OTHER)) names.push(OTHER);
    return names.map((name) => ({ key: `${w.id}:author:${name}`, name, tabs: by.get(name) }));
  }

  groupRow(t, g, open) {
    const loud = ["blocked", "done", "working"].find((st) => g.tabs.some((tab) => tab.status === st));
    return h_flex().id(`grp-${g.key}`).h(24).pl(22).pr(6).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.fold(g.key, cx))
      .child(div().flex_none().text_color(t.dim).child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(10)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(g.name === OTHER ? t.dim : t.muted).child(g.name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(g.tabs.length)))
      .when(!open && Boolean(loud), (el) => el.child(this.status(t, loud, true)));
  }

  fold(id, cx) {
    this.folded.has(id) ? this.folded.delete(id) : this.folded.add(id);
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
    cx.notify();
  }

  // This computer (null), then the other machines by name: connected ones and any a space names.
  machineNames(sp) {
    const others = new Set([...machines().map((m) => m.name), ...sp.map((w) => w.machine)].filter(Boolean));
    return [null, ...[...others].sort((a, b) => a.localeCompare(b))];
  }

  // Folds every other machine; when they all are folded already, opens them again.
  foldRemotes() {
    const keys = this.machineNames(spaces()).filter(Boolean).map(machineKey);
    if (!keys.length) return;
    const allFolded = keys.every((k) => this.folded.has(k));
    for (const k of keys) allFolded ? this.folded.delete(k) : this.folded.add(k);
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
  }

  // state: the machine's layout, "loading" | "ready" | "unavailable".
  machineRow(t, name, state, list, open) {
    const id = `mc-${name ?? ""}`;
    const off = state === "unavailable";
    const note = off ? "offline" : state === "loading" ? "connecting" : null;
    const loud = ["blocked", "done", "working"].find((st) => list.some((w) => w.status === st));
    return h_flex().id(id).h(26).px(4).gap(6).flex_none().items_center().rounded(8).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => { if (on) this.hovered = id; else if (this.hovered === id) this.hovered = null; cx.notify(); })
      .on_click((_e, cx) => this.fold(machineKey(name), cx))
      .child(div().p(3).flex_none().text_color(t.dim).child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
      .child(svg(`mods/workspace-chrome/${name ? "server" : "monitor"}.svg`).size(12).flex_none().text_color(off ? t.dim : t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(off ? t.dim : t.muted).child(name ?? "This computer"))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(off ? t.blocked : t.dim).child(note)))
      .when(!open && list.length > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(list.length))))
      .when(!open && Boolean(loud), (el) => el.child(this.status(t, loud, true)))
      .when(this.hovered === id && !off, (el) => el.child(div().id(`add-${id}`).flex_none().p(3).rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(name ? `New space on ${name}` : "New space on this computer")
        .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: name ?? "" }); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12))));
  }

  // working: spinner; blocked: "Needs you"; done: a dot (the blue one); idle: a ring.
  status(t, st, compact = false) {
    if (!st) return null;
    if (st === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (st === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (st === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    if (st === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(t.done ?? t.dim);
  }

  avatar(t, w, fill, size = 18) {
    return h_flex().size(size).flex_none().rounded(5).bg(fill).items_center().justify_center()
      .text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?");
  }

  spaceRow(t, w, fill, open, hidden) {
    const id = `sp-${w.id}`;
    const grouped = this.byAuthor().includes(w.id);
    return h_flex()
      .id(id)
      .h(30)
      .px(4)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(8)
      .when(w.active && !open, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => { if (on) this.hovered = id; else if (this.hovered === id) this.hovered = null; cx.notify(); })
      .on_mouse_down("right", () => openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } }))
      .child(div().id(`fold-${w.id}`).p(3).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.fold(w.id, cx); })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
      .child(h_flex().id(`name-${w.id}`).flex_1().min_w(0).gap(8).items_center().cursor_pointer()
        .on_click((_e, cx) => (w.active ? this.fold(w.id, cx) : run("space.select", { id: w.id })))
        .child(this.avatar(t, w, fill))
        .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(w.name)))
      .when(!open && hidden > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(hidden))))
      .when(!open && (w.status === "blocked" || w.status === "done" || w.status === "working"), (el) => el.child(this.status(t, w.status, true)))
      .when(grouped || this.hovered === id, (el) => el.child(div().id(`by-author-${w.id}`).flex_none().p(3).rounded(4).cursor_pointer()
        .text_color(grouped ? t.accent : t.dim)
        .hover((s) => s.bg(t.hover).text_color(grouped ? t.accent : t.foreground))
        .tooltip(grouped ? "Stop grouping by author" : "Group tabs by PR author")
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggleByAuthor(w.id); cx.notify(); })
        .child(svg("mods/workspace-chrome/layers.svg").size(12))))
      .when(this.hovered === id, (el) => el.child(div().id(`add-${w.id}`).flex_none().p(3).rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("New tab here")
        .on_click((_e, cx) => { cx.stop_propagation(); run("tab.new", { space: w.id }); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12))));
  }

  // section: "snoozed" | "pinned" | null (under its space). Outside its space a row
  // names the space too. A snoozed row times from when it was snoozed.
  tabRow(t, w, tab, lead, { section = null, pinned, fill, now, entry = null, nested = false }) {
    const full = section !== null;
    const id = `tab-${section ?? "sp"}-${tab.id}`;
    const on = w.active && tab.active;
    const text = label(tab, lead);
    const quiet = !tab.status || tab.status === "idle";
    const at = entry ? entry.at : tab.status ? tab.changed_at : null;
    const since = at ? duration(now - at) : null;
    const button = (key, glyph, tip, act) => div().id(`${key}-${id}`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); act(); this.hovered = null; cx.notify(); })
      .child(svg(`mods/workspace-chrome/${glyph}.svg`).size(13));
    const pin = button("pin", pinned ? "pin-off" : "pin", pinned ? "Unpin" : "Pin to the top", () => this.togglePin(tab.id));
    const snooze = section === "snoozed"
      ? button("wake", "x", "Wake: put it back in its space", () => this.toggleSnooze(tab.id))
      : button("snooze", "clock", "Snooze: put it away to come back to later", () => this.toggleSnooze(tab.id));
    const info = this.git?.[tab.id];
    return h_flex()
      .id(id)
      .h(info ? 42 : 28)
      .pl(full ? 8 : nested ? 38 : 26)
      .pr(6)
      .gap(8)
      .flex_none()
      .items_center()
      .rounded(8)
      .cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .when(tab.settled && quiet, (el) => el.opacity(0.55))
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => { if (h) this.hovered = id; else if (this.hovered === id) this.hovered = null; cx.notify(); })
      .on_click(() => run("tab.select", { id: tab.id }))
      .on_mouse_down("right", () => openOverlay({ mod: "menu", kind: "popup", width: 200, height: 200, props: { tab: "tab", target: { id: tab.id, space: w.id } } }))
      .when(full, (el) => el.child(this.avatar(t, w, fill, 14)))
      .child(icon(lead?.program, 15, t.foreground))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().min_w(0).gap(5).items_center()
          .when(full, (el) => el.child(div().flex_none().max_w(90).truncate().text_color(t.muted).child(w.name)).child(div().flex_none().text_color(t.dim).child("·")))
          .child(div().min_w(0).truncate().text_color(quiet && !on ? t.muted : t.foreground).child(text)))
        .when(Boolean(info), (el) => el.child(this.gitLine(t, info, id))))
      .when(tab.panes > 1, (el) => el.child(h_flex().flex_none().gap(2).items_center().text_size(10.5).text_color(t.dim)
        .child(svg("mods/workspace-chrome/square.svg").size(10)).child(String(tab.panes))))
      .when(this.hovered === id, (el) => el.child(snooze).when(section !== "snoozed", (el) => el.child(pin)))
      .when(this.hovered !== id && Boolean(since), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(since)))
      .child(this.status(t, tab.status) ?? div());
  }

  railRow(t, w, fill) {
    return h_flex().justify_center().flex_none().child(h_flex()
      .id(`rail-${w.id}`).relative().w(32).h(28).rounded(6).justify_center().items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("space.select", { id: w.id }))
      .child(this.avatar(t, w, fill))
      .when(w.status === "blocked" || w.status === "done", (el) => el.child(div().absolute().right(2).top(2).size(7).rounded(4).bg(t[w.status]))));
  }

  render() {
    const t = theme();
    const sp = spaces();
    this.track(sp);
    const colors = spaceColors(sp);
    const fillOf = (w) => {
      if (w.name === "~") return t.dim;
      const c = colors[w.id] ?? PALETTE[0];
      return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
    };
    const collapsed = narrow();
    const now = Date.now();
    const leads = leadPanes(panes());
    const pins = this.pins();
    const where = new Map(sp.flatMap((w) => w.tabs.map((tab) => [tab.id, { w, tab }])));
    // Snoozed tabs show only in their section, in the order they were snoozed.
    const snoozed = this.pruneSnoozed(new Set(where.keys()))
      .map((e) => ({ ...where.get(e.id), entry: e }))
      .filter((r) => r.tab);
    const isSnoozed = new Set(snoozed.map((r) => r.tab.id));
    const pinned = pins.map((id) => where.get(id)).filter((p) => p && !isSnoozed.has(p.tab.id));
    const isPinned = new Set(pinned.map((p) => p.tab.id));
    const away = (tab) => isPinned.has(tab.id) || isSnoozed.has(tab.id);

    // agent.next / agent.prev walk the list in the order it shows.
    const byTab = new Map();
    for (const a of agents()) byTab.set(a.tab, [...(byTab.get(a.tab) ?? []), a.address]);
    // A grouped space's tabs, in the order its groups show them.
    const shown = (w) => {
      const mine = w.tabs.filter((tab) => !away(tab));
      return { mine, groups: this.groups(w, mine) };
    };
    const order = [
      ...pinned.map((p) => p.tab.id),
      ...sp.flatMap((w) => {
        const { mine, groups } = shown(w);
        return (groups ? groups.flatMap((g) => g.tabs) : mine).map((tab) => tab.id);
      }),
      ...snoozed.map((r) => r.tab.id),
    ];
    setAgentOrder(order.flatMap((id) => byTab.get(id) ?? []));

    const rows = [];
    if (collapsed) {
      sp.forEach((w, i) => {
        // A line where the next machine's spaces begin.
        if (i > 0 && (w.machine ?? null) !== (sp[i - 1].machine ?? null)) rows.push(div().h(1).mx(10).my(5).flex_none().bg(t.border));
        rows.push(this.railRow(t, w, fillOf(w)));
      });
    } else {
      const heading = (text, count, color) => h_flex().px(8).pt(4).h(24).gap(6).flex_none().items_center().text_size(11).font_medium()
        .child(div().text_color(color).child(text))
        .when(count !== null, (el) => el.child(div().text_color(t.dim).child(String(count))));
      if (pinned.length) {
        rows.push(heading("Pinned", null, t.dim));
        for (const { w, tab } of pinned) rows.push(this.tabRow(t, w, tab, leads.get(tab.id), { section: "pinned", pinned: true, fill: fillOf(w), now }));
        rows.push(div().h(8).flex_none());
      }
      const spaceRows = (w) => {
        const open = !this.folded.has(w.id);
        const { mine, groups } = shown(w);
        rows.push(this.spaceRow(t, w, fillOf(w), open, mine.length));
        if (!open) return;
        if (!groups) {
          for (const tab of mine) rows.push(this.tabRow(t, w, tab, leads.get(tab.id), { pinned: false, fill: fillOf(w), now }));
          return;
        }
        for (const g of groups) {
          const gOpen = !this.folded.has(g.key);
          rows.push(this.groupRow(t, g, gOpen));
          if (gOpen) for (const tab of g.tabs) rows.push(this.tabRow(t, w, tab, leads.get(tab.id), { pinned: false, fill: fillOf(w), now, nested: true }));
        }
      };
      const names = this.machineNames(sp);
      if (names.length === 1) {
        for (const w of sp) spaceRows(w);
      } else {
        const states = new Map(machines().map((m) => [m.name ?? null, m.layout]));
        names.forEach((name, i) => {
          const list = sp.filter((w) => (w.machine ?? null) === name);
          const state = states.get(name) ?? (name ? "unavailable" : "ready");
          const open = !this.folded.has(machineKey(name));
          if (i > 0) rows.push(div().h(6).flex_none());
          rows.push(this.machineRow(t, name, state, list, open));
          if (!open) return;
          for (const w of list) spaceRows(w);
          if (!list.length && state === "ready") rows.push(div().h(24).pl(30).flex_none().flex().items_center().text_size(11.5).text_color(t.dim).child("No spaces"));
        });
      }
    }

    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).flex_none().items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, (el) => el.pl(0).pr(0).justify_center())
        .when(!collapsed, (el) => el.child("Spaces"))
        .child(div().id("st-new").size(26).flex_none().flex().items_center().justify_center().rounded(6)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New space")
          .on_click(() => run("space.new"))
          .child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().id("st-list").flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).gap(1)
        .overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        .children(rows))
      .when(!collapsed && snoozed.length > 0, (el) => el.child(this.snoozeSection(t, snoozed, { pins, leads, fillOf, now })));
  }

  // Folding section under the list (so it sits on top of the weekly limits).
  snoozeSection(t, snoozed, { pins, leads, fillOf, now }) {
    const open = this.snoozeOpen;
    const loud = snoozed.find((r) => r.tab.status === "blocked" || r.tab.status === "done")?.tab.status;
    return v_flex().flex_none().px(8).pb(6).border_t(1).border_color(t.border)
      .child(h_flex().id("snz-head").h(30).px(4).gap(6).flex_none().items_center().rounded(8).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.foldSnoozed(cx))
        .child(div().p(3).flex_none().text_color(t.dim).child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
        .child(svg("mods/workspace-chrome/clock.svg").size(12).flex_none().text_color(t.muted))
        .child(div().flex_1().text_size(11.5).font_medium().text_color(t.muted).child("Snoozed"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(snoozed.length)))
        .when(!open && Boolean(loud), (el) => el.child(this.status(t, loud, true))))
      .when(open, (el) => el.child(v_flex().id("snz-list").max_h(240).min_h(0).gap(1).overflow_y_scroll()
        .children(snoozed.map(({ w, tab, entry }) => this.tabRow(t, w, tab, leads.get(tab.id),
          { section: "snoozed", pinned: pins.includes(tab.id), fill: fillOf(w), now, entry })))));
  }
}
