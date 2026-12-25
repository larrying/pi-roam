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
# Mirrors used for the build (networks where npmjs.org / rustup.rs / crates.io are slow).
ARG NPM_REGISTRY=https://repo.huaweicloud.com/repository/npm/
ARG RUSTUP_DIST_SERVER=https://rsproxy.cn
ARG RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup
ARG CRATES_MIRROR=sparse+https://rsproxy.cn/index/
ARG RUSTUP_INIT_URL=https://rsproxy.cn/rustup-init.sh

# git/curl/ca-certificates for fetching; build toolchain for native deps and the pi-env daemon (Rust).
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git python3 make g++ pkg-config \
	&& rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/root/.rustup \
	CARGO_HOME=/root/.cargo \
	RUSTUP_DIST_SERVER=${RUSTUP_DIST_SERVER} \
	RUSTUP_UPDATE_ROOT=${RUSTUP_UPDATE_ROOT}
RUN curl --proto '=https' --tlsv1.2 -sSf "${RUSTUP_INIT_URL}" | sh -s -- -y --profile minimal --default-toolchain stable
ENV PATH="/root/.cargo/bin:${PATH}"
RUN printf '[source.crates-io]\nreplace-with = "mirror"\n[source.mirror]\nregistry = "%s"\n' "${CRATES_MIRROR}" > /root/.cargo/config.toml

WORKDIR /opt/pi
# Shallow clone of the pinned ref; pass a commit/tag in PI_REF for reproducible builds.
RUN git clone --depth 1 --branch "${PI_REF}" "${PI_REPO}" . \
	|| (git clone "${PI_REPO}" . && git checkout "${PI_REF}")
RUN npm config set registry "${NPM_REGISTRY}" \
	&& npm ci --ignore-scripts --no-audit --no-fund \
	&& npm run hydrate:model-data \
	&& npm run build \
	&& (cd packages/env && npm run build:daemon)

# Slim what the runtime stage copies: strip and keep only the pi-env daemon binary (the Rust target tree is
# hundreds of MB of build artifacts), reinstall production dependencies only (the server runs the TypeScript
# sources directly with Node's type stripping), drop docs/tests/examples and non-roam apps, VCS metadata and
# source maps. `npm prune` can stall in npm 12; a clean `npm ci --omit=dev` is faster and deterministic.
# Backport the --host/--public-host behaviour to v1.11.0 checkouts (main already supports it; the script no-ops there).
COPY scripts/compat-v1.11.0.mjs /usr/local/bin/compat-v1.11.0.mjs
RUN node /usr/local/bin/compat-v1.11.0.mjs /opt/pi \
	&& mkdir -p /opt/pi-env-daemon \
	&& cp packages/env/daemon/target/debug/pi-env /opt/pi-env-daemon/pi-env \
	&& strip --strip-all /opt/pi-env-daemon/pi-env \
	&& rm -rf .git packages/env/daemon/target \
	&& rm -rf node_modules \
	&& npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
	&& find node_modules -name '*.map' -delete \
	&& find node_modules \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
	&& find node_modules -type d \( -name docs -o -name doc -o -name test -o -name tests -o -name __tests__ -o -name example -o -name examples \) -prune -exec rm -rf {} + \
	&& find apps packages -type d \( -name test -o -name tests -o -name bench -o -name __tests__ -o -name example -o -name examples \) -prune -exec rm -rf {} + \
	&& rm -rf apps/roam/docs packages/*/docs apps/*/docs \
	&& rm -rf apps/p2 apps/p2-mac apps/roam-mac apps/roam-windows \
	&& rm -rf node_modules/@earendil-works/gondolin node_modules/@earendil-works/gondolin-krun-runner-* node_modules/pi-extension-* \
	&& rm -rf node_modules/.cache

# ---------- runtime: Pi Roam + task plugin ----------
FROM ${NODE_IMAGE}
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git openssh-client \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd -m -u 10001 -U pi \
	&& mkdir -p /data/pi /workspace /opt/pi-roam /home/pi/.config/pi \
	&& chown -R pi:pi /data /workspace /opt/pi-roam /home/pi/.config

COPY --from=builder /opt/pi /opt/pi
COPY --from=builder --chmod=0755 /opt/pi-env-daemon/pi-env /opt/pi/packages/env/daemon/target/debug/pi-env
COPY plugins/roam-task /opt/pi-roam/plugins/roam-task
COPY plugins/owner-login /opt/pi-roam/plugins/owner-login
COPY scripts/set-owner-password.mjs /opt/pi-roam/scripts/set-owner-password.mjs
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
