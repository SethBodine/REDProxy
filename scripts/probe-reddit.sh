#!/usr/bin/env bash
# Shows exactly what Reddit's API answers for subreddits and users, so error handling can be checked against real responses.
#
#   REDDIT_CLIENT_ID=... REDDIT_CLIENT_SECRET=... scripts/probe-reddit.sh r/SomeSub u/someuser r/AnotherSub
#
# For each name it asks for the listing (what the feed uses) and the profile/about page, and prints per request:
# HTTP status, content type, any redirect, and the first part of the body. The token is never printed, so the output is
# safe to share; look it over first anyway, because bodies of working subreddits include post titles.
set -u
ID="${REDDIT_CLIENT_ID:?set REDDIT_CLIENT_ID}"
SECRET="${REDDIT_CLIENT_SECRET:?set REDDIT_CLIENT_SECRET}"
UA="${REDDIT_USER_AGENT:-web:probe:1 (by u/yourname)}"
AUTH="${REDDIT_AUTH_BASE:-https://www.reddit.com}"      # overridable for testing against a mock
API="${REDDIT_API_BASE:-https://oauth.reddit.com}"
[ $# -gt 0 ] || { echo "usage: $0 r/NAME u/NAME ..."; exit 2; }

TOKEN=$(curl -s -m 20 -A "$UA" -u "$ID:$SECRET" -d grant_type=client_credentials "$AUTH/api/v1/access_token" \
  | sed -n 's/.*"access_token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
[ -n "$TOKEN" ] || { echo "Could not get a token: check the client id and secret."; exit 1; }

TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT

probe() {  # $1 = label, $2 = path
  local meta code ctype loc body
  meta=$(curl -s -m 20 -A "$UA" -H "Authorization: bearer $TOKEN" -o "$TMP" -w '%{http_code}|%{content_type}|%{redirect_url}' "$API$2")
  IFS='|' read -r code ctype loc <<< "$meta"
  body=$(head -c 300 "$TMP" | tr '\r\n\t' '   ' | tr -s ' ')
  printf '%s\n    HTTP %s   %s%s\n    body: %s\n' "$1  ($2)" "$code" "$ctype" "${loc:+   redirect -> $loc}" "$body"
}

for target in "$@"; do
  t="${target#/}"
  case "$t" in
    r/*)         kind=r;    name="${t#r/}" ;;
    u/*)         kind=user; name="${t#u/}" ;;
    user/*)      kind=user; name="${t#user/}" ;;
    *) echo "skipping '$target' (use r/NAME or u/NAME)"; continue ;;
  esac
  name="${name%%/*}"
  if ! [[ "$name" =~ ^[A-Za-z0-9_+-]{1,50}$ ]]; then echo "skipping '$target' (not a valid name)"; continue; fi
  echo "=== $target"
  if [ "$kind" = r ]; then
    probe "listing" "/r/$name/new.json?limit=1&raw_json=1"
    probe "about  " "/r/$name/about.json?raw_json=1"
  else
    probe "listing" "/user/$name/submitted.json?limit=1&raw_json=1"
    probe "about  " "/user/$name/about.json?raw_json=1"
  fi
done
