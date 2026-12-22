#!/bin/sh
# Refuses to run as root, then starts the container command under tini, which
# passes signals on and clears away finished processes.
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

# Every process of this user can read the environment of process 1, project code
# included. So the session secret goes to the agent on stdin, and `exec` leaves
# no process that still has it in its environment. This needs a container
# without `docker run --init`, which would keep its own copy as process 1.
if [ -n "${SANDBOX_SESSION_SECRET:-}" ]; then
  secret=$SANDBOX_SESSION_SECRET
  unset SANDBOX_SESSION_SECRET
  export SANDBOX_SESSION_SECRET_STDIN=1
  exec tini -- "$@" <<SECRET
$secret
SECRET
fi

exec tini -- "$@"
