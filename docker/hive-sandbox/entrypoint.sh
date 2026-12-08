#!/bin/sh
# Placeholder until the in-container agent (CLOS-8, CLOS-9) replaces this command.
# Keeps the container up so `docker exec` can run bun install and bun run dev.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  echo "hive-sandbox: refusing to start as root" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- sleep infinity
fi

exec "$@"
