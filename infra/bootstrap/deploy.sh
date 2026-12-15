#!/usr/bin/env bash
# Deploys one release on the VM, as the deploy user (D39):  deploy.sh <release-dir> <image-tag>
# Migrations run before the API restarts, so a failed migration stops the deploy.
# Rollback: deploy.sh $KA_ROOT/releases/<older sha> sha-<older sha>.
# KA_DEPLOY_DRY_RUN=1 prints each docker command instead of running it.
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
  else
    docker "$@"
  fi
}

compose() {
  docker_cmd compose -p keepalive \
    -f "$KA_ROOT/current/infra/compose/docker-compose.prod.yml" \
    --env-file "$KA_ROOT/.env" --env-file "$KA_ROOT/release.env" "$@"
}

echo "KA_IMAGE_TAG=$tag" > "$KA_ROOT/release.env"
ln -sfn "$release_dir" "$KA_ROOT/current"

compose pull
compose up -d --wait db redis
compose run --rm migrate
compose run --rm db-roles
compose up -d --wait --remove-orphans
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
