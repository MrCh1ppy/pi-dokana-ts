#!/bin/sh
set -eu

script=$(dirname "$0")/hosted-pi.mts
node24=$(command -v "${NODE24:-node}")
work=$(mktemp -d "${TMPDIR:-/tmp}/hosted-pi-smoke.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
if [ "$#" -gt 0 ]; then
    upstream=$1
else
    upstream=$work/upstream.tgz
    curl -qfsSL --proto '=https' -o "$upstream" 'https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.9.0.tgz'
fi

patch=$work/smoke.patch
cat > "$patch" <<'PATCH'
diff --git a/dist/index.js b/dist/index.js
--- a/dist/index.js
+++ b/dist/index.js
@@ -1,3 +1,3 @@
-// Core session management
+// Hosted Pi toolchain smoke test
 export { parseArgs } from "./cli/args.js";
 // Config paths
PATCH

run() { "$node24" "$script" --patch "$patch" --upstream "$upstream" "$@"; }
reject() {
    expected=$1
    shift
    if "$@" > "$work/error" 2>&1 || ! grep -F "$expected" "$work/error"; then
        cat "$work/error" >&2
        exit 1
    fi
}

if [ "$#" -gt 0 ]; then
    artifact=$(run pack "$work/out")
else
    artifact=$(TMPDIR="$work" "$node24" "$script" --patch "$patch" pack)
fi
run verify "$artifact"
cp "$artifact.json" "$work/digests.json"
printf '\n' >> "$artifact.json"
reject 'does not match the verified rebuild' run verify "$artifact"
mv "$work/digests.json" "$artifact.json"
printf 'tamper' >> "$artifact"
reject 'does not match the verified rebuild' run verify "$artifact"

# Only `pack` verified the upstream bytes; extract that same fixture into a fake checkout.
mkdir -p "$work/dev/scripts" "$work/dev/patches" "$work/dev/node_modules/@earendil-works"
cp "$script" "$work/dev/scripts/"
cp "$patch" "$work/dev/patches/pi-coding-agent-1.9.0-hosted.patch"
tar -xzf "$upstream" -C "$work/dev/node_modules/@earendil-works"
mv "$work/dev/node_modules/@earendil-works/package" "$work/dev/node_modules/@earendil-works/pi-coding-agent"
dev() { "$node24" "$work/dev/scripts/hosted-pi.mts" --upstream "$upstream" "$@"; }
reject 'does not match the hosted patch' dev check
dev apply
dev check
dev apply
printf '\n// local edit\n' >> "$work/dev/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
reject 'not pristine' dev apply

sed 's/@@ -1,3 +1,3 @@/@@ -2,3 +2,3 @@/' "$patch" > "$work/offset.patch"
reject 'hunk offset is not allowed' "$node24" "$script" --patch "$work/offset.patch" --upstream "$upstream" pack
sed 's/export { parseArgs }/export  { parseArgs }/' "$patch" > "$work/whitespace.patch"
reject 'patch does not apply' "$node24" "$script" --patch "$work/whitespace.patch" --upstream "$upstream" pack
cat > "$work/outside.patch" <<'PATCH'
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,3 +1,3 @@
-<p align="center">
+<p>
   <a href="https://pi.dev">
     <img alt="Pi logo" src="https://pi.dev/logo-auto.svg" width="128">
PATCH
reject 'Patch must change only dist/' "$node24" "$script" --patch "$work/outside.patch" --upstream "$upstream" pack
printf 'not an official archive' > "$work/bad.tgz"
reject 'integrity mismatch' "$node24" "$script" --patch "$patch" --upstream "$work/bad.tgz" pack
