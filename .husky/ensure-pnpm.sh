#!/usr/bin/env sh

# Sourced by pre-commit / pre-push. Sets PATH and optionally HUSKY_PNPM_VIA_NPX=1
# when global `pnpm` is missing but `npx` exists (Corepack not required).
#
# Do not use `return` here — this file is dot-sourced; `return` would exit the hook early.

PNPM_BOOTSTRAP_VER="${PNPM_BOOTSTRAP_VER:-10.33.0}"

unset HUSKY_PNPM_VIA_NPX 2>/dev/null || true

prepend_if_has_node() {
	_dir="$1"
	if [ -x "$_dir/node.exe" ] || [ -x "$_dir/node" ]; then
		PATH="$_dir:$PATH"
	fi
}

case "$(uname -s 2>/dev/null)" in
MINGW* | MSYS* | CYGWIN*)
	prepend_if_has_node "/c/Program Files/nodejs"
	prepend_if_has_node "/c/Program Files (x86)/nodejs"
	if [ -n "$LOCALAPPDATA" ]; then
		PATH="$LOCALAPPDATA/pnpm:$PATH"
		PATH="$LOCALAPPDATA/Microsoft/WinGet/Links:$PATH"
	fi
	if [ -n "$APPDATA" ]; then
		PATH="$APPDATA/npm:$PATH"
	fi
	;;
esac

PATH="$HOME/AppData/Local/pnpm:$HOME/AppData/Roaming/npm:$HOME/AppData/Local/Microsoft/WinGet/Links:$HOME/scoop/shims:$HOME/.local/share/pnpm:$HOME/.volta/bin:$PATH"

if [ -n "$NODE_HOME" ]; then
	PATH="$NODE_HOME:$NODE_HOME/bin:$PATH"
fi

export PATH

if ! command -v pnpm >/dev/null 2>&1 && command -v corepack >/dev/null 2>&1; then
	corepack enable >/dev/null 2>&1 || true
	corepack prepare "pnpm@${PNPM_BOOTSTRAP_VER}" --activate >/dev/null 2>&1 || true
fi

if command -v pnpm >/dev/null 2>&1; then
	:
elif command -v npx >/dev/null 2>&1; then
	export HUSKY_PNPM_VIA_NPX=1
else
	echo "husky: could not find pnpm or npx (Git hooks use a short PATH)." >&2
	echo "" >&2
	echo "Install Node.js LTS in *this* Windows (your VM), with \"Add to PATH\"." >&2
	echo "You do not need Corepack — Node includes npx. Optionally install pnpm globally:" >&2
	echo "  npm install -g pnpm@${PNPM_BOOTSTRAP_VER}" >&2
	echo "" >&2
	echo "Bypass hooks once: git push --no-verify" >&2
	exit 127
fi
