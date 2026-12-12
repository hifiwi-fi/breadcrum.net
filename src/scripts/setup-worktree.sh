#!/bin/bash
# Called by Zed's create_worktree hook; never replace local files or symlinks.
# Zed supplies ZED_WORKTREE_ROOT and ZED_MAIN_GIT_WORKTREE.
set -euo pipefail

: "${ZED_WORKTREE_ROOT:?Zed must supply the new worktree path}"
: "${ZED_MAIN_GIT_WORKTREE:?Zed must supply the main worktree path}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
echo "Setting up worktree: $ZED_WORKTREE_ROOT"

src="$ZED_MAIN_GIT_WORKTREE/data/geoip"
dst="$ZED_WORKTREE_ROOT/data/geoip"
if [ -e "$dst" ] || [ -L "$dst" ]; then
  echo "  Preserving existing GeoIP data"
elif [ -d "$src" ]; then
  mkdir -p "$(dirname "$dst")"
  cp -R "$src" "$dst"
  echo "  Copied GeoIP data"
else
  echo "  No GeoIP data in the main worktree; lookups will be unavailable until downloaded."
fi

cd "$ZED_WORKTREE_ROOT"
pnpm install --frozen-lockfile
node "$SCRIPT_DIR/worktree-db.js" create "$ZED_WORKTREE_ROOT" "$ZED_MAIN_GIT_WORKTREE"
echo "Done."
