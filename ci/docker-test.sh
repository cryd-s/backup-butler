#!/usr/bin/env bash
# The image for the tests against real Docker (job `test` in .github/workflows/ci.yml): a small alpine, pinned by
# its checksum. Pulls it and names it in UB_TEST_DOCKER_IMAGE; UB_TEST_DOCKER=1 switches the tests on
# (server/src/docker/test-docker.ts). Only for CI (Linux with Docker). If the image is gone, the job fails here.
set -euo pipefail

: "${GITHUB_ENV:?GITHUB_ENV fehlt}"

image="alpine:3.23.0@sha256:51183f2cfa6320055da30872f211093f9ff1d3cf06f39a0bdb212314c5dc7375"

# One hiccup of the registry must not fail the job: a second try after a short pause.
docker pull "$image" >/dev/null || { sleep 15; docker pull "$image" >/dev/null; } \
  || { echo "FEHLER: das Bild $image für die Docker-Tests lässt sich nicht laden"; exit 1; }

docker version --format 'Docker {{.Server.Version}}, API {{.Server.APIVersion}}'
test -S /var/run/docker.sock || { echo "FEHLER: /var/run/docker.sock fehlt"; exit 1; }

{
  echo "UB_TEST_DOCKER=1"
  echo "UB_TEST_DOCKER_IMAGE=$image"
} >> "$GITHUB_ENV"
