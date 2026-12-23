# Pi Roam Tasks: containerized Pi Roam server + the roam.task plugin (external task API).
#
# Pi Roam is built from its source checkout (there is no official Pi Roam image). Node >= 26.15.1 is required.
# Override the base image/ref as needed:
#   docker build --build-arg NODE_IMAGE=node:26-bookworm-slim --build-arg PI_REF=<commit-or-tag> -t pi-roam .

ARG NODE_IMAGE=node:26-bookworm-slim

# ---------- builder: build Pi Roam from source ----------
FROM ${NODE_IMAGE} AS builder
ARG PI_REPO=https://github.com/earendil-works/pi.git
ARG PI_REF=main

# git/curl/ca-certificates for fetching; build toolchain for native deps and the pi-env daemon (Rust).
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git python3 make g++ pkg-config \
	&& rm -rf /var/lib/apt/lists/*
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
ENV PATH="/root/.cargo/bin:${PATH}"

WORKDIR /opt/pi
# Shallow clone of the pinned ref; pass a commit/tag in PI_REF for reproducible builds.
RUN git clone --depth 1 --branch "${PI_REF}" "${PI_REPO}" . \
	|| (git clone "${PI_REPO}" . && git checkout "${PI_REF}")
RUN npm ci --ignore-scripts \
	&& npm run hydrate:model-data \
	&& npm run build \
	&& (cd packages/env && npm run build:daemon)

# ---------- runtime: Pi Roam + task plugin ----------
FROM ${NODE_IMAGE}
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git openssh-client \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd -m -u 10001 -U pi \
	&& mkdir -p /data/pi /opt/pi-roam \
	&& chown -R pi:pi /data /opt/pi-roam

COPY --from=builder /opt/pi /opt/pi
COPY plugin /opt/pi-roam/plugin
COPY scripts/entrypoint.sh /usr/local/bin/pi-roam-entrypoint
RUN chmod 0755 /usr/local/bin/pi-roam-entrypoint \
	&& printf '#!/bin/sh\nexec node --conditions=source --disable-warning=ExperimentalWarning /opt/pi/apps/roam/src/bin.ts "$@"\n' > /usr/local/bin/pi-roam \
	&& chmod 0755 /usr/local/bin/pi-roam

USER pi
ENV PI_DATA_DIR=/data/pi \
	PI_HOST=0.0.0.0 \
	PI_PORT=8799 \
	NODE_ENV=production

# Pi Roam's stores, secrets, sessions and (with --dir) configuration/plugins all live in PI_DATA_DIR.
# /home/pi/.config/pi holds the agents' files on This device (AGENTS.md, mcp.json, skills/, prompts/).
VOLUME ["/data", "/home/pi/.config/pi"]
EXPOSE 8799

ENTRYPOINT ["/usr/local/bin/pi-roam-entrypoint"]
