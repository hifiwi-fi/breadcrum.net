#!/usr/bin/env sh
set -eu

# Run from the repository root; optional arguments are forwarded to fly deploy.
if [ "${1:-}" = "--" ]; then
  shift
fi

: "${SENTRY_ORG:=breadcrum}"
: "${SENTRY_API_PROJECT:=breadcrum}"
: "${SENTRY_WORKER_PROJECT:=bc-worker}"
: "${SENTRY_ENVIRONMENT:=production}"

if [ -z "${SENTRY_RELEASE:-}" ]; then
  SENTRY_RELEASE="breadcrum@$(git --no-pager rev-parse HEAD)"
fi

short_sha=$(git --no-pager rev-parse --short HEAD)
if [ -z "${SENTRY_DEPLOY_NAME:-}" ]; then
  git_ref=${GITHUB_REF_NAME:-}
  if [ -z "${git_ref}" ]; then
    git_ref=$(git --no-pager symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  fi
  if [ -z "${git_ref}" ]; then
    git_ref=$(git --no-pager describe --exact-match --tags HEAD 2>/dev/null || true)
  fi
  if [ -n "${git_ref}" ]; then
    SENTRY_DEPLOY_NAME="breadcrum:${git_ref}@${short_sha}"
  else
    SENTRY_DEPLOY_NAME="breadcrum@${short_sha}"
  fi
fi

export SENTRY_ORG SENTRY_RELEASE SENTRY_DEPLOY_NAME

# v4 prefers stored OAuth unless explicitly told to use the supplied token.
if [ -n "${SENTRY_AUTH_TOKEN:-}" ]; then
  export SENTRY_FORCE_ENV_TOKEN=1
fi
release_target="${SENTRY_ORG}/${SENTRY_RELEASE}"

if command -v flyctl >/dev/null 2>&1; then
  flyctl=flyctl
elif command -v fly >/dev/null 2>&1; then
  flyctl=fly
else
  echo "flyctl or fly is required to deploy." >&2
  exit 1
fi

if ! pnpm exec sentry auth status >/dev/null; then
  echo "Sentry CLI auth check failed. Run 'pnpm run sentry:login' locally or check SENTRY_AUTH_TOKEN in CI." >&2
  exit 1
fi

# Refresh the local image input like CI; the updater loads credentials from the root .env.
if ! node src/scripts/api/update-geoip-db.js; then
  echo "GeoIP database update failed; deploying with existing data if available." >&2
fi

echo "Preparing shared Sentry release ${SENTRY_RELEASE} for ${SENTRY_API_PROJECT} and ${SENTRY_WORKER_PROJECT}"
pnpm exec sentry release create "${release_target}" \
  --project "${SENTRY_API_PROJECT}" --project "${SENTRY_WORKER_PROJECT}"
pnpm exec sentry release set-commits "${release_target}" --auto

# Only the public browser DSN belongs in the image, never server DSNs or auth tokens.
if [ -n "${SENTRY_BROWSER_DSN:-}" ]; then
  set -- --build-arg "SENTRY_BROWSER_DSN=${SENTRY_BROWSER_DSN}" "$@"
fi

"${flyctl}" deploy \
  --config fly.toml \
  --dockerfile Dockerfile \
  --build-arg "SENTRY_RELEASE=${SENTRY_RELEASE}" \
  "$@" \
  --ha=false

# Do not finalize or record a deployment if Fly failed.
pnpm exec sentry release finalize "${release_target}"
pnpm exec sentry release deploy "${release_target}" "${SENTRY_ENVIRONMENT}" "${SENTRY_DEPLOY_NAME}"
