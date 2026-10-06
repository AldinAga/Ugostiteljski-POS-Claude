#!/bin/sh
# Wraps each src/*.body.html (the artifact-publish form: no doctype/html/head/body)
# into a standalone page that also opens correctly from disk.
cd "$(dirname "$0")"
for f in src/*.body.html; do
  out="$(basename "$f" .body.html).html"
  {
    printf '<!doctype html>\n<html lang="sr-Latn">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
    cat "$f"
    printf '\n</html>\n'
  } > "$out"
  echo "built $out"
done
