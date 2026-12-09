#!/usr/bin/env bash
# Print a one-hour GitHub App installation token for the configured agent bot App, scoped to one repository.
# Usage: bot-token.sh [--repo OWNER/NAME]   (default: defaultRepo in the agent-tools config; required if unset)
# Config: $AGENT_TOOLS_CONFIG, else ~/.config/agent-tools.json (keys defaultRepo, appConfigDir).
# Env: AGENT_BOT_APP_ID / FOREMAN_APP_ID (else read from <appConfigDir>/worker.env),
#      AGENT_BOT_KEY_PATH / FOREMAN_APP_KEY_PATH (default <appConfigDir>/app.pem), GITHUB_API_URL.
# Prints only the token on stdout. Never echo it; capture it: GH_TOKEN="$(bot-token.sh --repo o/r)".
set -euo pipefail

die() { printf 'bot-token: %s\n' "$*" >&2; exit 1; }

repo=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) [ $# -ge 2 ] || die "--repo needs OWNER/NAME"; repo="$2"; shift 2 ;;
    --repo=*) repo="${1#--repo=}"; shift ;;
    -h|--help) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

settings="${AGENT_TOOLS_CONFIG:-$HOME/.config/agent-tools.json}"
settings="${settings/#\~/$HOME}"
[ -z "${AGENT_TOOLS_CONFIG:-}" ] || [ -r "$settings" ] || die "AGENT_TOOLS_CONFIG not readable: $settings"
setting() {
  [ -r "$settings" ] || return 0
  command -v jq >/dev/null || die "missing jq"
  jq -r --arg k "$1" '.[$k] // empty' "$settings"
}

[ -n "$repo" ] || repo="$(setting defaultRepo)"
[ -n "$repo" ] || die "no default repo configured; pass --repo OWNER/NAME"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "repo must be OWNER/NAME, got: $repo"
owner="${repo%%/*}"; name="${repo#*/}"
[[ "$owner" != "." && "$owner" != ".." && "$name" != "." && "$name" != ".." ]] || die "repo must be OWNER/NAME, got: $repo"
for bin in openssl curl jq; do command -v "$bin" >/dev/null || die "missing $bin"; done

config="$(setting appConfigDir)"
config="${config:-~/.config/agent-bot}"
config="${config/#\~/$HOME}"
app_id="${AGENT_BOT_APP_ID:-${FOREMAN_APP_ID:-}}"
if [ -z "$app_id" ] && [ -r "$config/worker.env" ]; then
  app_id="$(sed -nE 's/^(export[[:space:]]+)?(AGENT_BOT|FOREMAN)_APP_ID=["'\'']?([0-9]+).*/\3/p' "$config/worker.env" | head -1)"
fi
[[ "$app_id" =~ ^[0-9]+$ ]] || die "set AGENT_BOT_APP_ID or put it in $config/worker.env"
key="${AGENT_BOT_KEY_PATH:-${FOREMAN_APP_KEY_PATH:-$config/app.pem}}"
key="${key/#\~/$HOME}"
[ -r "$key" ] || die "App key not readable: $key"
api="${GITHUB_API_URL:-https://api.github.com}"

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now="$(date +%s)"
unsigned="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url).$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now - 60)) $((now + 540)) "$app_id" | b64url)"
sig="$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$key" 2>/dev/null | b64url)" || die "could not sign with $key"
[ -n "$sig" ] || die "could not sign with $key"
jwt="$unsigned.$sig"

# call METHOD PATH [JSON-BODY]: the JWT travels on stdin, never in argv. Sets $status and $body.
call() {
  local out
  out="$(printf 'Authorization: Bearer %s\n' "$jwt" | curl -sS -X "$1" "$api/$2" -H @- \
    -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
    ${3:+-H 'Content-Type: application/json' --data "$3"} -w '\n%{http_code}')" || die "network error calling $2"
  status="${out##*$'\n'}"; body="${out%$'\n'*}"
}
fail() { die "$1: HTTP $status $(printf '%s' "$body" | jq -r '.message // empty' 2>/dev/null)"; }

call GET "repos/$repo/installation"
[ "$status" = 200 ] || fail "App is not installed on $repo"
installation="$(printf '%s' "$body" | jq -r '.id')"
[[ "$installation" =~ ^[0-9]+$ ]] || die "no installation id for $repo"

call POST "app/installations/$installation/access_tokens" "$(jq -cn --arg r "$name" '{repositories: [$r]}')"
[ "$status" = 201 ] || fail "token request for $repo refused"
token="$(printf '%s' "$body" | jq -r '.token // empty')"
[ -n "$token" ] || die "GitHub returned no token"
printf '%s\n' "$token"
