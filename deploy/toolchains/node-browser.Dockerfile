# Boundry toolchain image: Node 26 + Playwright 1.63 Chromium with its OS libraries, for browser tests.
# GitHub-hosted runners reinstall Chromium and its apt dependencies in every job that needs a browser
# (feltkit's test and e2e jobs did, on every run); here that happens once, at image build, pinned by digest.
# Base: Microsoft's Playwright image (browsers + libraries). Node 26 from nodejs.org, checksum-verified.
# NODE_PATH makes `playwright` resolvable without touching the repository's lockfile.
FROM mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
ARG NODE_VERSION=26.15.0
ARG NODE_SHA256=a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0
ARG PLAYWRIGHT_VERSION=1.63.0
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright NODE_PATH=/opt/pw/node_modules
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca SSL_CERT_FILE=/run/secrets/build_ca CURL_CA_BUNDLE=/run/secrets/build_ca; fi; \
    set -eu; cd /tmp \
    && curl -fsSLo node.tar.gz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" \
    && echo "${NODE_SHA256}  node.tar.gz" | sha256sum -c - \
    && rm -rf /usr/lib/node_modules /usr/bin/node /usr/bin/npm /usr/bin/npx \
    && tar -xzf node.tar.gz -C /usr/local --strip-components=1 --no-same-owner && rm node.tar.gz \
    && node --version | grep -qx "v${NODE_VERSION}" \
    && npm install --prefix /opt/pw --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" && rm -rf /root/.npm \
    && chmod -R a+rX /opt/pw /ms-playwright
# GitHub-hosted runners have it and the base image does not; feltkit's workspace test applies its patches with it.
RUN apt-get update -q && apt-get install -y -q --no-install-recommends patch && rm -rf /var/lib/apt/lists/* && patch --version | head -1
LABEL org.opencontainers.image.source=https://github.com/rkendel1/boundry-ci org.opencontainers.image.title="boundry toolchain: node-browser"
