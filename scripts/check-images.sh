#!/usr/bin/env bash
# Checks what an image host actually returns for the pictures in one of your feeds.
#   scripts/check-images.sh "https://rss.example.com/feed?s=https://www.reddit.com/r/NAME/" [how-many]
# Run it on the same network as your feed reader if you can. It prints, per image:
#   HTTP status, content type and bytes, once with no Referer and once with a foreign Referer.
set -u
FEED="${1:?usage: $0 <feed url> [how-many]}"; N="${2:-3}"
UA='Mozilla/5.0 (compatible; feed-image-check)'

probe() {  # $1 = url, $2 = optional referer
  if [ -n "${2:-}" ]; then
    curl -s -o /dev/null -m 20 -A "$UA" -e "$2" -w '%{http_code}  %{content_type}  %{size_download} bytes' "$1"
  else
    curl -s -o /dev/null -m 20 -A "$UA" -w '%{http_code}  %{content_type}  %{size_download} bytes' "$1"
  fi
}

urls=$(curl -s -m 30 "$FEED" | grep -o '<img src="[^"]*"' | sed 's/^<img src="//; s/"$//; s/&amp;/\&/g' | head -n "$N")
if [ -z "$urls" ]; then echo "No <img> tags found: is the feed reachable, and does it contain image posts?"; exit 1; fi

i=0
while IFS= read -r u; do
  i=$((i + 1))
  echo "[$i] ${u:0:110}"
  echo "    no referer   : $(probe "$u")"
  echo "    with referer : $(probe "$u" https://reader.example/)"
done <<< "$urls"
echo
echo "A real photo is usually tens of KB or more. The black \"probably deleted\" placeholder is a small file."
