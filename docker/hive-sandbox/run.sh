#!/bin/sh
# Start the demo container from the hive-sandbox base image.
# 1 CPU, 2 GB RAM, memory+swap equal to RAM, no extra privileges, no docker.sock.
# Requests --storage-opt size=3G. If the daemon rejects it, or accepts it without
# capping the filesystem, the script says so and still starts. A real cap does
# not cover the bind-mounted project directory.
set -eu

cd "$(dirname "$0")"

IMAGE="${HIVE_SANDBOX_IMAGE:-hive-sandbox-base}"
NAME="${HIVE_SANDBOX_CONTAINER:-hive-sandbox-demo}"
PROJECT_DIR="${SANDBOX_PROJECT_DIR:-}"

case "$IMAGE" in
  hive-sandbox-*) ;;
  *)
    echo "image name must start with hive-sandbox-: $IMAGE" >&2
    exit 1
    ;;
esac

case "$NAME" in
  hive-sandbox-*) ;;
  *)
    echo "container name must start with hive-sandbox-: $NAME" >&2
    exit 1
    ;;
esac

if [ -z "$PROJECT_DIR" ]; then
  echo "Set SANDBOX_PROJECT_DIR to the project directory to mount at /workspace." >&2
  exit 1
fi

case "$PROJECT_DIR" in
  *'
'*)
    echo "SANDBOX_PROJECT_DIR must not contain a newline." >&2
    exit 1
    ;;
esac

if [ ! -d "$PROJECT_DIR" ]; then
  echo "SANDBOX_PROJECT_DIR is not a directory: $PROJECT_DIR" >&2
  exit 1
fi

PROJECT_DIR=$(CDPATH= cd -- "$PROJECT_DIR" && pwd)

GATEWAY_PORT="${SANDBOX_GATEWAY_PORT:-13500}"
case "$GATEWAY_PORT" in
  ''|*[!0-9]*)
    echo "SANDBOX_GATEWAY_PORT must be a number: $GATEWAY_PORT" >&2
    exit 1
    ;;
  3100|8083|55320|55321|55322|55323|55324|55325|55326|55327|55328|55329)
    echo "Refusing to publish port $GATEWAY_PORT: Closelook already uses it." >&2
    exit 1
    ;;
esac

if [ -n "${SANDBOX_ID:-}" ] && [ -z "${SANDBOX_PREVIEW_HOST:-}" ]; then
  SANDBOX_PREVIEW_HOST="${SANDBOX_ID}.sbx.localhost"
fi

# Docker parses --mount as CSV. Quote the whole src=... field so a comma or a
# quote in the path stays inside that field.
csv_field() {
  quoted=$(printf '%s' "$1" | sed 's/"/""/g')
  printf '"%s"' "$quoted"
}

MOUNT_SPEC=$(printf 'type=bind,%s,dst=/workspace' "$(csv_field "src=${PROJECT_DIR}")")

if docker container inspect "$NAME" >/dev/null 2>&1; then
  echo "Container $NAME already exists. Remove only that container: docker rm -f $NAME" >&2
  exit 1
fi

bundle_agent() {
  # The script already cd'd into docker/hive-sandbox.
  root=$(CDPATH= cd -- "$(pwd)/../.." && pwd)
  if ! command -v bun >/dev/null 2>&1; then
    echo "bun is required to bundle the hive-sandbox agent before the image build." >&2
    exit 1
  fi
  echo "Bundling hive-sandbox agent"
  (cd "$root/packages/hive-sandbox-agent" && bun run bundle)
}

bundle_agent

echo "Building $IMAGE"
docker build -t "$IMAGE" .

# $1 = disk requests --storage-opt size=3G. Anything else starts without it.
run_container() {
  if [ "${1:-}" = "disk" ]; then
    docker run -d \
      --name "$NAME" \
      --cpus=1 \
      --memory=2g \
      --memory-swap=2g \
      --security-opt no-new-privileges:true \
      --init \
      --mount "$MOUNT_SPEC" \
      -w /workspace \
      -p "127.0.0.1:${GATEWAY_PORT}:${GATEWAY_PORT}" \
      -e "SANDBOX_GATEWAY_PORT=${GATEWAY_PORT}" \
      -e "SANDBOX_ID=${SANDBOX_ID:-}" \
      -e "SANDBOX_SESSION_SECRET=${SANDBOX_SESSION_SECRET:-}" \
      -e "SANDBOX_PREVIEW_HOST=${SANDBOX_PREVIEW_HOST:-}" \
      -e "SANDBOX_MANAGER_INTERNAL_URL=${SANDBOX_MANAGER_INTERNAL_URL-}" \
      --storage-opt size=3G \
      "$IMAGE"
  else
    docker run -d \
      --name "$NAME" \
      --cpus=1 \
      --memory=2g \
      --memory-swap=2g \
      --security-opt no-new-privileges:true \
      --init \
      --mount "$MOUNT_SPEC" \
      -w /workspace \
      -p "127.0.0.1:${GATEWAY_PORT}:${GATEWAY_PORT}" \
      -e "SANDBOX_GATEWAY_PORT=${GATEWAY_PORT}" \
      -e "SANDBOX_ID=${SANDBOX_ID:-}" \
      -e "SANDBOX_SESSION_SECRET=${SANDBOX_SESSION_SECRET:-}" \
      -e "SANDBOX_PREVIEW_HOST=${SANDBOX_PREVIEW_HOST:-}" \
      -e "SANDBOX_MANAGER_INTERNAL_URL=${SANDBOX_MANAGER_INTERNAL_URL-}" \
      "$IMAGE"
  fi
}

# 3 GiB plus 64 MiB, in 1 KiB blocks. A real 3 GiB cap stays under this.
# A 4 GiB cutoff called a larger disk "within the cap".
DISK_CAP_KIB=$((3 * 1024 * 1024 + 64 * 1024))

# Some daemons store size=3G and do not apply a quota. df is the check.
report_disk() {
  if [ "${1:-}" != "requested" ]; then
    echo "Disk limit: not applied. The container is running without --storage-opt size=3G."
    return
  fi
  kb=$(docker exec "$NAME" df -P / | awk 'NR==2 { print $2 }' || true)
  case "${kb:-}" in
    ''|*[!0-9]*)
      echo "Disk limit: docker accepted --storage-opt size=3G. Could not read the root filesystem size."
      ;;
    *)
      if [ "$kb" -gt "$DISK_CAP_KIB" ]; then
        echo "Disk limit: docker accepted --storage-opt size=3G, but the root filesystem is ${kb}K, so this daemon did not enforce it."
      else
        echo "Disk limit: root filesystem is ${kb}K, within the 3 GiB cap."
      fi
      ;;
  esac
  echo "The cap, when it exists, does not cover the bind-mounted /workspace."
}

report_workspace() {
  usage=$(docker exec "$NAME" du -sh /workspace 2>/dev/null || true)
  if [ -n "$usage" ]; then
    printf 'Workspace: %s\n' "$usage"
  else
    echo "Workspace: could not measure /workspace. Run: docker exec $NAME du -sh /workspace" >&2
  fi
}

log=$(mktemp)
disk_state=rejected
if run_container disk >"$log" 2>&1; then
  cat "$log"
  disk_state=requested
else
  status=$?
  cat "$log" >&2
  if grep -Eqi 'storage-opt|storage opt|pquota|xfs quota|quota' "$log"; then
    echo "Disk limit: the daemon rejected --storage-opt size=3G. Starting without it." >&2
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    set +e
    run_container
    status=$?
    set -e
    if [ "$status" -ne 0 ]; then
      echo "Failed to start $NAME without the disk limit." >&2
      exit "$status"
    fi
    disk_state=rejected
  else
    rm -f "$log"
    echo "Failed to start $NAME." >&2
    exit "$status"
  fi
fi
rm -f "$log"
report_disk "$disk_state"
report_workspace

echo "Started $NAME from $IMAGE. $PROJECT_DIR -> /workspace"
echo "Gateway 127.0.0.1:${GATEWAY_PORT} -> container ${GATEWAY_PORT}. next dev stays on 127.0.0.1:3000 inside the container."
if [ -n "${SANDBOX_ID:-}" ] && [ -n "${SANDBOX_SESSION_SECRET:-}" ]; then
  echo "Preview: http://${SANDBOX_PREVIEW_HOST}:${GATEWAY_PORT}"
  echo "Agent: ws://${SANDBOX_PREVIEW_HOST}:${GATEWAY_PORT}/_agent"
else
  echo "SANDBOX_ID or SANDBOX_SESSION_SECRET is unset. The agent stays idle and does not start next dev."
fi
