# syntax=docker/dockerfile:1

# ---- Build ----
FROM node:26-trixie-slim AS build
WORKDIR /app

# Only the server and web workspaces: the e2e workspace (Playwright) is not
# needed to build the image.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY e2e/package.json e2e/
COPY program/package.json program/
RUN npm ci --workspace=server --workspace=web --include-workspace-root

COPY tsconfig.base.json ./
COPY server server
COPY web web
RUN npm run build

# ---- Production dependencies of the server workspace only ----
FROM node:26-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY e2e/package.json e2e/
COPY program/package.json program/
RUN npm ci --omit=dev --workspace=server --include-workspace-root \
 && find node_modules -xtype l -delete

# ---- restic, checked against the checksum pinned here ----
# For linux/amd64, as the image (Unraid runs on x86-64). A failed download or
# an archive that does not match RESTIC_SHA256 fails the build. The tools stay
# in this stage.
#
# These two lines are the only place of the version and the checksum: job
# `test` in .github/workflows/ci.yml reads both from here, and
# server/src/deploy/restic-pin.test.ts ties the version to the server's. The
# checksum is the line for restic_0.20.0_linux_amd64.bz2 in the release's
# SHA256SUMS, whose signature SHA256SUMS.asc was checked on 2026-11-29 with
# the release key from https://restic.net/gpg-key-alex.asc, fingerprint
# CF8F 18F2 8445 7597 3F79 D4E1 91A6 868B D3F7 A907 (as in restic's
# installation docs); the GitHub API names the same digest for the asset.
# A new version needs both values again, checked the same way.
FROM debian:trixie-slim AS restic
ARG RESTIC_VERSION=0.20.0
ARG RESTIC_SHA256=0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7
RUN apt-get update \
 && apt-get install -y --no-install-recommends bzip2 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /restic
RUN set -eu; \
    file="restic_${RESTIC_VERSION}_linux_amd64.bz2"; \
    curl -fsSLO "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/$file"; \
    echo "${RESTIC_SHA256}  $file" | sha256sum --check --strict; \
    bunzip2 "$file"; \
    install -m 0755 "restic_${RESTIC_VERSION}_linux_amd64" /usr/local/bin/restic; \
    version="$(/usr/local/bin/restic version)"; \
    echo "$version"; \
    case "$version" in "restic ${RESTIC_VERSION} "*) ;; *) echo "restic meldet eine andere Version"; exit 1 ;; esac

# ---- rclone, checked against the checksum pinned here ----
# For linux/amd64, as the image. A failed download or an archive that does not
# match PIN_RCLONE_SHA256 fails the build. The tools stay in this stage.
#
# These two lines are the only place of the version and the checksum: job
# `test` in .github/workflows/ci.yml reads both from here, and
# server/src/deploy/rclone-pin.test.ts ties the version to the server's. The
# checksum is the line for rclone-v1.76.0-linux-amd64.zip in the release's
# SHA256SUMS, a clear-signed file whose signature was checked on 2026-11-30
# with gpg against the key with fingerprint
# FBF7 37EC E9F8 AB18 604B D2AC 9393 5E02 FF3B 54FA (Nick Craig-Wood, as named
# on https://rclone.org/release_signing/; the key came from
# keyserver.ubuntu.com).
# A new version needs both values again, checked the same way.
#
# The names begin with PIN_ and not with RCLONE_ because rclone reads a default
# for every flag from the environment as RCLONE_<FLAG>, and a build argument is
# an environment variable in the RUN commands of its stage: RCLONE_VERSION is
# rclone's flag --version and makes every rclone call there fail.
FROM debian:trixie-slim AS rclone
ARG PIN_RCLONE_VERSION=1.76.0
ARG PIN_RCLONE_SHA256=b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /rclone
RUN set -eu; \
    name="rclone-v${PIN_RCLONE_VERSION}-linux-amd64"; \
    curl -fsSLO "https://downloads.rclone.org/v${PIN_RCLONE_VERSION}/$name.zip"; \
    echo "${PIN_RCLONE_SHA256}  $name.zip" | sha256sum --check --strict; \
    unzip -q "$name.zip"; \
    install -m 0755 "$name/rclone" /usr/local/bin/rclone; \
    version="$(/usr/local/bin/rclone version)"; \
    echo "$version"; \
    case "$version" in "rclone v${PIN_RCLONE_VERSION}"*) ;; *) echo "rclone meldet eine andere Version"; exit 1 ;; esac

# ---- Runtime ----
FROM node:26-trixie-slim
# tini as the first process; openssh-client for ssh-keyscan (the host key of a target); tzdata, because without the zone files date and restic in the container use UTC
# (restic would sort the states into UTC days, and the server's time in the acceptance would be off by an hour).
# libvirt-clients for virsh (the app talks to libvirt through it, never a service: no recommends), see design 1 of stage 5.
# ca-certificates, because rclone (Go) takes the root certificates of the system and brings none of its own: without them every call to a target over HTTPS (OneDrive) fails.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates libvirt-clients openssh-client tini tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

ARG APP_VERSION=0.1.0-dev
ENV NODE_ENV=production \
    PORT=8484 \
    CONFIG_DIR=/config \
    WEB_DIR=/app/web/dist \
    RESTIC_BIN=/usr/local/bin/restic \
    RCLONE_BIN=/usr/local/bin/rclone \
    # 16 threads for file accesses instead of 4: an access that hangs keeps its thread until the disk answers (server/src/fs/bounded.ts).
    UV_THREADPOOL_SIZE=16 \
    APP_VERSION=${APP_VERSION}

COPY --from=restic /usr/local/bin/restic /usr/local/bin/restic
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=build /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
# The integration for Home Assistant: the app hands it out as a download (server/src/http/ha-routes.ts).
COPY homeassistant/custom_components/backup_butler /app/homeassistant/custom_components/backup_butler
# The licence of the fonts the page ships (SIL OFL 1.1). npm ci puts the packages of the workspace web into the root's node_modules.
COPY --from=build /app/node_modules/@fontsource/red-hat-text/LICENSE /app/LIZENZEN/red-hat-text-OFL.txt
COPY --from=build /app/node_modules/@fontsource/sora/LICENSE /app/LIZENZEN/sora-OFL.txt
COPY licenses/ /app/LIZENZEN/

# Unraid shows this as the container's icon when its template names none (an installation made before the template had <Icon>).
LABEL net.unraid.docker.icon="http://127.0.0.1:8484/icon.png"

EXPOSE 8484
VOLUME /config

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["tini", "--"]
CMD ["node", "server/dist/main.js"]
