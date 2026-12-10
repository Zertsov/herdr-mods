# herdr-mods

My mods, layout and keys for [Herdr](https://herdr.dev) (the desktop app, `herdr-app`).

The repo's working tree **is** Herdr.app's home (`~/.config/herdr-app`). A `.gitignore`
keeps git to the files below, so the app runs the tracked files directly and reloads them
on save: no copies, no symlinks, no drift. (Symlinks don't work for this: the app's file
watcher sees a change to the link, not to the file behind it.)

## What's in it

| Path | What it does |
|---|---|
| `layouts/mitch.json` | The shipped `main` layout, with one `space-tree` list in place of Spaces + Agents, and `limits` above the footer. |
| `mods/space-tree` | Spaces as folders with their tabs inside. Tab rows show the agent, status, pane count, and a git line (worktree, branch, PR state). **Inbox**: tabs that turn blocked or done go in, stay when viewed, leave on ✓, `ctrl-b d`, or when they work again. **Pinned** tabs sit on top. |
| `mods/limits` | Weekly plan limits as bars: Claude (all models and each model-scoped limit, orange) and Codex (white). Click to refresh, hover for the reset time. |
| `mods/picker-mine` | The shipped picker (`cmd-p`), with tabs that need you (blocked, then done) first. |
| `mods/prs` | A **PRs** panel beside Files and Changes (button in `mods/tabs-mine`, a clone of the shipped `tabs`): your open PRs, PRs waiting for your review, and yours merged in the last 7 days, with stacks grouped and a status chip per PR. Refreshes every 2 minutes. **Start AI review** checks the PR out in a detached worktree and opens a Claude `/code-review` tab in a reviews space; **Clean up** removes the worktrees. |
| `mods/mod-settings` | **Mod settings** (`cmd-shift-,` or the palette): one dialog for every mod with a `settings.schema.json`. Each mod's values save into its own JSON file; empty fields fall back to the mod's default, and a file changed by hand while the dialog is open is never overwritten. |
| `keys.json` | Herdr's defaults plus tmux-style `ctrl-b` sequences from the herdr TUI (`ctrl-b c`, `v`, `-`, `h/j/k/l`, `shift-t`, …) and `ctrl-b d` to resolve the shown tab. |

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/Zertsov/herdr-mods/main/install.sh | bash
# or, from any clone:  ./install.sh   (--no-switch: don't switch the open app's layout)
```

The first run turns `~/.config/herdr-app` into a checkout of this repo (fetch over https,
push over ssh) and moves any file it would replace to `.herdr-mods-backup/<time>/`.
Later runs `git pull --ff-only`. Work on it in place: `cd ~/.config/herdr-app && git status`.

## Needs

- **Git line:** `git`, and `gh` logged in for PR state. For Claude Code agents, the folder
  comes from Claude Code's own session files (`~/.claude/sessions/<pid>.json` and the
  transcript's latest `cwd`), because the agent's terminal stays where it started.
- **PRs:** `gh` logged in, and `claude` for AI reviews. Copy `mods/prs/config.example.json` to
  `mods/prs/config.json` (git-ignored), or use **Mod settings** (`cmd-shift-,`), to set the review space, the folder reviews start in
  without a local clone, the worktree folder, where clones live per GitHub owner, and the
  `prompt` the review agent gets (`{url}` becomes the PR's URL; default `/code-review {url}`). Same-repo
  PRs by org members run `claude --dangerously-skip-permissions`; fork PRs and other authors run
  with permission prompts and without the checkout's settings, hooks and MCP servers.
- **Limits:** a Claude Code login and a Codex login (`~/.codex/auth.json`). Claude's comes from
  the macOS keychain (`Claude Code-credentials`), else `~/.claude/.credentials.json`; when that is
  missing or expired (Herdr on Windows with Claude Code in WSL), from another machine's
  `~/.claude/.credentials.json`. Tokens are read at each refresh, sent only to their own API, never
  stored and never refreshed here. The usage endpoints (`api.anthropic.com/api/oauth/usage`,
  `chatgpt.com/backend-api/wham/usage`) are the ones the CLIs use and are not documented, so
  they can change.

## License

Apache-2.0 (see `LICENSE` and `NOTICE`). Parts are adapted from Herdr's shipped mods and layout.
