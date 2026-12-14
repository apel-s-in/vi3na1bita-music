#!/usr/bin/env bash
set -euo pipefail
branch="${1:?target branch required}"
git check-ref-format "refs/heads/$branch" >/dev/null
for attempt in 1 2 3; do
  git fetch origin "refs/heads/$branch"
  if ! git rebase FETCH_HEAD; then
    git rebase --abort
    echo "::error::Release conflicts with incoming changes. Resolve the conflict and rerun the release."
    exit 1
  fi
  # Recheck the version contract after integrating concurrent commits.
  node "$GITHUB_WORKSPACE/music/scripts/ci/sync-version.mjs" --check \
    --music-root="$GITHUB_WORKSPACE/music" --friends-root="$GITHUB_WORKSPACE/friends" \
    --games-root="$GITHUB_WORKSPACE/games" --war-hearts-root="$GITHUB_WORKSPACE/war_hearts"
  if git push origin "HEAD:refs/heads/$branch"; then exit 0; fi
  # Retry only if the remote moved since the fetch; auth/protection errors stop.
  fetched=$(git rev-parse FETCH_HEAD)
  remote=$(git ls-remote --exit-code origin "refs/heads/$branch" | cut -f1)
  if [[ "$remote" == "$fetched" ]]; then
    echo "::error::Push rejected without branch movement. Check token permissions and branch protection."
    exit 1
  fi
  echo "Remote branch moved; retry $attempt/3"
done
echo "::error::Branch kept changing; rerun release."
exit 1
