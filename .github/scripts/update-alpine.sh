#!/usr/bin/env bash
set -euo pipefail

images=$(mktemp)
trap 'rm -f -- "$images"' EXIT
curl --fail --silent --show-error --retry 3 --max-time 30 \
  https://raw.githubusercontent.com/docker-library/official-images/master/library/node \
  --output "$images"

tag=$(python3 - "$images" <<'PY'
from pathlib import Path
import re
import sys

pattern = r'([0-9]+)\.([0-9]+)\.([0-9]+)-alpine([0-9]+)\.([0-9]+)'
base = re.compile(rf'^FROM node:{pattern} AS base$', re.M)
dockerfile = Path('Dockerfile')
source = dockerfile.read_text()
matches = list(base.finditer(source))
if len(matches) != 1:
    raise SystemExit('Expected exactly one Node image pinned to a full Node version and Alpine branch')

current = tuple(map(int, matches[0].groups()))
images = Path(sys.argv[1]).read_text()
tags = (tag.strip() for line in images.splitlines() if line.startswith(('Tags: ', 'SharedTags: '))
        for tag in line.split(': ', 1)[1].split(','))
versions = [tuple(map(int, match.groups())) for tag in tags if (match := re.fullmatch(pattern, tag))]
compatible = [v for v in versions if v[0] == current[0] and v[:3] >= current[:3] and v[3:] >= current[3:]]
if not compatible:
    raise SystemExit(f'No official Node {current[0]} Alpine tags found without downgrading Node or Alpine')

# Prefer the newest Node release, then the newest Alpine branch available for it.
latest = max(compatible)
if latest == current:
    print('The Docker base image is already up to date', file=sys.stderr)
    raise SystemExit(0)

major, minor, patch, alpine_major, alpine_minor = latest
version = f'{major}.{minor}.{patch}-alpine{alpine_major}.{alpine_minor}'
dockerfile.write_text(base.sub(f'FROM node:{version} AS base', source))
print(version)
PY
)
if [ -z "$tag" ]; then
  exit 0
fi

branch=automation/update-alpine
ref="refs/heads/$branch"
title="Bump Docker base image to node:$tag"
body="Updates the explicit Dockerfile pin to the official image \`node:$tag\` without changing the Node major."
pr=$(gh pr list --base master --head "$branch" --state open --json number,title,body,isCrossRepository --jq 'map(select(.isCrossRepository == false)) | .[0] // {}')
number=$(jq -r '.number // empty' <<< "$pr")

git add -- Dockerfile
expected=$(git diff --cached --binary)
remote=$(git ls-remote --heads origin "$ref")
tip=""
actual=""
if [ -n "$remote" ]; then
  git fetch --no-tags origin "$ref"
  tip=$(git rev-parse FETCH_HEAD)
  # This is a dedicated bot branch; refuse to replace unrelated changes.
  changed=$(git diff --name-only "HEAD...$tip")
  if [ -n "$changed" ] && [ "$changed" != Dockerfile ]; then
    echo "Unexpected changes on $branch; refusing to overwrite it" >&2
    exit 1
  fi
  actual=$(git diff --binary "HEAD...$tip")
fi

if [ "$actual" != "$expected" ]; then
  docker buildx imagetools inspect "docker.io/library/node:$tag"
  git config user.name 'github-actions[bot]'
  git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
  git commit -m "$title"
  git push --force-with-lease="$ref:$tip" origin "HEAD:$ref"
fi

if [ -z "$number" ]; then
  gh pr create --base master --head "$branch" --title "$title" --body "$body"
elif ! jq -e --arg title "$title" --arg body "$body" '.title == $title and .body == $body' <<< "$pr" >/dev/null; then
  gh pr edit "$number" --title "$title" --body "$body"
else
  echo "PR #$number already proposes node:$tag"
fi
