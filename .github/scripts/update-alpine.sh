#!/usr/bin/env bash
set -euo pipefail

images=$(mktemp)
trap 'rm -f -- "$images"' EXIT
curl --fail --silent --show-error --retry 3 --max-time 30 \
  https://raw.githubusercontent.com/docker-library/official-images/master/library/node \
  --output "$images"

tag=$(python3 - "$images" <<'PY'
import json
from pathlib import Path
import re
import subprocess
import sys

pattern = r'([0-9]+)\.([0-9]+)\.([0-9]+)-alpine([0-9]+)\.([0-9]+)'
base = re.compile(rf'^FROM node:{pattern} AS base$', re.M)
required_platforms = {('linux', 'amd64'), ('linux', 'arm64')}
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
candidates = sorted({v for v in compatible if v > current}, reverse=True)
if not candidates:
    print('The Docker base image is already up to date', file=sys.stderr)
    raise SystemExit(0)

selected = None
for candidate in candidates:
    major, minor, patch, alpine_major, alpine_minor = candidate
    version = f'{major}.{minor}.{patch}-alpine{alpine_major}.{alpine_minor}'
    image = f'docker.io/library/node:{version}'
    result = subprocess.run(
        ['docker', 'buildx', 'imagetools', 'inspect', '--raw', image],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode != 0:
        stderr = result.stderr.strip()
        lower = stderr.lower()
        if 'not found' in lower or 'manifest unknown' in lower:
            print(f'{image} is not yet published on Docker Hub; skipping', file=sys.stderr)
            continue
        raise SystemExit(stderr or f'Failed to inspect {image}')

    try:
        manifest = json.loads(result.stdout)
    except json.JSONDecodeError as err:
        raise SystemExit(f'Failed to parse manifest for {image}: {err}') from err

    manifests = manifest.get('manifests') if isinstance(manifest, dict) else None
    if not isinstance(manifests, list):
        manifests = []
    platforms = {
        (platform.get('os'), platform.get('architecture'))
        for entry in manifests
        if isinstance(entry, dict) and isinstance((platform := entry.get('platform')), dict)
    }
    missing = sorted(f'{os_name}/{arch}' for os_name, arch in required_platforms - platforms)
    if missing:
        print(f'{image} is missing required platforms on Docker Hub ({", ".join(missing)}); skipping', file=sys.stderr)
        continue

    selected = version
    break

if selected is None:
    print('No newer official Node Alpine image is published on Docker Hub yet', file=sys.stderr)
    raise SystemExit(0)

dockerfile.write_text(base.sub(f'FROM node:{selected} AS base', source))
print(selected)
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
