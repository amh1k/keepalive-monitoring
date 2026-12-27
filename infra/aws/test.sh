#!/usr/bin/env bash
# Checks the OpenTofu code in infra/aws without touching AWS: fmt, then init (no backend),
# validate and the mock-provider tests in each root, then the order of the probe's permissions.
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

# `tofu test` can't see in which order resources are created, but the graph can: one permission
# must depend on the other, or they run in parallel and AWS can answer with a conflict.
echo "== permission order"
graph=$(cd "$here/modules/probe" && tofu graph)
if ! grep -q '"\[root\] aws_lambda_permission.invoke (expand)" -> "\[root\] aws_lambda_permission.url (expand)"' <<<"$graph"; then
  echo "modules/probe: aws_lambda_permission.invoke must depend on aws_lambda_permission.url" >&2
  exit 1
fi
