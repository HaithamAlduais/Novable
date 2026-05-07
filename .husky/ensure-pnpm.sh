#!/usr/bin/env sh

# Git GUIs (GitHub Desktop, etc.) and some shells run hooks with a minimal PATH,
# so Node / pnpm from a normal terminal are invisible. Extend PATH before lint/test.

case "$(uname -s 2>/dev/null)" in
MINGW* | MSYS* | CYGWIN*)
	PATH="/c/Program Files/nodejs:/c/Program Files (x86)/nodejs:$PATH"
	if [ -n "$LOCALAPPDATA" ]; then
		PATH="$LOCALAPPDATA/pnpm:$PATH"
	fi
	if [ -n "$APPDATA" ]; then
		PATH="$APPDATA/npm:$PATH"
	fi
	;;
esac

# Git Bash: npm global / Corepack / Volta-style installs
PATH="$HOME/AppData/Local/pnpm:$HOME/AppData/Roaming/npm:$HOME/.local/share/pnpm:$HOME/.volta/bin:$PATH"

if [ -n "$NODE_HOME" ]; then
	PATH="$NODE_HOME:$NODE_HOME/bin:$PATH"
fi

export PATH

if command -v pnpm >/dev/null 2>&1; then
	exit 0
fi

if command -v corepack >/dev/null 2>&1; then
	corepack enable >/dev/null 2>&1 || true
	corepack prepare pnpm@10.33.0 --activate >/dev/null 2>&1 || true
fi

if command -v pnpm >/dev/null 2>&1; then
	exit 0
fi

echo "husky: pnpm not found (hooks often run with a short PATH)." >&2
echo "Install Node.js, then in a normal terminal run:" >&2
echo "  corepack enable && corepack prepare pnpm@10.33.0 --activate" >&2
echo "Push once without hooks: git push --no-verify" >&2
exit 127
