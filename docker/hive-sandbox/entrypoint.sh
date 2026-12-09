#!/bin/sh
# Refuses to run as root, then execs the container command.
# The default command is the hive-sandbox agent: files, commands, the dev
# task, the terminal, and the preview gateway on SANDBOX_GATEWAY_PORT.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  echo "hive-sandbox: refusing to start as root" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  echo "hive-sandbox: no command given" >&2
  exit 1
fi

exec "$@"
