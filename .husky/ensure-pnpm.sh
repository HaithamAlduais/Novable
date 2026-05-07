#!/usr/bin/env sh

# Git GUIs (GitHub Desktop, Parallels Windows VMs, etc.) run hooks with a short PATH.
# Node/pnpm must be installed *inside that same OS* (your VM), not only on the Mac host.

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

echo "husky: pnpm not found (Git hooks use a short PATH)." >&2
echo "" >&2
echo "If you use Parallels + GitHub Desktop in Windows: hooks run *inside the VM*." >&2
echo "Install Node.js LTS in that Windows with \"Add to PATH\", then in Git Bash or PowerShell:" >&2
echo "  corepack enable && corepack prepare pnpm@10.33.0 --activate" >&2
echo "" >&2
echo "Or bypass hooks once: git push --no-verify" >&2
exit 127
