// Colors, icons and small helpers the PRs panel and its detail view share.

export const icon = (name) => `mods/prs/${name}.svg`;
export const GITHUB = { open: "#3fb950", draft: "#8b949e", merged: "#a371f7", closed: "#f85149" };

export function stateLook(pr) {
  if (pr.state === "MERGED") return { icon: "pr-merged", color: GITHUB.merged };
  if (pr.state === "CLOSED") return { icon: "pr-closed", color: GITHUB.closed };
  if (pr.draft) return { icon: "pr-draft", color: GITHUB.draft };
  return { icon: "pr-open", color: GITHUB.open };
}

export function chipLook(kind, t) {
  switch (kind) {
    case "merged": return { label: "merged", color: GITHUB.merged };
    case "closed": return { label: "closed", color: GITHUB.closed };
    case "draft": return { label: "draft", color: t.dim };
    case "conflicts": return { label: "conflicts", color: GITHUB.closed };
    case "ci_failed": return { label: "CI failed", color: GITHUB.closed };
    case "changes_requested": return { label: "changes requested", color: t.blocked };
    case "ci_pending": return { label: "CI pending", color: t.working };
    case "mergeable": return { label: "mergeable", color: GITHUB.open };
    case "approved": return { label: "approved", color: GITHUB.open };
    case "review_needed": return { label: "review needed", color: t.muted };
    default: throw new Error(`Unhandled chip: ${String(kind)}`);
  }
}

export function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}


export const message = (e) => String(e?.message ?? e);

export const stop = (_e, cx) => cx.stop_propagation();
