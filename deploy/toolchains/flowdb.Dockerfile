# Boundry toolchain image for rkendel1/flow_db (FeltDB): everything its CI stages need (`node tools/ci.mjs list`),
# installed once at image build instead of in every job as GitHub-hosted runners do.
#   Rust 1.96 + wasm32-unknown-unknown, cargo-audit 0.23.0   (rust, rust-growth, native, packages, dependency-audit)
#   Node 26.15.0 (default) and 24.9.0 at /opt/node-24.9.0    (package tests run on both, as the GitHub matrix does)
#   Chromium for Playwright 1.62.1 with its OS libraries      (studio-browser, proof; must match flow_db's lockfile)
#     Playwright itself at /opt/pw, not on NODE_PATH (flow_db brings its own): the deploy smoke test launches it.
#     The same Chromium as /usr/bin/chromium: tests that look for a system browser (GitHub runners ship Chrome) find it.
#   pnpm 10.34.10, bun 1.5.0                                 (upgrade-lifecycle certifies npm, pnpm and bun)
# Every download is pinned and checksum- or integrity-verified. When flow_db changes one of these pins, change it here.
FROM mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
ARG NODE_VERSION=26.15.0
ARG NODE_SHA256=a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0
ARG NODE24_VERSION=24.9.0
ARG NODE24_SHA256=d57d6c28a35785f58f33899a0aa0bfc83f7a8ef4448b6cf3f7d0961efc7b9189
ARG RUSTUP_VERSION=1.28.2
ARG RUSTUP_SHA256=20a06e644b0d9bd2fbdbfd52d42540bdde820ea7df86e92e533c073da0cdd43c
ARG RUST_VERSION=1.96
ARG CARGO_AUDIT_VERSION=0.23.0
ARG PLAYWRIGHT_VERSION=1.62.1
ARG PNPM_VERSION=10.34.10
ARG BUN_VERSION=1.5.0
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin
RUN apt-get update -q && apt-get install -y -q --no-install-recommends build-essential pkg-config patch jq \
    && rm -rf /var/lib/apt/lists/* && cc --version | head -1 && jq --version
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca SSL_CERT_FILE=/run/secrets/build_ca CURL_CA_BUNDLE=/run/secrets/build_ca; fi; \
    set -eu; cd /tmp \
    && curl -fsSLo node.tar.gz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" \
    && echo "${NODE_SHA256}  node.tar.gz" | sha256sum -c - \
    && rm -rf /usr/lib/node_modules /usr/bin/node /usr/bin/npm /usr/bin/npx \
    && tar -xzf node.tar.gz -C /usr/local --strip-components=1 --no-same-owner && rm node.tar.gz \
    && node --version | grep -qx "v${NODE_VERSION}" \
    && curl -fsSLo node24.tar.gz "https://nodejs.org/dist/v${NODE24_VERSION}/node-v${NODE24_VERSION}-linux-x64.tar.gz" \
    && echo "${NODE24_SHA256}  node24.tar.gz" | sha256sum -c - \
    && mkdir -p "/opt/node-${NODE24_VERSION}" && tar -xzf node24.tar.gz -C "/opt/node-${NODE24_VERSION}" --strip-components=1 --no-same-owner && rm node24.tar.gz \
    && "/opt/node-${NODE24_VERSION}/bin/node" --version | grep -qx "v${NODE24_VERSION}" \
    && npm install -g --no-audit --no-fund "pnpm@${PNPM_VERSION}" "bun@${BUN_VERSION}" \
    && pnpm --version | grep -qx "${PNPM_VERSION}" && bun --version | grep -qx "${BUN_VERSION}" \
    && npm install --prefix /opt/pw --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" \
    && /opt/pw/node_modules/.bin/playwright install chromium && rm -rf /root/.npm \
    && chmod -R a+rX /opt/pw /ms-playwright "/opt/node-${NODE24_VERSION}" \
    && ln -s "$(ls -d /ms-playwright/chromium-*/chrome-linux*/chrome | head -1)" /usr/bin/chromium && /usr/bin/chromium --version
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca CURL_CA_BUNDLE=/run/secrets/build_ca CARGO_HTTP_CAINFO=/run/secrets/build_ca; fi; \
    set -eu; cd /tmp \
    && curl -fsSLo rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" \
    && echo "${RUSTUP_SHA256}  rustup-init" | sha256sum -c - && chmod +x rustup-init \
    && ./rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" --target wasm32-unknown-unknown && rm rustup-init \
    && cargo install --locked "cargo-audit@${CARGO_AUDIT_VERSION}" && rm -rf "$CARGO_HOME/registry" "$CARGO_HOME/git" \
    && rustc --version && cargo audit --version \
    && chmod -R a+rX "$RUSTUP_HOME" "$CARGO_HOME"
LABEL org.opencontainers.image.source=https://github.com/rkendel1/boundry-ci org.opencontainers.image.title="boundry toolchain: flowdb"
