#!/bin/sh
# Codex worktree bootstrap: use the same setup script as Zed.
set -eu

WORKTREE_ROOT=${CODEX_WORKTREE_PATH:-$(pwd)}
MAIN_GIT_WORKTREE=${CODEX_SOURCE_TREE_PATH:-${1:-}}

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
  printf '[codex-worktree-bootstrap] CODEX_SOURCE_TREE_PATH is unset and the main worktree could not be inferred\n' >&2
  exit 1
fi

bootstrap_script=$WORKTREE_ROOT/src/scripts/setup-worktree.sh
if [ ! -f "$bootstrap_script" ]; then
  bootstrap_script=$MAIN_GIT_WORKTREE/src/scripts/setup-worktree.sh
fi

if [ ! -f "$bootstrap_script" ]; then
  printf '[codex-worktree-bootstrap] Shared setup script not found\n' >&2
  exit 1
fi

export ZED_WORKTREE_ROOT=$WORKTREE_ROOT
export ZED_MAIN_GIT_WORKTREE=$MAIN_GIT_WORKTREE
exec bash "$bootstrap_script"
