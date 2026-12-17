# dsh-hub — optional sync hub for `dsh-workspace-sync`

A tiny, dependency-free HTTP service that gives the DSH plugin **`dsh-workspace-sync`** a
second transport. The plugin's primary transport is a git remote; this hub exists for
machines that must not use one, and for large or binary payloads that are awkward in git.

* Node **>= 20**, ESM, **stdlib only** — no `npm install`, no lockfile, no build step.
* Content-addressed blob store (`sha256`), atomic writes.
* One shared bearer token, compared in constant time.
* Binds `127.0.0.1` by default; the network requires an explicit `--host 0.0.0.0`.
* The wire contract lives in [`../docs/HUB-API.md`](../docs/HUB-API.md).

## Quick start

```sh
# 1. create a token (any random string; keep it out of git)
openssl rand -hex 32 > ~/.dsh-hub-token
chmod 600 ~/.dsh-hub-token

# 2. run the hub
node server/hub.mjs --port 8787 --data ~/.dsh-hub --token-file ~/.dsh-hub-token

# 3. check it
curl -s http://127.0.0.1:8787/hub/v1/health
# {"ok":true,"version":"1.0.0","uptimeMs":12,"repos":[]}
```

`node server/hub.mjs --help` prints the full usage summary.

### Options

| Flag | Env fallback | Default | Meaning |
| --- | --- | --- | --- |
| `-p`, `--port <n>` | `DSH_HUB_PORT` | `8787` | TCP port (`0` = ephemeral, used by tests) |
| `--host <addr>` | — | `127.0.0.1` | Bind address; `0.0.0.0` exposes the hub |
| `-d`, `--data <dir>` | `DSH_HUB_DATA` | `~/.dsh-hub` | Data directory |
| `-t`, `--token-file <path>` | `DSH_HUB_TOKEN_FILE` | *(required)* | File holding the shared token |
| `--max-body-bytes <n>` | — | `67108864` | Request body cap; larger bodies get `413` |
| `-h`, `--help` | — | — | Usage |

Flags win over environment variables. The server **refuses to start** when no token file is
configured, when the file is missing, or when it is empty. The token is never logged.

### The two example invocations

**Localhost only** — the default, reachable solely from this machine:

```sh
node server/hub.mjs \
  --port 8787 \
  --data ~/.dsh-hub \
  --token-file ~/.dsh-hub-token
```

**LAN** — reachable by other machines on your private network. Exposing the hub is an
explicit choice, so `0.0.0.0` must be passed on the command line:

```sh
node server/hub.mjs \
  --host 0.0.0.0 \
  --port 8787 \
  --data /var/lib/dsh-hub \
  --token-file /etc/dsh-hub/token
```

The hub speaks plain HTTP. On a LAN, keep it behind a firewall, a private mesh VPN
(Tailscale/WireGuard), or a TLS-terminating reverse proxy such as Caddy or nginx — the
bearer token is the only access control and it travels in cleartext otherwise.

## Running the tests

```sh
node --test server/test/hub.test.mjs
```

The test starts the real CLI as a child process on port `0`, drives every route over HTTP,
then kills the process and removes its temp directory in `finally`. It never leaves a
listening socket behind.

## systemd unit

`/etc/systemd/system/dsh-hub.service`:

```ini
[Unit]
Description=dsh-hub — optional sync hub for dsh-workspace-sync
Documentation=file:/opt/dsh-hub/docs/HUB-API.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dsh-hub
Group=dsh-hub
WorkingDirectory=/opt/dsh-hub
ExecStart=/usr/bin/node /opt/dsh-hub/server/hub.mjs --port 8787 --data /var/lib/dsh-hub --token-file /etc/dsh-hub/token
Restart=on-failure
RestartSec=5s
# hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/dsh-hub
# the token file
LoadCredential=dsh-hub-token:/etc/dsh-hub/token

[Install]
WantedBy=multi-user.target
```

Setup:

```sh
sudo useradd --system --home /var/lib/dsh-hub --shell /usr/sbin/nologin dsh-hub
sudo install -d -o dsh-hub -g dsh-hub -m 0770 /var/lib/dsh-hub
sudo install -d -m 0750 /etc/dsh-hub
openssl rand -hex 32 | sudo tee /etc/dsh-hub/token >/dev/null
sudo chmod 600 /etc/dsh-hub/token
sudo systemctl daemon-reload && sudo systemctl enable --now dsh-hub
```

`LoadCredential=` also works without `ProtectHome=true`; with the credential in place you may
point `--token-file` at `%d/dsh-hub-token` if you prefer the systemd-managed copy.

## Dockerfile snippet

A ready-to-build [`Dockerfile`](./Dockerfile) ships in this directory. The essential shape:

```dockerfile
FROM node:22-alpine
RUN addgroup -S hub && adduser -S -G hub -h /data hub
WORKDIR /app
COPY hub.mjs /app/hub.mjs
USER hub
VOLUME /data        # objects/ + repos/ live here
EXPOSE 8787
ENV DSH_HUB_PORT=8787 DSH_HUB_DATA=/data DSH_HUB_TOKEN_FILE=/run/secrets/hub-token
CMD ["node", "/app/hub.mjs", "--host", "0.0.0.0"]
```

Build and run:

```sh
docker build -t dsh-hub server/

# token from a file on the host
docker run -d --name dsh-hub \
  -p 127.0.0.1:8787:8787 \
  -v dsh-hub-data:/data \
  -v "$PWD/.hub-token:/run/secrets/hub-token:ro" \
  dsh-hub

# or with Docker secrets / swarm
# printf '%s' "$(openssl rand -hex 32)" | docker secret create hub-token -
# (a secret named `hub-token` lands at /run/secrets/hub-token, matching the
#  image's default DSH_HUB_TOKEN_FILE)
```

Note the `-p 127.0.0.1:8787:8787` binding: even inside Docker, publish the port on loopback
unless you really intend to serve the LAN. The container's `CMD` passes an explicit
`--host 0.0.0.0` because that is what lets other *containers* on the same Docker network
reach it — the host-side publish still controls who outside Docker can connect.

## Backups and operations

The data directory is the entire state:

```
<data>/
  objects/<sha256[0:2]>/<sha256>     # immutable blobs, safe to copy/rsync at any time
  repos/<repo>/manifest.json         # current file table
  repos/<repo>/refs.json             # revision counter + change history
```

* Blobs are written to a temp file and `rename`d into place, so a crash never leaves a
  half-written object. Copying `objects/` is always safe.
* Back up the whole directory (or just `repos/` plus `objects/`). Restoring an older
  `refs.json` rewinds the revision counter; devices that had already advanced will then get
  a `409 stale-revision` and re-plan, which is safe.
* Run exactly **one** hub process per data directory. Concurrent writers across processes
  are not coordinated by the filesystem; see the concurrency notes in
  [`../docs/HUB-API.md`](../docs/HUB-API.md).

## Security notes

* The token is the only credential. Treat the data directory and token file as secrets:
  `chmod 600` the token, keep it out of version control.
* Requests are capped by `--max-body-bytes` (default 64 MiB). Lower it if your mirrors are
  small; raise it for very large binary payloads.
* `:repo` and `:hash` are validated against strict patterns and paths are checked for
  traversal before any filesystem access.
* There is no rate limiting or audit log. For anything beyond a trusted LAN, put a real
  reverse proxy in front of it.

## License

Part of the `dsh-workspace-sync` plugin; distributed under the same terms as that project.
