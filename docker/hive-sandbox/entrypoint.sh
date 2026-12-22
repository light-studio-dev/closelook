#!/bin/sh
# Refuses to run as root, then execs the container command.
# The default command is the hive-sandbox agent (file operations and watch).
# Commands, the dev task, the terminal, and the preview proxy are not in this
# process yet: pass them as the container command if you need a shell.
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
