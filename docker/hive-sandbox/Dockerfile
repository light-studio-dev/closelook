# Base image for a hive-sandbox container (CLOS-7).
# Node.js, Bun 1.3.1, and git. The agent is not installed here:
# /opt/hive-sandbox/agent is reserved for CLOS-8 and CLOS-9.
# /workspace is empty; the project directory is bind-mounted at run time.
# no-new-privileges, CPU, memory, and the disk limit are run flags
# (see run.sh and run.ps1). An image cannot set them.

FROM debian:bookworm-slim

ARG NODE_VERSION=22.23.5
ARG BUN_VERSION=1.3.1

LABEL org.opencontainers.image.title="hive-sandbox-base" \
      org.opencontainers.image.description="hive-sandbox base image: Node.js, Bun, git, non-root user, directory for the agent." \
      org.opencontainers.image.source="https://github.com/light-studio-dev/closelook" \
      hive.sandbox.node.version="${NODE_VERSION}" \
      hive.sandbox.bun.version="${BUN_VERSION}"

# Bind mounts from Windows do not deliver inotify. Polling matches the
# contract default SANDBOX_WATCH_POLLING=true. The agent also sets these
# on the dev process; having them in the image makes a manual `bun run dev` work.
ENV SANDBOX_WORKSPACE_DIR=/workspace \
    HOME=/home/sandbox \
    BUN_INSTALL_CACHE_DIR=/home/sandbox/.bun/install/cache \
    WATCHPACK_POLLING=true \
    CHOKIDAR_USEPOLLING=true \
    NEXT_TELEMETRY_DISABLED=1

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      libstdc++6 \
      unzip; \
    rm -rf /var/lib/apt/lists/*; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) \
        node_arch=x64; \
        node_sha=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1; \
        bun_target=bun-linux-x64-baseline; \
        bun_sha=a0f95a79274c06c252cdaabf1d0e878e15d0d30679bf6752e0326ec141302323; \
        ;; \
      arm64) \
        node_arch=arm64; \
        node_sha=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3; \
        bun_target=bun-linux-aarch64; \
        bun_sha=65666a18439e891e5751b666103fe591a8519f11b66ec4bd8654c5515d4fff8a; \
        ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 -o /tmp/node.tar.gz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"; \
    echo "${node_sha}  /tmp/node.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1; \
    rm -f /tmp/node.tar.gz; \
    rm -rf /usr/local/share/man /usr/local/share/doc; \
    curl -fsSL --retry 5 -o /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${bun_target}.zip"; \
    echo "${bun_sha}  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bun; \
    mv "/tmp/bun/${bun_target}/bun" /usr/local/bin/bun; \
    chmod 755 /usr/local/bin/bun; \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx; \
    rm -rf /tmp/bun /tmp/bun.zip; \
    test "$(node --version)" = "v${NODE_VERSION}"; \
    test "$(bun --version)" = "${BUN_VERSION}"; \
    node -e "if (typeof Bun !== 'undefined') process.exit(1)"; \
    bun -e "if (typeof Bun === 'undefined') process.exit(1)"; \
    git --version >/dev/null; \
    command -v bash >/dev/null; \
    groupadd --gid 1000 sandbox; \
    useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash sandbox; \
    mkdir -p /workspace /opt/hive-sandbox/agent /home/sandbox/.bun/install/cache; \
    printf '%s\n' 'Reserved for the hive-sandbox agent. This base image does not include it.' \
      > /opt/hive-sandbox/agent/README; \
    chown -R sandbox:sandbox /workspace /opt/hive-sandbox /home/sandbox; \
    chmod 755 /workspace /opt/hive-sandbox /opt/hive-sandbox/agent

COPY entrypoint.sh /usr/local/bin/hive-sandbox-entrypoint
RUN chmod 755 /usr/local/bin/hive-sandbox-entrypoint

USER sandbox
WORKDIR /workspace

# Windows bind mounts often show a different owner than uid 1000.
# Git refuses to touch such a repository unless the directory is marked safe.
RUN git config --global --add safe.directory /workspace \
 && git config --global init.defaultBranch main

ENTRYPOINT ["hive-sandbox-entrypoint"]
CMD ["sleep", "infinity"]
