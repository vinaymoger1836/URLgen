#!/usr/bin/env bash
# Shared helpers for bootstrap.sh, deploy.sh and the systemd jobs. Sourced, not run.

URLGEN_DIR=/opt/urlgen
URLGEN_SRC="$URLGEN_DIR/src"
URLGEN_ENV_FILE="$URLGEN_DIR/.env"
URLGEN_DUCKDNS_FILE="$URLGEN_DIR/duckdns.env"
URLGEN_SSM_PATH=/urlgen/prod

log() { printf '[urlgen] %s\n' "$*"; }
die() { printf '[urlgen] ERROR: %s\n' "$*" >&2; exit 1; }

require_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo -i)"; }

# Reads instance metadata over IMDSv2, the only version the instance allows.
imds() {
  local token
  token=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  curl -fsS -H "X-aws-ec2-metadata-token: $token" \
    "http://169.254.169.254/latest/meta-data/$1"
}

aws_region() { imds placement/region; }

# Writes the env files from every parameter under /urlgen/prod.
#
# Values are checked against a conservative character set before anything is
# written: compose interpolates `$` in an env file, and a quote or newline would
# change what the next line means. A failure names the parameter, never its value.
# DuckDNS credentials go to their own file — the API has no use for them, so they
# are not in its environment.
render_env() {
  local region tmp old_umask
  region=$(aws_region)
  old_umask=$(umask)
  umask 077
  mkdir -p "$URLGEN_DIR"
  tmp=$(mktemp "$URLGEN_DIR/.render.XXXXXX")
  # EXIT, not RETURN: if anything below fails, `set -e` ends the script without the
  # function returning, and a half-written file of secrets must not be left behind.
  # shellcheck disable=SC2064 # expand now: $tmp is local to this function
  trap "rm -f '$tmp'" EXIT

  # Checked explicitly rather than left to `set -e`: bash disables errexit inside
  # any function called from an `&&`/`||` list, and this failure path was found
  # rendering a partial file and reporting success exactly that way.
  if ! aws ssm get-parameters-by-path --region "$region" --path "$URLGEN_SSM_PATH" \
    --recursive --with-decryption --query 'Parameters[].[Name,Value]' --output json |
    jq -r '.[] as [$name, $value]
      | ($name | split("/") | last) as $key
      | if ($value | test("^[A-Za-z0-9._:/@+=,-]*$"))
        then "\($key)=\($value)"
        else error("parameter \($key) contains characters an env file cannot hold safely")
        end' >"$tmp"; then
    die "could not read configuration from SSM ($URLGEN_SSM_PATH, $region)"
  fi

  grep -q '^INTERNAL_API_TOKEN=' "$tmp" ||
    die "no parameters found under $URLGEN_SSM_PATH in $region — check step C3 and the instance role"

  grep '^DUCKDNS_' "$tmp" >"$URLGEN_DUCKDNS_FILE" || true
  grep -v '^DUCKDNS_' "$tmp" >"$URLGEN_ENV_FILE"
  chmod 600 "$URLGEN_ENV_FILE" "$URLGEN_DUCKDNS_FILE"
  rm -f "$tmp"
  trap - EXIT
  umask "$old_umask"
  log "rendered $(wc -l <"$URLGEN_ENV_FILE") settings from SSM ($region)"
}

# docker compose against the production file, with the rendered env.
compose() {
  URLGEN_ENV_FILE="$URLGEN_ENV_FILE" AWS_REGION="${AWS_REGION:-$(aws_region)}" \
    docker compose --project-name urlgen --env-file "$URLGEN_ENV_FILE" \
    -f "$URLGEN_SRC/infra/deploy/compose.prod.yml" "$@"
}
