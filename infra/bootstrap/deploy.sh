#!/usr/bin/env bash
# Deploys one release on the VM, as the deploy user (D39):  deploy.sh <release-dir> <image-tag>
# Migrations run before the API restarts, so a failed migration stops the deploy.
# Rollback: deploy.sh $KA_ROOT/releases/<older sha> sha-<older sha>.
# KA_DEPLOY_DRY_RUN=1 prints each docker command instead of running it;
# KA_DEPLOY_DRY_RUN_FAIL=<text> then fails the first docker command ending in <text> (tests).
# If any step fails, release.env and the current symlink go back to the previous release,
# and, if containers were already being replaced, the previous release is brought back up.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: deploy.sh <release-dir> <image-tag>" >&2
  exit 2
fi
release_dir=$1
tag=$2
KA_ROOT=${KA_ROOT:-/opt/keepalive}
dry_run=${KA_DEPLOY_DRY_RUN:-0}

docker_cmd() {
  if [[ $dry_run == 1 ]]; then
    echo "docker $*"
    if [[ -n ${KA_DEPLOY_DRY_RUN_FAIL:-} && $* == *" $KA_DEPLOY_DRY_RUN_FAIL" ]]; then
      echo "dry run: failing docker $*" >&2
      return 1
    fi
  else
    docker "$@"
  fi
}

# The release's own folder, not the "current" link. Caddy and the collector mount their config from the release, and
# Compose recreates a container when a mount's path changes, but not when only the file behind the same path does.
compose() {
  docker_cmd compose -p keepalive \
    -f "$(readlink "$KA_ROOT/current")/infra/compose/docker-compose.prod.yml" \
    --env-file "$KA_ROOT/.env" --env-file "$KA_ROOT/release.env" "$@"
}

# Compose reads both, so switch them now and put the previous ones back on failure.
prev_env=""
[[ -f $KA_ROOT/release.env ]] && prev_env=$(<"$KA_ROOT/release.env")
prev_current=""
[[ -L $KA_ROOT/current ]] && prev_current=$(readlink "$KA_ROOT/current")

restore() {
  local status=$?
  [[ $status -eq 0 ]] && return
  trap - EXIT
  set +e
  echo "Deploy of $tag failed; restoring the previous release" >&2
  if [[ -n $prev_env ]]; then
    printf '%s\n' "$prev_env" > "$KA_ROOT/release.env"
  else
    rm -f "$KA_ROOT/release.env"
  fi
  if [[ -n $prev_current ]]; then
    ln -sfn "$prev_current" "$KA_ROOT/current"
  else
    rm -f "$KA_ROOT/current"
  fi
  if [[ $replacing == 1 && -n $prev_env && -n $prev_current ]]; then
    compose up -d --wait --remove-orphans
  fi
  exit "$status"
}
replacing=0
trap restore EXIT

echo "KA_IMAGE_TAG=$tag" > "$KA_ROOT/release.env"
ln -sfn "$release_dir" "$KA_ROOT/current"

compose pull
replacing=1
compose up -d --wait db redis
compose run --rm migrate
compose run --rm db-roles
compose up -d --wait --remove-orphans
trap - EXIT
docker_cmd image prune -f

# Keep the 5 newest releases (never the one just deployed).
if [[ -d $KA_ROOT/releases ]]; then
  current=$(readlink -f "$release_dir")
  # shellcheck disable=SC2012 # release names are commit shas
  ls -1t "$KA_ROOT/releases" | tail -n +6 | while read -r old; do
    [[ $(readlink -f "$KA_ROOT/releases/$old") == "$current" ]] && continue
    if [[ $dry_run == 1 ]]; then
      echo "rm -rf $KA_ROOT/releases/$old"
    else
      rm -rf "${KA_ROOT:?}/releases/$old"
    fi
  done
fi
echo "Deployed $tag from $release_dir"
