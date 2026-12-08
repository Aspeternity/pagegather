#!/usr/bin/env bash
set -euo pipefail

tag=$GITHUB_REF_NAME
repo=${GITHUB_REPOSITORY,,}
image=ghcr.io/$repo
number='(0|[1-9][0-9]*)'
stable="v$number\.$number\.$number"
prerelease='-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*'

if [[ ! $tag =~ ^$stable($prerelease)?$ ]]; then
  echo "Skipping image publication for unsupported tag: $tag"
  exit 0
fi

printf '%s\n' "$GHCR_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
token=$(curl -fsS --retry 3 --max-time 30 --user "$GITHUB_ACTOR:$GHCR_TOKEN" --get \
  --data-urlencode 'service=ghcr.io' --data-urlencode "scope=repository:$repo:pull" \
  https://ghcr.io/token | jq -er '.token // .access_token | select(type == "string" and length > 0)')

# Only a missing manifest permits publishing a new tag. Auth and registry errors stop the job.
manifest_digest() {
  local ref=$1 response status digest
  response=$(curl -sS --retry 3 --max-time 30 --head --write-out '%{http_code}' \
    -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://ghcr.io/v2/$repo/manifests/$ref") || return 1
  status=${response: -3}
  case $status in
    404) return 0 ;;
    200)
      digest=$(awk 'tolower($1) == "docker-content-digest:" { sub(/\r$/, "", $2); print $2 }' <<< "$response")
      if [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]]; then
        printf '%s\n' "$digest"
        return 0
      fi
      ;;
  esac
  echo "Could not read the manifest digest for $image:$ref (HTTP $status)." >&2
  return 1
}

verify_pull() {
  local ref=$1 expected=$2 output
  output=$(docker pull "$ref")
  printf '%s\n' "$output"
  if ! grep -Fxq "Digest: $expected" <<< "$output"; then
    echo "Digest mismatch for $ref. Expected $expected." >&2
    return 1
  fi
}

versioned=$image:$tag
digest=$(manifest_digest "$tag")
if [[ -z $digest ]]; then
  docker buildx build --push --tag "$versioned" \
    --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --label "org.opencontainers.image.version=$tag" .
  digest=$(manifest_digest "$tag")
  if [[ -z $digest ]]; then
    echo "Published tag $versioned is missing from GHCR." >&2
    exit 1
  fi
else
  echo "Reusing published image $versioned at $digest."
fi
verify_pull "$versioned" "$digest"

if [[ ! $tag =~ ^$stable$ ]]; then
  echo "Published prerelease $versioned at $digest."
  exit 0
fi

latest_digest=$(manifest_digest latest)
if [[ -n $latest_digest && $latest_digest != "$digest" ]]; then
  current=$image@$latest_digest
  docker pull --quiet "$current"
  current_version=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$current")
  if [[ ! $current_version =~ ^$stable$ ]]; then
    echo "Cannot determine the current stable version of $image:latest ($latest_digest)." >&2
    exit 1
  fi
  if [[ $tag == "$current_version" ]]; then
    echo "$versioned and $image:latest claim the same version with different digests." >&2
    exit 1
  fi
  newest=$(printf '%s\n' "$tag" "$current_version" | LC_ALL=C sort -V | tail -n 1)
  if [[ $newest == "$current_version" ]]; then
    echo "Kept latest at $current_version ($latest_digest) after verifying $versioned ($digest)."
    exit 0
  fi
fi

if [[ $latest_digest != "$digest" ]]; then
  image_version=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$versioned")
  if [[ $image_version != "$tag" ]]; then
    echo "Cannot promote $versioned because its image version label does not match." >&2
    exit 1
  fi
  docker buildx imagetools create --prefer-index=false --tag "$image:latest" "$image@$digest"
fi
verify_pull "$image:latest" "$digest"
echo "Verified $versioned and $image:latest at $digest."
