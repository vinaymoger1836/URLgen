#!/usr/bin/env bash
# Deploys (or redeploys) the origin stack. Run as root.
#
#   deploy.sh                       build the image from the checked-out source
#   deploy.sh <commit-sha> <image>  check out that commit, pull that image (CI)
#
# Order matters and is the reason this script exists: the datastores come up and
# report healthy, the ClickHouse schema is applied (idempotent), and only then do
# the API and the click flusher start — so nothing ever writes to a table that is
# not there yet. Config is re-rendered from SSM on every run, so a changed
# parameter takes effect on the next deploy.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root

if [ $# -ge 1 ]; then
  sha=$1
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || die "not a full commit sha: $sha"
  log "checking out $sha"
  git -C "$URLGEN_SRC" fetch --quiet origin
  git -C "$URLGEN_SRC" checkout --quiet --detach "$sha"
fi

image=${2:-}
if [ -n "$image" ]; then
  # Only the image this repository's CI publishes, pinned to a commit.
  [[ $image =~ ^ghcr\.io/[a-z0-9._-]+/urlgen-api:[0-9a-f]{40}$ ]] || die "unexpected image reference: $image"
  export API_IMAGE=$image
else
  unset API_IMAGE
fi

AWS_REGION=$(aws_region)
export AWS_REGION

render_env

if [ -n "$image" ]; then
  log "pulling $image"
  docker pull --quiet "$image" >/dev/null
else
  log "building the image on this host"
  compose build api
fi

log "starting datastores"
compose up -d --wait redis clickhouse

log "applying the ClickHouse schema"
compose run --rm clickhouse-schema

log "starting the API, the click flusher and Caddy"
compose up -d --wait --remove-orphans

docker image prune -f >/dev/null
log "deployed — $(compose ps --format '{{.Service}}={{.State}}' | tr '\n' ' ')"
