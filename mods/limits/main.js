// Weekly plan limits as bars: Claude (all models, then each model-scoped limit such
// as Fable) in Claude orange, Codex in white. Click to refresh; hover for the reset.
//
// Sources (the same ones the CLIs use for /usage and /status):
// - Claude: GET api.anthropic.com/api/oauth/usage, `limits[]` with group "weekly",
//   using Claude Code's own login: the macOS keychain ("Claude Code-credentials"), else
//   ~/.claude/.credentials.json here or on another machine (e.g. WSL).
// - Codex: GET chatgpt.com/backend-api/wham/usage, `rate_limit.primary_window`
//   (604800 s = a week), using ~/.codex/auth.json.
// Tokens are read fresh each time, never stored, and never refreshed here: the CLIs
// refresh their own. An expired one shows the last numbers, dimmed.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, readTextFile, home, theme, layout, checking, window, machines } from "herdr";

const EVERY = 5 * 60000;
const CLAUDE = "#d97757";
const CODEX = "#ffffff";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function oauth(text) {
  try {
    return JSON.parse(text).claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

async function keychainLogin() {
  const user = home().split("/").pop();
  for (const args of [["-a", user], []]) {
    const r = await exec("security", ["find-generic-password", "-s", "Claude Code-credentials", ...args, "-w"]).catch(() => null);
    const login = r?.code === 0 ? oauth(r.stdout) : null;
    if (login?.accessToken) return login;
  }
  return null;
}

async function machineLogin(on) {
  const r = await exec("cat", [".claude/.credentials.json"], { on, timeout: 10000 }).catch(() => null);
  return r?.code === 0 ? oauth(r.stdout) : null;
}

const live = (login) => !!login?.accessToken && !(login.expiresAt < Date.now());

// This computer's login first: the macOS keychain, else ~/.claude/.credentials.json.
// When that is missing or expired (Herdr on Windows with Claude Code in WSL), the
// other machines' ~/.claude/.credentials.json are tried; the live one lasting longest wins.
async function claudeToken() {
  const local = window()?.platform === "macos" ? await keychainLogin() : null;
  const here = local ?? oauth(await readTextFile(`${home()}/.claude/.credentials.json`).catch(() => null));
  if (live(here)) return here.accessToken;
  const others = machines().filter((m) => m.name && m.layout !== "unavailable");
  const logins = (await Promise.all(others.map((m) => machineLogin(m.name)))).filter(live);
  logins.sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity));
  return logins[0]?.accessToken ?? here?.accessToken ?? null;
}

// [{ label, percent, resets }] or throws.
async function claudeLimits() {
  const token = await claudeToken();
  if (!token) throw new Error("No Claude Code login found");
  const r = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
  });
  if (!r.ok) throw new Error(r.status === 401 ? "Login expired: it refreshes when Claude Code runs" : `HTTP ${r.status}`);
  const d = await r.json();
  return (d.limits ?? [])
    .filter((l) => l.group === "weekly")
    .map((l) => ({
      label: l.kind === "weekly_all" ? "Claude" : (l.scope?.model?.display_name ?? l.scope?.surface ?? "Claude*"),
      percent: Number(l.percent) || 0,
      resets: l.resets_at ? Date.parse(l.resets_at) : null,
    }));
}

async function codexLimits() {
  const raw = await readTextFile(`${home()}/.codex/auth.json`);
  if (!raw) throw new Error("No ~/.codex/auth.json");
  const { access_token, account_id } = JSON.parse(raw).tokens ?? {};
  if (!access_token) throw new Error("No Codex login");
  const r = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers: { Authorization: `Bearer ${access_token}`, "chatgpt-account-id": account_id ?? "" },
  });
  if (!r.ok) throw new Error(r.status === 401 ? "Login expired: it refreshes when Codex runs" : `HTTP ${r.status}`);
  const w = (await r.json()).rate_limit?.primary_window;
  if (!w) return [];
  return [{ label: "Codex", percent: Number(w.used_percent) || 0, resets: w.reset_at ? w.reset_at * 1000 : null }];
}

function until(ms) {
  if (!ms) return "";
  const left = ms - Date.now();
  const d = Math.floor(left / 86400000), h = Math.floor((left % 86400000) / 3600000);
  const when = new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
  return left <= 0 ? "resets now" : `resets ${when} (in ${d ? `${d}d ` : ""}${h}h)`;
}

export default class Limits extends View {
  init(_props, cx) {
    // Last good numbers, so the bars show at once after a restart.
    this.data = { claude: null, codex: null };
    this.error = { claude: null, codex: null };
    try { Object.assign(this.data, JSON.parse(localStorage.getItem("last") ?? "{}")); } catch {}
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(EVERY, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      await Promise.all([
        ["claude", claudeLimits],
        ["codex", codexLimits],
      ].map(async ([key, get]) => {
        try {
          this.data[key] = { rows: await get(), at: Date.now() };
          this.error[key] = null;
        } catch (e) {
          this.error[key] = String(e?.message ?? e);
        }
      }));
      try { localStorage.setItem("last", JSON.stringify(this.data)); } catch {}
      this.busy = false;
      cx.notify();
    });
  }

  bar(t, row, color, error, compact) {
    const pct = Math.max(0, Math.min(100, row.percent));
    const hot = pct >= 90;
    const tip = [`${row.label}: ${pct}% of the weekly limit`, until(row.resets), error].filter(Boolean).join("\n");
    return h_flex()
      .id(`lim-${row.label}`)
      .h(18)
      .gap(8)
      .items_center()
      .when(Boolean(error), (el) => el.opacity(0.5))
      .tooltip(tip)
      .when(!compact, (el) => el.child(div().w(44).flex_none().truncate().text_size(11).text_color(t.muted).child(row.label)))
      .child(div().flex_1().h(6).rounded(3).bg(t.border).overflow_hidden()
        .child(div().h_full().rounded(3).bg(color).w(`${pct}%`)))
      .when(!compact, (el) => el.child(div().w(32).flex_none().text_right().text_size(11).font_medium()
        .text_color(hot ? t.blocked : t.foreground).child(`${Math.round(pct)}%`)));
  }

  render() {
    const t = theme();
    const compact = narrow();
    const rows = [
      ...(this.data.claude?.rows ?? []).map((r) => this.bar(t, r, CLAUDE, this.error.claude, compact)),
      ...(this.data.codex?.rows ?? []).map((r) => this.bar(t, r, CODEX, this.error.codex, compact)),
    ];
    return v_flex()
      .id("limits")
      .size_full()
      .px(compact ? 8 : 16)
      .pt(8)
      .gap(2)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .cursor_pointer()
      .on_click((_e, cx) => this.refresh(cx))
      .when(!compact, (el) => el.child(h_flex().h(16).items_center().justify_between().text_size(11).text_color(t.dim)
        .child("Weekly limits")
        .when(this.busy, (el) => el.child("…"))))
      .when(rows.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(this.error.claude || this.error.codex || "Loading…")))
      .children(rows);
  }
}
