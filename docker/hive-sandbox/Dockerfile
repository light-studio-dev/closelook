# Base image for a hive-sandbox container (CLOS-7, agent from CLOS-8 and CLOS-9).
# Node.js, Bun 1.3.1, git, and the file agent at /opt/hive-sandbox/agent/agent.js.
# agent.js is produced by packages/hive-sandbox-agent `bun run bundle` before
# this build (run.sh and run.ps1 do that). It is not committed.
# /workspace is empty; the project directory is bind-mounted at run time.
# no-new-privileges, CPU, memory, and the disk limit are run flags
# (see run.sh and run.ps1). An image cannot set them.
#
# debian:bookworm-slim as of the CLOS-7 image. Bump the digest deliberately.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS fetch

ARG NODE_VERSION=22.23.5
ARG BUN_VERSION=1.3.1

# curl and unzip exist only in this stage. The final image does not contain them.
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl unzip; \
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
    mkdir -p /opt/node /opt/bun; \
    curl -fsSL --retry 5 -o /tmp/node.tar.gz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"; \
    echo "${node_sha}  /tmp/node.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1; \
    rm -rf /tmp/node.tar.gz /opt/node/share/man /opt/node/share/doc; \
    curl -fsSL --retry 5 -o /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${bun_target}.zip"; \
    echo "${bun_sha}  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bun; \
    mv "/tmp/bun/${bun_target}/bun" /opt/bun/bun; \
    rm -rf /tmp/bun /tmp/bun.zip

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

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
# WATCHPACK_POLLING is the interval in ms. `true` would mean five seconds.
ENV SANDBOX_WORKSPACE_DIR=/workspace \
    HOME=/home/sandbox \
    BUN_INSTALL_CACHE_DIR=/home/sandbox/.bun/install/cache \
    WATCHPACK_POLLING=1000 \
    CHOKIDAR_USEPOLLING=true \
    NEXT_TELEMETRY_DISABLED=1

COPY --from=fetch /opt/node/ /usr/local/
COPY --from=fetch /opt/bun/bun /usr/local/bin/bun

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      git \
      libstdc++6 \
      tini; \
    rm -rf /var/lib/apt/lists/*; \
    chmod 755 /usr/local/bin/bun; \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx; \
    test "$(node --version)" = "v${NODE_VERSION}"; \
    test "$(bun --version)" = "${BUN_VERSION}"; \
    node -e "if (typeof Bun !== 'undefined') process.exit(1)"; \
    bun -e "if (typeof Bun === 'undefined') process.exit(1)"; \
    git --version >/dev/null; \
    command -v bash >/dev/null; \
    if command -v curl >/dev/null 2>&1; then \
      echo "hive-sandbox: curl must not be in the final image" >&2; \
      exit 1; \
    fi; \
    if command -v unzip >/dev/null 2>&1; then \
      echo "hive-sandbox: unzip must not be in the final image" >&2; \
      exit 1; \
    fi; \
    if existing=$(getent passwd 1000); then \
      name=$(printf '%s' "$existing" | cut -d: -f1); \
      echo "hive-sandbox: uid 1000 is already used by '${name}'. Refusing to create user sandbox." >&2; \
      exit 1; \
    fi; \
    if existing=$(getent group 1000); then \
      name=$(printf '%s' "$existing" | cut -d: -f1); \
      echo "hive-sandbox: gid 1000 is already used by group '${name}'. Refusing to create group sandbox." >&2; \
      exit 1; \
    fi; \
    groupadd --gid 1000 sandbox; \
    useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash sandbox; \
    test "$(id -u sandbox)" = "1000"; \
    mkdir -p /workspace /opt/hive-sandbox/agent /home/sandbox/.bun/install/cache; \
    chown -R sandbox:sandbox /workspace /home/sandbox; \
    chmod 755 /workspace /opt/hive-sandbox /opt/hive-sandbox/agent

COPY entrypoint.sh /usr/local/bin/hive-sandbox-entrypoint
# The agent belongs to root, so that project code cannot change it for the next start.
COPY agent.js /opt/hive-sandbox/agent/agent.js
# A Windows checkout can hand over CRLF line endings, and Linux then looks for an
# interpreter called "/bin/sh\r".
RUN sed -i 's/\r$//' /usr/local/bin/hive-sandbox-entrypoint \
 && chmod 755 /usr/local/bin/hive-sandbox-entrypoint \
 && chmod 644 /opt/hive-sandbox/agent/agent.js

USER sandbox
WORKDIR /workspace

# Windows bind mounts often show a different owner than uid 1000.
# Git refuses to touch such a repository unless the directory is marked safe.
# Files checked out on Windows have CRLF line endings. `autocrlf input` keeps git
# from showing all of them as changed.
# The last line fails the build when the entrypoint cannot run.
RUN git config --global --add safe.directory /workspace \
 && git config --global init.defaultBranch main \
 && git config --global core.autocrlf input \
 && hive-sandbox-entrypoint true

ENTRYPOINT ["hive-sandbox-entrypoint"]
# Without SANDBOX_ID and SANDBOX_SESSION_SECRET the agent stays idle so the
# container can still be entered with docker exec. The manager sets both.
# Bun reads .env and bunfig.toml of the folder it starts in. Started in /workspace,
# the agent would take over the settings of the project and run its preload scripts.
CMD ["sh", "-c", "cd /opt/hive-sandbox/agent && exec bun agent.js"]
