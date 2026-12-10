#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

from='^[[:blank:]]*[Ff][Rr][Oo][Mm][[:blank:]]+'
number='(0|[1-9][0-9]*)'
pin="^FROM node:($number\.$number\.$number)-alpine$number\.$number( AS base)?$"
stages=0
matches=0
version=''
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" =~ $from ]]; then
    stages=$((stages + 1))
    if [[ "$line" =~ $pin ]]; then
      matches=$((matches + 1))
      if [[ "$stages" == 1 ]]; then
        version=${BASH_REMATCH[1]}
      fi
    fi
  fi
done < Dockerfile

if [[ "$matches" != 1 || -z "$version" ]]; then
  echo 'Expected exactly one pinned Node/Alpine base image as the first Dockerfile stage' >&2
  exit 1
fi

printf 'version=%s\n' "$version"
