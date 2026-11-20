#!/usr/bin/env bash
# Puts this repo in Herdr.app's home: the home itself becomes the git working tree
# (a .gitignore keeps it to the files listed there), so the app runs the tracked
# files directly and reloads them on save. No copies, no symlinks, no drift.
#
#   ./install.sh               first time: check out into the app home; later: pull
#   ./install.sh --no-switch   the same, without switching the open app's layout
#
# Runs from anywhere (a temporary clone, or the app home). HERDR_APP_HOME picks
# another app home, HERDR_MODS_REMOTE another remote. Files the checkout would
# replace are moved to <app home>/.herdr-mods-backup/<time>/ first.
set -euo pipefail

APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
REMOTE="${HERDR_MODS_REMOTE:-https://github.com/Zertsov/herdr-mods.git}"
PUSH_URL="git@github.com:Zertsov/herdr-mods.git"
BRANCH=main
SWITCH=1
[ "${1:-}" = "--no-switch" ] && SWITCH=0

if [ -d "$APP_HOME/.git" ]; then
	git -C "$APP_HOME" pull --ff-only
else
	mkdir -p "$APP_HOME"
	git -C "$APP_HOME" init -q -b "$BRANCH"
	git -C "$APP_HOME" remote add origin "$REMOTE"
	# Fetch over https (no key needed); push over ssh.
	[ -z "${HERDR_MODS_REMOTE:-}" ] && git -C "$APP_HOME" config remote.origin.pushurl "$PUSH_URL"
	git -C "$APP_HOME" fetch -q origin "$BRANCH"
	backup="$APP_HOME/.herdr-mods-backup/$(date +%Y%m%d-%H%M%S)"
	while IFS= read -r path; do
		if [ -e "$APP_HOME/$path" ] || [ -L "$APP_HOME/$path" ]; then
			mkdir -p "$backup/$(dirname "$path")"
			mv "$APP_HOME/$path" "$backup/$path"
			echo "backup  $path"
		fi
	done < <(git -C "$APP_HOME" ls-tree -r --name-only "origin/$BRANCH")
	git -C "$APP_HOME" checkout -q -B "$BRANCH" --track "origin/$BRANCH"
	echo "checked out herdr-mods into $APP_HOME"
fi

if [ "$SWITCH" = 1 ]; then
	app="$(command -v herdr-app || echo "$HOME/.local/bin/herdr-app")"
	if [ -x "$app" ] && "$app" status >/dev/null 2>&1; then
		"$app" do layout.set '{"layout":"mitch"}' >/dev/null && echo "switched the open app to layout mitch"
	else
		echo "Herdr.app is not running: pick the \"mitch\" layout with cmd-shift-l after you open it"
	fi
fi
