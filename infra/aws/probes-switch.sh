#!/usr/bin/env bash
# Kill switch for the probe Lambdas: `off` sets reserved concurrency to 0 in every region, so
# every call is refused (and not billed); `on` removes that limit. Takes effect in seconds.
# A later deploy (tofu apply in infra/aws/probes) restores the configured concurrency, so pause
# deploys while the probes are off.
#   usage: AWS_PROFILE=keepalive infra/aws/probes-switch.sh off|on|status
set -euo pipefail

fn=keepalive-probe
regions=(eu-central-1 us-east-1 ap-southeast-1) # fra, iad, sin

case ${1:-} in
off)
  for r in "${regions[@]}"; do
    aws lambda put-function-concurrency --region "$r" --function-name "$fn" \
      --reserved-concurrent-executions 0 >/dev/null
    echo "$r: off"
  done
  ;;
on)
  for r in "${regions[@]}"; do
    aws lambda delete-function-concurrency --region "$r" --function-name "$fn"
    echo "$r: on (no reserved limit; the next deploy sets the configured one)"
  done
  ;;
status)
  for r in "${regions[@]}"; do
    c=$(aws lambda get-function-concurrency --region "$r" --function-name "$fn" \
      --query ReservedConcurrentExecutions --output text 2>/dev/null || echo "no function")
    echo "$r: reserved concurrency ${c/None/unset}"
  done
  ;;
*)
  echo "usage: $0 off|on|status" >&2
  exit 2
  ;;
esac
