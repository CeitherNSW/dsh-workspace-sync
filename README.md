# dsh-workspace-sync

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that
mirrors a machine's DSH home directory (`~/.dsh`) into a git repository and
pushes it to a credentialed remote, so sessions, settings and installed plugins
follow you between machines. It also ships an optional self-hosted **sync hub**
for machines that cannot reach a git remote.

Everything is local and one-way: `~/.dsh` → your repository. Nothing in the
repository can modify a local harness home.

---

## 中文快速上手

插件把本机 `~/.dsh`（会话、设置、已装插件）镜像到一个 git 工作区并推到远端仓库。
**不需要服务器**——一个私有 git 仓库即可；只有机器无法访问 git 远端时，才用内置的
自托管 hub（`server/hub.mjs`）。

1. **建仓库**：在 GitHub 建一个**私有**空仓库（如 `dsh-workspace-sync`）。
2. **装插件**：**Plugins → Add plugin** 选 `packages/` 目录；或执行
   `plugin_manager install_bundle <绝对路径>/packages`。
3. **填配置**：**设置 → 工作区同步**，填写
   - Git 远端：`git@github.com:<你>/dsh-workspace-sync.git`（或 HTTPS 地址）
   - 分支：`sync`（建议把镜像放独立分支，`main` 留给源码）
   - 访问令牌：HTTPS 远端时填（写入 harness 凭据库，不落盘）；SSH 远端留空
4. **点「立即同步」**；或打开「自动同步」，每轮对话结束及按固定间隔推送。

**换机器恢复**：本插件只推不拉。在新机器 `git clone --branch sync <仓库>`，把
`data/` 拷贝进 `~/.dsh` 即可（详见 [Restoring on a new machine](#7-restoring-on-a-new-machine)）。
`.credentials.yaml` 默认不同步，需要在新机器重新填令牌。

常见问题见下方 [Troubleshooting](#8-troubleshooting)（中文要点：多数失败会直接显示在
面板的红色错误区，按其提示处理后点「立即同步」重试即可）。

---

## 1. What server you need

There are three options. **You only need the first one if that is possible for
you**; the other two exist for restricted networks.

### Option A — a private git remote (recommended, no server to run)

Any host that speaks git over HTTPS or SSH:

| Host | Remote URL | Credential |
|---|---|---|
| GitHub | `https://github.com/<you>/dsh-workspace-sync.git` | fine-grained PAT, *Contents: read and write* |
| GitLab | `https://gitlab.com/<you>/dsh-workspace-sync.git` | project access token (`write_repository`) |
| Gitea / Forgejo | `https://git.example.com/<you>/dsh-workspace-sync.git` | access token |
| Bitbucket | `https://bitbucket.org/<you>/dsh-workspace-sync.git` | app password |
| any SSH host | `git@host:<you>/dsh-workspace-sync.git` | your existing SSH key |

Nothing to operate. The token is passed to `git` through the process
environment and a one-shot credential helper — never on the command line, never
written to disk, and redacted from logs.

### Option B — the bundled sync hub (self-hosted)

Needed when machines may not hold a repository token, or when a proxy blocks
git over HTTPS. It is a small dependency-free Node service:

> **Status.** The plugin's `hub` transport publishes to the hub (plan → upload →
> commit) and the reference server is implemented and tested. The hub's
> fetch/download half is in the contract for other clients, but the plugin does
> not pull from the hub yet — restoring a machine is a manual copy today.

- **Runtime:** Node.js ≥ 20 (or the bundled `server/Dockerfile` image)
- **RAM:** ~64 MB + roughly the size of the largest single file
- **Disk:** content-addressed blobs; only deltas are uploaded, but plan for
  about one full copy of the DSH home per repository
- **Port:** `8787` by default, bind `127.0.0.1` unless you pass `--host 0.0.0.0`
- **TLS:** terminate at a reverse proxy (Caddy, nginx, Cloudflare Tunnel) if the
  machines are not on a trusted LAN
- **Auth:** one bearer token, read from a file with `--token-file`
- **Storage layout:** `<data>/objects/<ab>/<sha256>` for blobs,
  `<data>/repos/<repo>/` for manifests and revisions

```sh
node server/hub.mjs --port 8787 --data /var/lib/dsh-sync --token-file /etc/dsh-sync/token
```

### Option C — no server at all

`transport: git` against a **local bare repository** on a shared drive or an
external disk, e.g. `remote: /Volumes/Backup/dsh-sync.git`. Useful as a pure
backup target.

---

## 2. Integration points the plugin exposes

### Recommended: keep code and mirror on separate branches

This repository holds the plugin source. If you point the plugin at *this* repo,
put the mirror on its own branch so source changes and mirrored harness data
never interleave:

```yaml
- id: workspace-sync
  name: dsh-workspace-sync
  config:
    remote: git@github.com:<you>/dsh-workspace-sync.git
    branch: sync          # the mirror; `main` keeps the source
```

Pointing it at `main` also works — the plugin force-stages its own `data/`
directory, so a repository-level `.gitignore` cannot silently suppress the
mirror — but a dedicated branch keeps the history readable.

### Multi-device semantics

The mirror is one-way and device-owned:

- Each machine keeps its **own** mirror manifest under
  `.dsh-workspace-sync/.dsh-sync/`, which is excluded through
  `.git/info/exclude` and never committed. A device therefore only deletes
  files it previously mirrored itself, so two machines sharing a branch do not
  erase each other's data.
- When two machines mirror the same path with different content, the later push
  rebases; on a conflict the working tree is regenerated from this machine's own
  harness home and recommitted, because the mirror is derived data.
- Session logs are per-machine, so in practice the two sets are disjoint.

These are the stable seams. Nothing else needs to exist for the plugin to work
with Option A.

### Agent tool — `workspace_sync`

| `action` | Effect |
|---|---|
| `status` | Current mirror and last-run summary. |
| `check` | Connectivity probe against the remote or hub. |
| `plan` | Pending added / changed / removed counts, without pushing. |
| `sync` | Mirror and push. `push: false` commits locally only. |

### Cordis service — `workspaceSync`

`ctx.workspaceSync.snapshot()`, `.sync({ reason, push })`, `.scan()`,
`.check()` — the single implementation behind both the tool and the UI.

### HTTP routes — the Client half reaches the Host service

| Method | Path | Auth | Body |
|---|---|---|---|
| `GET` | `/dsh-workspace-sync/status` | owner Peer | — |
| `POST` | `/dsh-workspace-sync/sync` | owner Peer + `x-dsh-workspace-sync` header | `{}` |
| `POST` | `/dsh-workspace-sync/config` | owner Peer + `x-dsh-workspace-sync` header | `{ remote, branch, autoSync, gitToken, … }` |

They are registered on `ctx.webServer` and exist because the browser Client
cannot mount a build-less bundle's Remote contract without generated artifacts.
The private path prefix cannot collide with the API gateway's `/api` routes. Set
`httpRoute: false` to disable them.

### Hub wire protocol — `/hub/v1/...`

`health`, `repos/:repo/plan`, `PUT repos/:repo/objects/:hash`,
`repos/:repo/commit`, `repos/:repo/manifest?since=`, `repos/:repo/objects/:hash`,
`repos/:repo/log`. The authoritative contract is
[docs/HUB-API.md](docs/HUB-API.md).

---

## 3. Install the plugin

The bundle lives in [`packages/`](packages). Install that directory through
**Plugins → Add plugin**, or with the plugin manager:

```
plugin_manager install_bundle <abs-path>/packages
```

Then set the remote in **Settings → Workspace sync** (or override the
`workspace-sync` row in your own `cordis.patch.yml`):

```yaml
- id: workspace-sync
  name: dsh-workspace-sync
  config:
    remote: https://github.com/<you>/dsh-workspace-sync.git
    branch: main
    autoSync: true
    intervalMinutes: 30
```

## 4. Repository layout

```
packages/                 the DSH bundle (install this)
  index.js                Host half: service, agent tool, routes, auto-sync
  lib/routes.mjs          the three same-origin routes the UI calls
  client.js               Client half: composer status pill + Settings section
  lib/sync-core.mjs       scanning, hashing, manifest, mirroring
  lib/git-sync.mjs        git adapter, token handling, rebase/conflict policy
  lib/hub-client.mjs      sync-hub transport
  lib/sync-service.mjs    the orchestrator shared by every caller
  locale/{en,zh}.json     display metadata and UI strings
  docs/DETAIL.md          the plugin's detail page
server/                   optional self-hosted registry (hub)
  hub.mjs                 dependency-free HTTP server
  test/hub.test.mjs       integration tests
  Dockerfile
docs/HUB-API.md           the hub wire contract
test/                     tests for the sync core and git adapter
```

## 5. Tests

```sh
node --test 'test/*.test.mjs' 'test/plugin/*.test.mjs' 'server/test/*.test.mjs'
```

`node --test` with no arguments also discovers all three locations. The tool
schema and metadata checks additionally run against the live harness when
`DSH_INSTALL_DIR` points at an installation.

## 6. Security notes

- Synchronization is one-way; the repository is never applied back locally.
- `.credentials.yaml` is excluded; only credential *reference* names travel.
- `dsh-runtimes/**`, `attachments/**` and `**/node_modules/**` are excluded by
  default: on a real harness home they hold ~150 MB of regenerable content.
- Tokens are never written to disk, never placed in argv, and redacted from logs.
- The mutating HTTP routes require an owner Peer plus a guard header, and a
  stored token is never echoed back to the page.
- The hub refuses to start without a token file and binds loopback by default.

## 7. Restoring on a new machine

The plugin **pushes only** — it never writes a remote mirror back into `~/.dsh`.
To bring a fresh machine up to date, clone the mirror branch and copy its data
over once; the plugin keeps it current from there.

```sh
# 1. clone the mirror branch (`main` holds the plugin source, `sync` the mirror)
git clone --branch sync git@github.com:<you>/dsh-workspace-sync.git dsh-sync

# 2. keep the old harness home, then copy the mirror into place
mv ~/.dsh ~/.dsh.before-restore
mkdir -p ~/.dsh
cp -a dsh-sync/data/. ~/.dsh/
```

`.credentials.yaml` is excluded from the mirror by design, so re-enter tokens on
the new machine through **Settings → Workspace sync** (or the harness credential
UI). `dsh-runtimes/**`, `attachments/**` and `node_modules/**` are excluded too:
the harness re-downloads toolchains, and you reinstall plugins — the profile's
`package.json` and lockfile *are* mirrored for that.

One caveat: the restored profile lists `dsh-workspace-sync` as a `link:` to the
old machine's path. Install the bundle again from its current location so the
plugin manager rewrites that link.

## 8. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Settings page shows "The Host half is not reachable from this page" | The three HTTP routes are not registered. Reload the plugin (`plugin_manager set_plugin include:workspace-sync enabled:true`); the plugin waits for `webServer` via `ctx.inject`, so a late service now recovers. If `httpRoute` is false, enable it. |
| Status pill / section says "Not configured" | No `remote` is set. Fill in Settings → Workspace sync. |
| Sync fails with an auth / 401 / permission message | The token needs `Contents: read` and `write`. Re-enter it; the previous value is never shown back. |
| Sync fails with `not found` / `could not resolve` / `does not appear to be a git repository` | The remote URL or branch is wrong, or the repository does not exist yet. Create the empty repo and retry. |
| Push rejected / non-fast-forward | Another machine pushed first. Run Sync now again: the plugin rebases and retries once. A content conflict resets to the remote, rebuilds from this machine's home, and recommits. |
| Sync reports success but the remote has no `data/` | Confirm you are looking at the `sync` branch, not `main`. The plugin force-stages `data/` so a repository-level ignore rule cannot block it. |
| The Settings UI is in English despite a Chinese harness | The Client half reads the live locale (`LocaleSnapshot.active`); switch the harness language and reopen the panel. |
| Restored machine fails to load the plugin | The restored profile links the bundle to the old machine's path. Reinstall the bundle from its current directory. |

## License

MIT
