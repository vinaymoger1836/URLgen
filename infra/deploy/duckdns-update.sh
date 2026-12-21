#!/usr/bin/env bash
# Points the DuckDNS name at this instance's current public IP.
#
# Run by urlgen-duckdns.timer at boot and every five minutes. An EC2 public IP
# changes whenever the instance is stopped and started; this is what keeps the
# hostname, the TLS certificate and the Worker's ORIGIN_API_BASE valid across that.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "$(readlink -f "$0")")/lib.sh"

domain=$(sed -n 's/^DUCKDNS_DOMAIN=//p' "$URLGEN_DUCKDNS_FILE")
token=$(sed -n 's/^DUCKDNS_TOKEN=//p' "$URLGEN_DUCKDNS_FILE")
[ -n "$domain" ] && [ -n "$token" ] || die "DUCKDNS_DOMAIN / DUCKDNS_TOKEN missing from SSM"

# An empty ip= tells DuckDNS to use the address the request came from. The URL is
# fed to curl on stdin rather than as an argument, so the token never appears in
# the process list.
response=$(printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip="\n' \
  "$domain" "$token" | curl -fsS --max-time 15 --config -)

[ "$response" = "OK" ] || die "DuckDNS rejected the update for $domain"
log "DuckDNS $domain is current"
