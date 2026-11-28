#!/usr/bin/env bash
# Starts the pinned S3-compatible test backend (Garage) in Docker and prints the variables the S3 specs read.
#   libs/server/storage/test-backend/start.sh        start (or restart with a clean store)
#   docker rm -f taleart-s3-test                     stop and discard
# Then: eval "$(libs/server/storage/test-backend/start.sh)"   or copy the printed exports.
set -euo pipefail

# Pinned by digest (Garage v2.6.0, multi-arch index). Bump both together, after the S3 specs pass on the new one.
IMAGE="dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013"
NAME="${S3_TEST_CONTAINER:-taleart-s3-test}"
PORT="${S3_TEST_PORT:-3900}"
HERE="$(cd "$(dirname "$0")" && pwd)"
BUCKET="taleart-test"
KEY_ID="GK000000000000000000000001"
KEY_SECRET="0000000000000000000000000000000000000000000000000000000000000002"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "127.0.0.1:${PORT}:3900" \
  -v "$HERE/garage.toml:/etc/garage.toml:ro" "$IMAGE" >/dev/null
garage() { docker exec "$NAME" /garage "$@"; }

for _ in $(seq 1 60); do garage status >/dev/null 2>&1 && break; sleep 1; done
NODE="$(garage node id -q 2>/dev/null | cut -d@ -f1)"
garage layout assign -z dc1 -c 1G "$NODE" >/dev/null
garage layout apply --version 1 >/dev/null
garage key import --yes -n taleart-test "$KEY_ID" "$KEY_SECRET" >/dev/null
garage bucket create "$BUCKET" >/dev/null
garage bucket allow --read --write --owner "$BUCKET" --key taleart-test >/dev/null

cat <<OUT
export S3_TEST_ENDPOINT=http://127.0.0.1:${PORT}
export S3_TEST_BUCKET=${BUCKET}
export S3_TEST_REGION=garage
export AWS_ACCESS_KEY_ID=${KEY_ID}
export AWS_SECRET_ACCESS_KEY=${KEY_SECRET}
OUT
