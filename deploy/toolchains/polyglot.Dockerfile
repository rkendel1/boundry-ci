# Boundry toolchain image: polyglot. For repositories whose one CI job needs several languages at once
# (appboundry: Node, Python, Java, COBOL, Rust/wasm; authboundry: Node, Rust), with Chromium for browser tests.
# Node 22 is the default; put /opt/node24/bin first on PATH for Node 24. Rust and Python come from the official
# images, pinned by digest. Jobs run with a read-only root, so CARGO_HOME, npm, pnpm, pip and Maven must be pointed at
# a cache or /tmp by the pipeline.
FROM mirror.gcr.io/library/rust@sha256:e18a79fc84dfcfc3ab5ba72290398a644c135c97eaa881447fddc354ee4701a3 AS rust
FROM mirror.gcr.io/library/python@sha256:239247b4474bd06f64928957080b8b3f0e6b889288c1d1c9cbe77ad489628254 AS python
FROM mirror.gcr.io/library/docker@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker
FROM mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
ARG NODE22_VERSION=22.24.0
ARG NODE22_SHA256=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463
ARG NODE24_VERSION=24.24.0
ARG NODE24_SHA256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
ARG PNPM_VERSION=10.33.0
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=python /usr/local /opt/python
ENV RUSTUP_HOME=/usr/local/rustup CHROMIUM_PATH=/opt/chromium PLAYWRIGHT_BROWSERS_PATH=/ms-playwright JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    PATH=/opt/node22/bin:/opt/python/bin:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca SSL_CERT_FILE=/run/secrets/build_ca CURL_CA_BUNDLE=/run/secrets/build_ca; fi; \
    set -eu; export DEBIAN_FRONTEND=noninteractive \
    && apt-get update -q && apt-get install -y -q --no-install-recommends build-essential pkg-config libssl-dev ripgrep maven openjdk-17-jdk-headless gnucobol \
    && rm -rf /var/lib/apt/lists/* \
    && echo /opt/python/lib > /etc/ld.so.conf.d/python.conf && ldconfig \
    && rm -rf /usr/lib/node_modules /usr/bin/node /usr/bin/npm /usr/bin/npx && cd /tmp \
    && for n in "22 $NODE22_VERSION $NODE22_SHA256" "24 $NODE24_VERSION $NODE24_SHA256"; do set -- $n; \
         curl -fsSLo node.tar.gz "https://nodejs.org/dist/v$2/node-v$2-linux-x64.tar.gz"; echo "$3  node.tar.gz" | sha256sum -c -; \
         mkdir -p "/opt/node$1"; tar -xzf node.tar.gz -C "/opt/node$1" --strip-components=1 --no-same-owner; rm node.tar.gz; done \
    && npm install -g --no-audit --no-fund "pnpm@$PNPM_VERSION" && rm -rf /root/.npm \
    && rustup target add wasm32-unknown-unknown \
    && node --version && python3 --version && python3 -c 'import ssl, sqlite3' && java -version && cobc --version | head -1 && cargo --version \
    && ln -s "$(ls -d /ms-playwright/chromium-*/chrome-linux*/chrome)" /opt/chromium && /opt/chromium --version \
    && chmod -R a+rX /opt /usr/local/rustup /usr/local/cargo /ms-playwright
# At /opt/pw but not on NODE_PATH: repositories bring their own playwright-core and start Chromium from CHROMIUM_PATH.
# The deploy's smoke test uses this copy.
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm install --prefix /opt/pw --no-audit --no-fund playwright@1.63.0 && rm -rf /root/.npm && chmod -R a+rX /opt/pw
# The Docker client and compose plugin only: appboundry's tests render compose files with `docker compose config`, and
# skip without it. There is no daemon and no socket in a job, so nothing here can start a container.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN docker compose version
LABEL org.opencontainers.image.source=https://github.com/rkendel1/boundry-ci org.opencontainers.image.title="boundry toolchain: polyglot"
