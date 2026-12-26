#!/usr/bin/env bash
# Decides whether a push to v2 needs a deploy. Prints deploy=false only when the last deploy finished
# completely and everything since its commit is documentation; prints deploy=true in every other case,
# errors included. The reason goes to stderr. A rollback by hand on the server isn't seen here: after
# one, a documentation push changes nothing in production.
#
# Usage: GITHUB_REPOSITORY=owner/repo GH_TOKEN=... needs-deploy.sh <commit>
# Needs the full git history. deploy.yml records each complete deploy as a deployment to the
# `released` environment; GitHub records every job that reaches `production` the same way.
set -euo pipefail

head=$1

deploy() {
  echo "Deploy: $1." >&2
  echo "deploy=true"
  exit 0
}

# The newest deployment to an environment, whatever its state, as "<id> <commit> <created at>".
# Empty if there is none. Every page is read, because GitHub doesn't document the list's order.
newest() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/deployments?environment=$1&per_page=100" |
    jq -rs 'add | sort_by(.created_at, .id) | last // empty | "\(.id) \(.sha) \(.created_at)"'
}

released=$(newest released) || deploy "the released deployments can't be read"
[ -n "$released" ] || deploy "no complete deploy is recorded"
read -r id commit released_at <<<"$released"

state=$(gh api --paginate "repos/$GITHUB_REPOSITORY/deployments/$id/statuses?per_page=100" |
  jq -rs 'add | sort_by(.created_at, .id) | last | .state') || deploy "the state of the last release can't be read"
[ "$state" = success ] || deploy "the last release record is not a success ($state)"

# A production job that started after the record may have been rejected, failed or applied in part,
# so what runs there is unknown. Its commit doesn't matter.
production=$(newest production) || deploy "the production deployments can't be read"
[ -n "$production" ] || deploy "no production deployment is recorded"
read -r _ production_commit production_at <<<"$production"
[[ $production_at < $released_at ]] || deploy "a production deployment started after the last complete deploy"
[ "$production_commit" = "$commit" ] || deploy "the last production deployment was for another commit"

[[ $commit =~ ^[0-9a-f]{40}$ ]] || deploy "the released commit is not a commit id"
git cat-file -e "$commit^{commit}" 2>/dev/null || deploy "commit $commit is not in this repository"

# Documentation is docs/ and the .md files at the top level. An .md file in any other folder counts
# as code: the images and the VM copy whole folders. git compares the two trees itself, so a renamed
# file counts under its old and its new name, and no file name is parsed here.
status=0
git diff --quiet "$commit" "$head" -- ':/' ':(top,exclude,glob)docs/**' ':(top,exclude,glob)*.md' || status=$?
case $status in
  0) ;;
  1) deploy "files other than documentation changed since $commit" ;;
  *) deploy "git can't compare $commit with $head" ;;
esac

echo "No deploy: only documentation, or nothing, changed since $commit was released." >&2
echo "deploy=false"
