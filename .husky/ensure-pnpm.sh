#!/usr/bin/env sh

# Sourced by pre-commit / pre-push. Sets PATH and optionally HUSKY_PNPM_VIA_NPX=1
# when global `pnpm` is missing but `npx` exists (Corepack not required).
#
# Do not use `return` here — this file is dot-sourced; `return` would exit the hook early.

PNPM_BOOTSTRAP_VER="${PNPM_BOOTSTRAP_VER:-10.33.0}"

unset HUSKY_PNPM_VIA_NPX 2>/dev/null || true

# Git GUIs / VMs often launch hooks with a short PATH.

case "$(uname -s 2>/dev/null)" in
MINGW* | MSYS* | CYGWIN*)
	# Always prepend — hooks often lack Node on PATH even when Node is installed.
	PATH="/c/Program Files/nodejs:/c/Program Files (x86)/nodejs:$PATH"
	if [ -d "/c/ProgramData/chocolatey/bin" ]; then
		PATH="/c/ProgramData/chocolatey/bin:$PATH"
	fi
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

# Windows (Git Bash / MSYS): pnpm runs package scripts with cmd.exe by default.
# CMD cannot use a UNC cwd (Parallels \\Mac\Home\...); it falls back to C:\Windows
# and node_modules/.bin (tsgo, etc.) is no longer found. Git Bash supports UNC + &&.
case "$(uname -s 2>/dev/null)" in
MINGW* | MSYS* | CYGWIN*)
	if [ -z "${npm_config_script_shell:-}" ]; then
		if [ -x "/c/Program Files/Git/bin/bash.exe" ]; then
			export npm_config_script_shell="/c/Program Files/Git/bin/bash.exe"
		elif [ -x "/c/Program Files (x86)/Git/bin/bash.exe" ]; then
			export npm_config_script_shell="/c/Program Files (x86)/Git/bin/bash.exe"
		elif [ -n "${PROGRAMFILES:-}" ] && [ -x "$PROGRAMFILES/Git/bin/bash.exe" ]; then
			export npm_config_script_shell="$PROGRAMFILES/Git/bin/bash.exe"
		elif command -v bash >/dev/null 2>&1; then
			export npm_config_script_shell="bash"
		fi
	fi
	;;
esac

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
	echo "Install Node.js LTS *inside this Windows VM* from https://nodejs.org" >&2
	echo "(tick \"Add to PATH\"). Corepack is optional — Node includes npx." >&2
	echo "Then fully quit and reopen GitHub Desktop (PATH is cached)." >&2
	echo "" >&2
	echo "Optional global pnpm: npm install -g pnpm@${PNPM_BOOTSTRAP_VER}" >&2
	echo "" >&2
	echo "Bypass hooks once: git push --no-verify" >&2
	exit 127
fi
