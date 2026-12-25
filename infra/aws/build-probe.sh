#!/usr/bin/env bash
# Builds the probe for Lambda (provided.al2023, arm64) and zips it to dist/probe.zip.
# Usage: infra/aws/build-probe.sh <version>
set -euo pipefail

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <version>" >&2
  exit 2
fi
version=$1

root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"

rm -rf dist/probe dist/probe.zip
mkdir -p dist/probe

GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -tags lambda.norpc -trimpath \
  -ldflags "-s -w -X main.version=$version" -o dist/probe/bootstrap ./services/probe

if command -v zip >/dev/null; then
  (cd dist/probe && zip -q -X ../probe.zip bootstrap)
else
  # No zip installed: Python's zipfile, keeping the executable bit Lambda needs.
  python3 - dist/probe/bootstrap dist/probe.zip <<'PY'
import sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
info = zipfile.ZipInfo("bootstrap", date_time=(1980, 1, 1, 0, 0, 0))
info.external_attr = 0o100755 << 16
info.compress_type = zipfile.ZIP_DEFLATED
with open(src, "rb") as f, zipfile.ZipFile(dst, "w") as z:
    z.writestr(info, f.read())
PY
fi
echo "built dist/probe.zip ($version)"
