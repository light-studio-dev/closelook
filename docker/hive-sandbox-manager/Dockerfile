# hive-sandbox manager: creates, starts, stops, and removes the sandbox containers.
# Needs the image hive-sandbox-base and the bundle from packages/hive-sandbox-manager
# (`bun run bundle`). It reuses the sandbox image, so nothing is downloaded.
FROM hive-sandbox-base

# The Docker socket belongs to root. Whoever controls it is root on the Docker host
# anyway, so this container never runs project code and the sandboxes never see the socket.
USER root
WORKDIR /opt/hive-sandbox/manager
COPY manager.js ./

ENTRYPOINT ["tini", "--"]
CMD ["bun", "manager.js"]
