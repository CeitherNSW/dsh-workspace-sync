# Integration points and design decisions

Authoritative reference for how the plugin meets the harness, and for the two
decisions a reviewer will ask about. Line references are to the files in this
repository.

## 1. Extension points used

| Seam | Where | Why |
|---|---|---|
| `ctx.provide('workspaceSync', …)` | `packages/index.js` | One implementation shared by the agent tool and the HTTP routes. |
| `ctx.tools.register(...)` | `packages/index.js` | Raw JSON-Schema `ToolDefinition`; no schema library dependency. |
| `ctx.on('session/event', …, { global: true })` | `packages/index.js` | Debounced automatic push after `turn/end`. |
| `ctx.webServer.register(...)` | `packages/lib/routes.mjs` | Same-origin status, sync and config routes for the Client half. |
| `ctx.get('credentials')` | `packages/lib/sync-service.mjs` | Per-operation token resolution; never cached. |
| `ctx.slots.inject` / `ctx.slots.register` | `packages/client.js` | `conversation.composer.dock` and `settings.section` seats. |
| `ctx.locale.register` | `packages/client.js` | UI strings for `en` and `zh`. |

Every registration is created inside `ctx.effect(...)`, so unloading the plugin
removes the tool, the routes, the timer and the listener.

## 2. Why the Client half uses an HTTP route instead of `ctx.remote`

The harness API gateway normally generates Client-callable Remote contracts at
build time (`docs/api-gateway.md`: `typert.remote-client.js` is produced by
`@deepseek-ai/dsh-typert-generator` from a Host `ts.Program`), and the Client
Remote endpoint "refuses to mount SRC descriptors that lack strict codecs".

Hand-written contracts are **possible**: the Host loader accepts a manual
`./typert` artifact (`@deepseek-ai/dsh-typert-loader` validates structure, not
provenance), `mode: 'strict'` only requires a `parse(value)` function, and the
installed `dsh-plugin-whale-pet` ships exactly such a hand-authored
`lib/typert.host.js`. So this plugin's choice is a trade-off, not a limitation:

| | hand-written Typert Remote | same-origin HTTP route (chosen) |
|---|---|---|
| Extra machinery | schema descriptors, codecs, host + client halves, a `./typert` export, and a `dsh.client.inject` entry for the mounted namespace | three `ctx.webServer` routes |
| Coupling | tracks an internal protocol that changes without notice | only the web-server route contract |
| Failure mode | a bundle that silently stops mounting after a DSH upgrade | none — plain HTTP |

For three calls that read and write a config row, the route is the smaller
surface. The trade-off is explicit: the Client half does not reach the Cordis
service directly, so `workspaceSync` is reached through the routes. The routes
are:

- owner-authenticated (`auth: 'required'`); the Client's same-origin `fetch`
  carries the session cookie, so the handler sees the owner Peer, while no
  anonymous or cross-origin Peer can read the status or trigger a push;
- under a private `/dsh-workspace-sync/` prefix, so they can never collide with
  Connection's `/api` prefix (WebServer throws on a duplicate `(kind, path)`);
- guarded on every mutating call by the `x-dsh-workspace-sync` header, which a
  cross-site form POST cannot set;
- strictly read-only on the status route, which never reflects a secret.

Set `httpRoute: false` if you prefer no HTTP surface; the agent tool keeps
working.

## 3. Where files live, and why nothing of the harness is patched

The bundle **inserts one row** (`packages/cordis.patch.yml`) and overrides no
shipped component. Everything the user can tune lives under that row's `config`,
so a later bundle or harness upgrade cannot clobber the user's settings, and the
user's own `cordis.patch.yml` layer can override the row by id.

## 4. Synchronization policy

- One-way: `~/.dsh` → working tree → remote. The remote is never applied back.
- The working tree is **derived data**. When a rebase conflicts, it is
  reset to the remote and then rebuilt from this machine's own harness home
  before being recommitted (the `regenerate` hook), so a conflict can never
  produce a corrupt or empty mirror.
- Deletion is device-owned: a machine only removes paths its own manifest says
  it previously mirrored, and that manifest is kept out of git. A shared branch
  therefore cannot lose another machine's files.
- File identity is the SHA-256 in the manifest, so an unchanged file is not
  rewritten or re-uploaded.
- Commits carry an explicit per-commit identity (`git -c user.name=…`); no
  global git configuration is read or written.

## 5. Secret handling

- `.credentials.yaml` is excluded by default; only credential *reference* names
  travel in session logs.
- The git token is passed through the child environment (`DSH_SYNC_TOKEN`) with
  a one-shot `credential.helper`; it never enters argv and never touches disk.
  `redact()` scrubs it from every log line.
- The hub token is resolved the same way and sent only in the `Authorization`
  header, compared with `timingSafeEqual` on the server.

## 6. Known limitations

- A single automatic push is debounced; the last turn wins.
- `workspace_sync` is marked non-concurrency-safe so two syncs never overlap;
  concurrent callers share the in-flight run.
- The Client half's HTTP calls are verified for shape (module load, slot
  registration, render) but the routes themselves require the running Host.
