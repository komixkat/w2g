#!/bin/bash
# Rebuilds vendor/mb from the pinned npm packages. Run: cd vendor && npm install && npm run build
set -euo pipefail
cd "$(dirname "$0")"
rm -rf mb
npx esbuild entry.js --bundle --format=esm --splitting --minify --target=es2022 \
  --legal-comments=none --outdir=mb
# the empty chunk comes from a Node-only import; drop it and its reference
for f in mb/*.js; do [ -s "$f" ] || rm -f "$f"; done
mkdir -p licenses
cp node_modules/mediabunny/LICENSE licenses/mediabunny-MPL-2.0.txt 2>/dev/null || true
cp node_modules/@mediabunny/ac3/LICENSE licenses/mediabunny-ac3-MPL-2.0.txt 2>/dev/null || true
ls -la mb
