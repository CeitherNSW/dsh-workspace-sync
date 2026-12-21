# HUB-API.md — dsh-hub wire contract

**Version:** hub `1.0.0` · **Status:** authoritative contract for the `dsh-workspace-sync`
HTTP client · **Server:** [`server/hub.mjs`](../server/hub.mjs)

---

## 中文摘要

`dsh-hub` 是插件 `dsh-workspace-sync` 的**可选第二种传输方式**。插件的主传输是 git 远端；
对于不能使用 git 远端、或需要同步大文件/二进制文件的机器，可以自建这个 hub。

要点：

* **零依赖**：Node >= 20，仅用标准库；`node server/hub.mjs --port 8787 --data <dir> --token-file <path>` 即可运行。
* **默认只监听 127.0.0.1**；要对外暴露必须显式传入 `--host 0.0.0.0`。
* **鉴权**：除 `GET /hub/v1/health` 外，所有请求都必须带 `Authorization: Bearer <token>`；
  token 来自 `--token-file`，缺少 token 文件时服务**拒绝启动**，且**永不打印 token**。
  鉴权失败返回 `401 {"error":"unauthorized"}`。
* **内容寻址存储**：对象按 `sha256` 存放于 `<data>/objects/<前两位>/<完整 sha256>`，
  使用「临时文件 + rename」原子写入。
* **版本号单调递增**：仓库状态保存在 `refs.json` 与 `manifest.json`。
  `baseRevision` 过期（与服务器当前版本不一致）时返回
  `409 {"error":"stale-revision","revision":<当前版本>}`。
* **典型流程**：`plan`（问服务器缺哪些 hash）→ 上传缺失对象 → `commit` →
  其他设备 `GET manifest?since=<本地版本>` 拉增量 → 下载缺失对象。
* **文档语言**：正文为英文（权威契约）；本中文摘要仅作速览。完整细节见下文。

---

## 1. Overview

`dsh-hub` is a small, dependency-free HTTP service that stores:

* **content-addressed blobs** — immutable byte sequences keyed by their SHA-256; and
* **per-repository manifests** — the current `path → {hash,size,mtimeMs}` table, plus a
  monotonically increasing revision counter.

It is a *transport*, not a merge engine. A device that wants to publish computes the hashes
of its files locally, uploads only what the hub lacks, and commits the new file table. Every
other device asks for the manifest delta since the revision it last saw and downloads the
objects it is missing. Conflict resolution stays in the plugin, which uses the revision
number as an optimistic-concurrency token.

The two transports are interchangeable in intent:

| | git remote (primary) | dsh-hub (optional) |
| --- | --- | --- |
| Transport | git push/fetch | HTTP |
| Dedup | git object store | SHA-256 content addressing |
| History | full git history | revision counter + bounded change log |
| Big/binary files | awkward without LFS | native |
| Hosting | any git host | `node server/hub.mjs` anywhere |

### Base URL and versioning

All routes live under the path prefix `/hub/v1`. `v1` is frozen: new behaviour arrives as new
fields on existing responses (clients **must** ignore unknown fields) or as a new prefix.

Unless stated otherwise, every request and response body is **UTF-8 JSON** with
`Content-Type: application/json; charset=utf-8`.

---

## 2. Authentication

Every route **except** `GET /hub/v1/health` requires:

```
Authorization: Bearer <token>
```

* The token is the trimmed contents of the file given by `--token-file`
  (env fallback `DSH_HUB_TOKEN_FILE`).
* Comparison is **constant time** (`crypto.timingSafeEqual`). A token of a different length
  can never match, and the failure path still performs a comparison so timing does not leak
  the expected length.
* The scheme name is case-insensitive and optional whitespace after `Bearer` is tolerated;
  the token value itself is compared after trimming surrounding whitespace.
* If no token file is configured, is missing, or is empty, the server **refuses to start**
  and exits non-zero. It never logs the token.

Failure:

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json; charset=utf-8

{ "error": "unauthorized", "message": "missing or invalid bearer token" }
```

`GET /hub/v1/health` is deliberately unauthenticated so reverse proxies, systemd, and
container health checks can probe liveness without holding the credential.

---

## 3. Error model

Every error response is JSON:

```json
{ "error": "machine-readable-code", "message": "human-readable detail" }
```

Some errors add fields (for example `stale-revision` carries the current `revision`; `405`
carries an `Allow` header). Clients should branch on the HTTP status and `error`, never on
`message`.

| Status | `error` | When |
| --- | --- | --- |
| `400` | `bad-request` | malformed JSON, wrong field types, missing/oversized body, bad query value |
| `400` | `invalid-name` | `:repo` or `:hash` fails its pattern, or a path escapes the store |
| `400` | `hash-mismatch` | the uploaded bytes do not hash to the `:hash` in the URL |
| `401` | `unauthorized` | missing/incorrect bearer token on a protected route |
| `404` | `not-found` | unknown route, or an object/path not present on the hub |
| `405` | `method-not-allowed` | route exists but not for this HTTP method (includes `Allow`) |
| `409` | `stale-revision` | `baseRevision` is not the hub's current revision |
| `413` | `payload-too-large` | body exceeded `--max-body-bytes` (default 67108864) |
| `500` | `internal-error` | unexpected server fault (details are logged, not returned) |

---

## 4. Routes

Common shapes:

```jsonc
// a manifest entry
{ "path": "sessions/abc.json", "hash": "<64 hex chars>", "size": 1234, "mtimeMs": 1717000000000 }
```

* `path` — repository-relative, POSIX-style, must not be absolute and must not contain a
  `..` segment.
* `hash` — **lowercase** hex SHA-256 of the file's bytes.
* `size` — byte length.
* `mtimeMs` — client-side modification time in milliseconds since the Unix epoch.

`files` arrays are accepted in any order; the hub stores them keyed by `path`. Duplicate
`path` entries within one request collapse, last one winning.

---

### 4.1 `GET /hub/v1/health`

Liveness probe. **No authentication.**

Response `200`:

```json
{
  "ok": true,
  "version": "1.0.0",
  "uptimeMs": 812345,
  "repos": ["main", "work-laptop"]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `ok` | boolean | always `true` on a `200` |
| `version` | string | hub server version |
| `uptimeMs` | number | milliseconds since the server started |
| `repos` | string[] | repository names present on disk, sorted |

`405` for any method other than `GET`.

---

### 4.2 `POST /hub/v1/repos/:repo/plan`

Ask which of a device's files the hub does **not** already have. This is the first step of
every publish; it lets a device upload only the missing blobs.

Request:

```json
{
  "deviceId": "laptop-7f3a",
  "files": [
    { "path": "sessions/abc.json", "hash": "5f2b…", "size": 1234, "mtimeMs": 1717000000000 },
    { "path": "config.json",       "hash": "9a1c…", "size": 2345, "mtimeMs": 1717000000123 }
  ]
}
```

`:repo` must match `^[A-Za-z0-9._-]{1,64}$` and must not be `.` or `..`.

Response `200`:

```json
{
  "missing": ["5f2b…", "9a1c…"],
  "upload":  ["5f2b…", "9a1c…"]
}
```

* `missing` — the distinct hashes among `files` that the hub does not have on disk, sorted
  ascending as hex strings.
* `upload` — the same list. Both keys are present per the hub contract so a client may read
  either; they are always identical.

All hashes are valid SHA-256 hex strings (validated on input), so `missing` never contains a
malformed value.

---

### 4.3 `PUT /hub/v1/repos/:repo/objects/:hash`

Upload one blob. The body is **raw bytes** — not JSON, not base64, not multipart.

```http
PUT /hub/v1/repos/main/objects/5f2b… HTTP/1.1
Authorization: Bearer <token>
Content-Type: application/octet-stream

<1234 raw bytes>
```

The server recomputes the SHA-256 of the received bytes and compares it with `:hash`:

* **match** — store atomically (temp file + `rename`) and respond `200`:

```json
{ "ok": true, "hash": "5f2b…", "size": 1234 }
```

* **mismatch** — store nothing and respond `400`:

```json
{
  "error": "hash-mismatch",
  "message": "received content hashes to <actual>, which does not match the requested object id"
}
```

Behaviour notes:

* `:hash` must match `^[a-f0-9]{64}$` (lowercase).
* Uploads are **idempotent**: re-uploading an object the hub already has succeeds and returns
  the same response without rewriting the file.
* Content addressing makes the `:repo` segment a namespace for *commit history* only; blobs
  may be shared across repositories. A hub holding a hash satisfies every repository's plan.
* Bodies larger than `--max-body-bytes` are rejected with `413`.

---

### 4.4 `POST /hub/v1/repos/:repo/commit`

Publish a new file table. This is the atomic point at which a device's changes become visible
to everyone else.

Request:

```json
{
  "deviceId": "laptop-7f3a",
  "baseRevision": 12,
  "message": "sync 4 files",
  "files": [
    { "path": "sessions/abc.json", "hash": "5f2b…", "size": 1234, "mtimeMs": 1717000000000 }
  ],
  "deleted": ["sessions/old.json"]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `deviceId` | no (defaults `"unknown"`) | who is writing; recorded in the log |
| `baseRevision` | no | the revision this device based its work on; omit to write unconditionally |
| `message` | no (defaults `""`) | commit message for the log |
| `files` | yes (may be `[]`) | entries to add or replace, keyed by `path` |
| `deleted` | yes (may be `[]`) | paths to remove |

`files` and `deleted` are applied in that logical order: an entry in `files` updates the
table, then each `deleted` path is removed. A path appearing in both ends up **deleted** —
a tombstone always wins over a stale file entry.

Response `200`:

```json
{ "ok": true, "revision": 13, "changed": 2 }
```

* `revision` — the new current revision, always `baseRevision + 1` (or current + 1 when
  `baseRevision` was omitted).
* `changed` — count of manifest records added, modified, or deleted. Re-committing an
  identical file table yields `changed: 0` but still advances the revision.
* Uploaded objects are **not** re-validated here; `PUT` already proved each hash. A commit
  may reference a hash the hub has never seen (for example when another device uploads it
  concurrently) — the manifest records the reference, and a later `GET objects/:hash`
  returns `404` until someone uploads it.

**Stale write** — when `baseRevision` is present and differs from the hub's current revision:

```http
HTTP/1.1 409 Conflict
Content-Type: application/json; charset=utf-8

{
  "error": "stale-revision",
  "message": "baseRevision 11 does not match the current revision 12",
  "revision": 12
}
```

The client should re-read `GET manifest`, re-apply its local changes on top, and retry with
the returned `revision` as `baseRevision`. A rejected commit changes nothing.

---

### 4.5 `GET /hub/v1/repos/:repo/manifest?since=<revision>`

Fetch the file table, or the delta since a revision.

Without `since` — the **full** current manifest:

```json
{
  "revision": 13,
  "files": [
    { "path": "config.json",       "hash": "9a1c…", "size": 2345, "mtimeMs": 1717000000123 },
    { "path": "sessions/abc.json", "hash": "5f2b…", "size": 1234, "mtimeMs": 1717000000000 }
  ]
}
```

With `since=12` — only what changed in revisions `> 12`:

```json
{
  "revision": 13,
  "files": [
    { "path": "sessions/old.json", "deleted": true }
  ]
}
```

Semantics, precisely:

* `since` absent, or `since=0` → full manifest.
* `0 < since < revision` → accumulated delta of every logged revision strictly after
  `since`. `files` entries are the latest state per path; a path deleted in the window
  appears as a **tombstone** with `"deleted": true` and **no** `hash`/`size`/`mtimeMs`
  fields. The client removes that path locally; it must never write a zero-byte file.
  If the path was both added and deleted inside the window, the tombstone is the final
  state. A path that was deleted within the window but does not exist on the client is
  simply ignored.
* `since == revision` → `{ "revision": <revision>, "files": [] }`. Nothing to do.
* `since > revision` → the client is ahead of the hub (for example after a hub restore from
  backup). The response is the **full manifest** so the client can reconcile, and
  `revision` tells it to rewind. This is the one case where `revision < since`.
* A malformed `since` → `400 bad-request`.
* If `since` is older than the retained history (the hub keeps the last 1000 log entries),
  the server conservatively returns the **full** manifest; a delta that cannot be proven
  complete is never sent.

`files` is sorted by `path` (byte order) for stable diffs. Only a delta response can contain
tombstones: `since=0`, `since` absent, and the full-manifest fallbacks return live entries
only, each with `hash`, `size`, and `mtimeMs`. An empty repository returns
`{"revision":0,"files":[]}`.

---

### 4.6 `GET /hub/v1/repos/:repo/objects/:hash`

Download one blob as raw bytes.

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Length: 1234
ETag: 5f2b…

<1234 raw bytes>
```

* `ETag` is exactly the object hash (unquoted hex, no `W/`), so a client can verify the
  download with `createHash('sha256')` and cache on it.
* An unknown hash → `404 not-found` with a JSON body.
* A malformed hash → `400 invalid-name`.

---

### 4.7 `GET /hub/v1/repos/:repo/log?limit=n`

The bounded change history, newest first.

```json
{
  "entries": [
    {
      "revision": 13,
      "deviceId": "laptop-7f3a",
      "message": "sync 4 files",
      "at": "2026-05-29T12:00:01.234Z",
      "changed": 2
    },
    {
      "revision": 12,
      "deviceId": "desktop-01",
      "message": "remove old sessions",
      "at": "2026-05-29T11:58:44.001Z",
      "changed": 3
    }
  ]
}
```

* `limit` — maximum entries to return; default `50`, capped at `1000`. `limit=0` returns `[]`.
* Entries are ordered by descending `revision`. `at` is an ISO-8601 UTC timestamp.
* `changed` counts manifest records touched by that commit (the same number `commit`
  returned).
* A malformed `limit` → `400 bad-request`.

---

## 5. Revision semantics

The revision is a **monotonically increasing integer** starting at `0` for an empty
repository. Each successful `commit` increments it by exactly one and records a log entry.

* Revision numbers are per repository; `repos/main` and `repos/work` progress independently.
* The counter is persisted in `<data>/repos/<repo>/refs.json` and is the **commit point**:
  `manifest.json` is written first, then `refs.json`. A reader that sees the new revision can
  therefore rely on the new manifest already being on disk. A crash between the two writes
  leaves the previous revision valid and the new manifest orphaned — harmless, because the
  next commit overwrites it.
* The revision is an **optimistic-concurrency token**, not a content digest. Two devices
  committing the same file table produce two different revisions.
* A `409 stale-revision` means another device committed first. The hub does not merge;
  the client re-plans against the fresh manifest.
* There is no `revision` rollback route. Restoring an older data directory rewinds the
  counter, and devices that had advanced receive a `409` (or a full manifest when they ask
  with a future `since`), then reconcile.
* The log is bounded at **1000** entries; `manifest?since=` degrades to a full manifest when
  the requested point has fallen off the end.

---

## 6. Concurrency notes

* **In-process serialization.** Commits to the *same* repository are serialized by an
  in-process promise chain, so the read-modify-write of `manifest.json`/`refs.json` cannot
  interleave and `revision` is never double-assigned. Different repositories and object
  uploads proceed in parallel.
* **One process per data directory.** The lock is per process. Running two hub processes
  against the same directory is unsupported: their counters diverge and the last writer
  wins. Scale vertically (one hub serving many repositories and devices), not by adding
  processes.
* **Object uploads are independent.** `PUT objects/:hash` needs no lock; content addressing
  and temp-file+`rename` make concurrent uploads of the same hash idempotent — the loser of
  a write race simply observes the object already present.
* **Upload/commit ordering.** A correct client uploads every hash reported missing by `plan`
  *before* committing the file table that references it. The hub does not reject a commit
  whose hashes are absent, so a crash mid-upload can leave dangling references; the client
  re-plans and fills them on the next run.
* **Safe retries.** `plan` and every `GET` are idempotent. `PUT` is idempotent. `commit` is
  **not** — retry it with the same `baseRevision`, and on `409` re-plan and re-commit rather
  than blindly resending.
* **Bounded bodies.** `--max-body-bytes` (default 64 MiB) caps every request body, so a
  single huge object must fit under that limit; raise it for very large payloads.
* **Client aborts** are handled without crashing: the socket is dropped and the hub keeps
  serving. Unhandled rejections and exceptions are logged and do not terminate the process,
  because a hub that dies takes every mirroring device offline.

---

## 7. Storage layout

```
<data>/
├── objects/
│   ├── 5f/
│   │   └── 5f2b…(64 hex)          # immutable blob, ETag = file name
│   └── 9a/
│       └── 9a1c…
└── repos/
    ├── main/
    │   ├── manifest.json          # { repo, revision, updatedAt, files: { path: entry } }
    │   └── refs.json              # { repo, revision, updatedAt, history: [ … ] }
    └── work-laptop/
        ├── manifest.json
        └── refs.json
```

* Blob path is `<data>/objects/<sha256[0:2]>/<sha256>` — the first two hex characters shard
  the directory to keep directory sizes manageable.
* Objects are written to a temporary file **in the same directory** and then `rename`d, so a
  reader never observes a partial blob and concurrent writers never corrupt one.
* `manifest.json` maps every live path to its entry. `refs.json` holds the revision, the
  updated timestamp, and the bounded history used to answer `manifest?since=`.
* Both are plain JSON and can be inspected, copied, or backed up with any tool. Copying the
  data directory while the hub runs is safe.

Example `refs.json`:

```json
{
  "repo": "main",
  "revision": 13,
  "updatedAt": "2026-05-29T12:00:01.234Z",
  "history": [
    {
      "revision": 13,
      "deviceId": "laptop-7f3a",
      "message": "sync 4 files",
      "at": "2026-05-29T12:00:01.234Z",
      "changed": 2,
      "files": [{ "path": "sessions/abc.json", "hash": "5f2b…", "size": 1234, "mtimeMs": 1717000000000 }],
      "deleted": ["sessions/old.json"]
    }
  ]
}
```

`history[].files` and `history[].deleted` are internal delta bookkeeping; `GET log` projects
only the public fields, and `manifest?since=` replays them.

---

## 8. How the DSH plugin uses it

> **Scope note.** The bundled `dsh-workspace-sync` plugin implements the
> **publishing** half of this protocol: `plan` → upload missing blobs →
> `commit`, remembering the returned `revision` in its worktree's
> `.dsh-sync/hub-state.json` and retrying a `409` against the fresh manifest.
> The **fetch/download** half (steps 5–7 below) is part of the wire contract and
> the reference server implements it, but the plugin does not yet consume it —
> restoring a new machine is a manual `git`/copy step today. The diagram
> includes it so a future pull implementation, or any other client, has the
> complete picture.

```
device A (publishing)                            hub                    device B (fetching)
──────────────────────                          ─────                   ─────────────────────
1. hash local files
2. POST  …/plan          ──────────────────────►
                         ◄──────────────────────  { missing, upload }
3. PUT   …/objects/:hash ──────────────────────►  (for each missing hash)
                         ◄──────────────────────  { ok, hash, size }
4. POST  …/commit        ──────────────────────►  baseRevision = last seen revision
                         ◄──────────────────────  { ok, revision, changed }
   (on 409 → re-read manifest, re-apply, retry)

                                                  ◄──────────────────────  5. GET …/manifest?since=<local revision>
                                                  ──────────────────────►  6. download missing/dirty objects
                                                                           7. write files, record new revision
```

Step by step:

1. **Plan.** The publisher walks its DSH home, hashes each file, and sends
   `{ deviceId, files }` to `POST /hub/v1/repos/:repo/plan`. The hub answers which hashes it
   lacks.
2. **Upload missing.** For each hash in `missing`, `PUT /hub/v1/repos/:repo/objects/:hash`
   with the raw bytes. Only genuinely new content crosses the wire.
3. **Commit.** `POST /hub/v1/repos/:repo/commit` with `baseRevision` set to the last revision
   this device observed, the full file table for changed paths, and the paths it deleted.
   On `200`, the device records the returned `revision` as its new base. On `409`, it fetches
   `GET manifest`, re-applies its local changes on top of the fresh table, and commits again
   with the returned revision.
4. **Fetch.** A subscriber calls `GET /hub/v1/repos/:repo/manifest?since=<last seen
   revision>` with its stored revision. The response's `files` list is the delta — added or
   updated paths, plus tombstones (`{"path": …, "deleted": true}`) for paths to remove
   locally. A tombstone has no `hash`, so it must be routed to the delete path, never to a
   download-and-write path.
5. **Download.** For every delta entry whose hash the device does not already have,
   `GET /hub/v1/repos/:repo/objects/:hash`, verify the bytes against the hash (or the
   `ETag`), and write the file. Then store the manifest's `revision` as the new base.

Notes for the client implementation:

* A device that has never synced passes no `since` (or `since=0`) to get the full manifest.
  The full-manifest forms never contain tombstones; only a replay of `0 < since < revision`
  does.
* `revision` is the concurrency token: store it, send it as `baseRevision`, and refresh on
  `409`.
* Treat both `plan.missing` and `plan.upload` as "upload these hashes"; they are the same
  list in hub `1.0.0`.
* `GET` requests are safe to retry; `commit` must be retried with a fresh `baseRevision`.
* `GET /hub/v1/health` needs no token and is the right endpoint for a connectivity check.

### Minimal curl walkthrough

```sh
TOKEN=$(cat ~/.dsh-hub-token)
BASE=http://127.0.0.1:8787/hub/v1/repos/main
HASH=$(shasum -a 256 sessions/abc.json | cut -d' ' -f1)

# 0. liveness (no token)
curl -s http://127.0.0.1:8787/hub/v1/health

# 1. what does the hub need?
curl -s -X POST "$BASE/plan" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"deviceId\":\"laptop-7f3a\",\"files\":[{\"path\":\"sessions/abc.json\",\"hash\":\"$HASH\",\"size\":$(wc -c <sessions/abc.json),\"mtimeMs\":1717000000000}]}"

# 2. upload the raw bytes
curl -s -X PUT "$BASE/objects/$HASH" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/octet-stream' \
  --data-binary @sessions/abc.json

# 3. commit
curl -s -X POST "$BASE/commit" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"deviceId\":\"laptop-7f3a\",\"baseRevision\":0,\"message\":\"first sync\",\"files\":[{\"path\":\"sessions/abc.json\",\"hash\":\"$HASH\",\"size\":$(wc -c <sessions/abc.json),\"mtimeMs\":1717000000000}],\"deleted\":[]}"

# 4. another device pulls changes
curl -s "$BASE/manifest?since=0" -H "Authorization: Bearer $TOKEN"

# 5. and downloads the object (note the ETag)
curl -sD - "$BASE/objects/$HASH" -H "Authorization: Bearer $TOKEN" -o /tmp/abc.json
```

---

## 9. Running a hub

See [`server/README.md`](../server/README.md) for the full guide: invocations for localhost
and LAN, a systemd unit, Docker instructions, backup guidance, and security notes.

```sh
openssl rand -hex 32 > ~/.dsh-hub-token && chmod 600 ~/.dsh-hub-token
node server/hub.mjs --port 8787 --data ~/.dsh-hub --token-file ~/.dsh-hub-token
```

`node server/hub.mjs --help` lists every flag. The server refuses to start without a token
file and binds `127.0.0.1` unless `--host 0.0.0.0` is passed.
