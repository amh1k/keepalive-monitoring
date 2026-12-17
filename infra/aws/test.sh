#!/usr/bin/env bash
# Checks the OpenTofu code in infra/aws without touching AWS: fmt, then init (no backend),
# validate and the mock-provider tests in each root.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)

tofu fmt -check -recursive "$here"

for dir in bootstrap modules/probe probes; do
  echo "== $dir"
  (
    cd "$here/$dir"
    tofu init -backend=false -input=false >/dev/null
    tofu validate
    tofu test
  )
done
