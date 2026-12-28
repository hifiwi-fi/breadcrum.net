#!/bin/sh
# Remove only the managed database belonging to this worktree.
set -eu

WORKTREE_ROOT=${CODEX_WORKTREE_PATH:-${ZED_WORKTREE_ROOT:-$(pwd)}}
MAIN_GIT_WORKTREE=${CODEX_SOURCE_TREE_PATH:-${ZED_MAIN_GIT_WORKTREE:-${1:-}}}

if [ -z "$MAIN_GIT_WORKTREE" ]; then
  git_common=$(git -C "$WORKTREE_ROOT" rev-parse --git-common-dir 2>/dev/null || true)
  if [ -n "$git_common" ]; then
    case "$git_common" in
      /*) git_common_abs=$git_common ;;
      *) git_common_abs=$(cd "$WORKTREE_ROOT" && cd "$(dirname "$git_common")" && pwd)/$(basename "$git_common") ;;
    esac
    MAIN_GIT_WORKTREE=$(dirname "$git_common_abs")
  fi
fi

if [ -z "$MAIN_GIT_WORKTREE" ]; then
  printf '[worktree-cleanup] Main worktree could not be inferred; database was not dropped\n' >&2
  exit 1
fi

cleanup_script=$WORKTREE_ROOT/src/scripts/worktree-db.js
if [ ! -f "$cleanup_script" ]; then
  cleanup_script=$MAIN_GIT_WORKTREE/src/scripts/worktree-db.js
fi

if [ ! -f "$cleanup_script" ]; then
  printf '[worktree-cleanup] Database cleanup script not found; database was not dropped\n' >&2
  exit 1
fi

exec node "$cleanup_script" drop "$WORKTREE_ROOT" "$MAIN_GIT_WORKTREE"
