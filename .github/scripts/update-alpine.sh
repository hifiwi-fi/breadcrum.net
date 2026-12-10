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
import tomllib

dockerfile = Path('Dockerfile')
source = dockerfile.read_text()
node = re.findall(r'^ARG NODE_VERSION=([0-9]+)$', source, re.M)
base = re.compile(r'^FROM node:\$\{NODE_VERSION\}-alpine([0-9]+\.[0-9]+) AS base$', re.M)
alpine = base.findall(source)
fly = tomllib.loads(Path('fly.toml').read_text())
if len(node) != 1 or len(alpine) != 1 or fly['build']['args']['NODE_VERSION'] != node[0]:
    raise SystemExit('Expected one pinned Node major (matching fly.toml) and one pinned Alpine branch')

images = Path(sys.argv[1]).read_text()
tags = (tag.strip() for line in images.splitlines() if line.startswith('Tags: ')
        for tag in line.removeprefix('Tags: ').split(','))
versions = [tuple(map(int, match.groups())) for tag in tags
            if (match := re.fullmatch(rf'{node[0]}-alpine([0-9]+)\.([0-9]+)', tag))]
if not versions:
    raise SystemExit(f'No official Alpine branch tags found for Node {node[0]}')

latest = max(versions)
if latest <= tuple(map(int, alpine[0].split('.'))):
    print(f'Alpine {alpine[0]} is already up to date for Node {node[0]}', file=sys.stderr)
    raise SystemExit(0)

version = '.'.join(map(str, latest))
dockerfile.write_text(base.sub(lambda m: m[0].replace(f'-alpine{alpine[0]}', f'-alpine{version}'), source))
print(f'{node[0]}-alpine{version}')
PY
)
if [ -z "$tag" ]; then
  exit 0
fi

version=${tag##*-alpine}
branch=automation/update-alpine
ref="refs/heads/$branch"
title="Bump Docker base image to Alpine $version"
body="Updates the pinned Alpine branch to $version using the official Docker image tag \`node:$tag\`. The Node major stays unchanged."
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
