# dsh-hub — optional sync hub for dsh-workspace-sync
#
# Build from this directory (the build context is server/):
#   docker build -t dsh-hub server/
#
# Run with a token from a mounted file:
#   docker run -d --name dsh-hub \
#     -p 127.0.0.1:8787:8787 \
#     -v dsh-hub-data:/data \
#     -v "$PWD/.hub-token:/run/secrets/hub-token:ro" \
#     dsh-hub
#
# ...or with a Docker secret (Swarm / Compose `secrets:`):
#   printf '%s' "$(openssl rand -hex 32)" | docker secret create hub-token -
#   # a secret named `hub-token` is mounted at /run/secrets/hub-token, which is
#   # the default DSH_HUB_TOKEN_FILE below. For any other name, override it:
#   #   -e DSH_HUB_TOKEN_FILE=/run/secrets/<your-name>
#
# The image is stdlib-only: no npm install, no lockfile, no build step.

FROM node:22-alpine

# The hub runs unprivileged; /data must stay writable by that user.
RUN addgroup -S -g 10001 hub \
 && adduser -S -u 10001 -G hub -h /data -s /sbin/nologin hub \
 && mkdir -p /app /data \
 && chown -R hub:hub /app /data

WORKDIR /app

# Only the dependency-free server is needed in the image.
COPY --chown=hub:hub hub.mjs /app/hub.mjs

USER hub:hub

ENV NODE_ENV=production \
    DSH_HUB_PORT=8787 \
    DSH_HUB_DATA=/data \
    DSH_HUB_TOKEN_FILE=/run/secrets/hub-token

# objects/ and repos/ live here; mount a volume to persist mirrors.
VOLUME /data
EXPOSE 8787

# Inside the container the server must accept connections from the Docker network,
# so an explicit --host 0.0.0.0 is passed. Who can reach it is still decided by the
# host-side publish (use -p 127.0.0.1:8787:8787 unless you intend to serve the LAN).
# Refuses to start if DSH_HUB_TOKEN_FILE is missing or empty.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.DSH_HUB_PORT||8787)+'/hub/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/hub.mjs", "--host", "0.0.0.0"]
