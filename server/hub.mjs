#!/usr/bin/env node
/**
 * dsh-hub — optional sync hub for the DSH plugin `dsh-workspace-sync`.
 *
 * A tiny, dependency-free HTTP service that stores content-addressed blobs and
 * per-repository manifests. Git is the plugin's primary transport; this hub is
 * the optional second transport for machines that must not use a git remote and
 * for large/binary payloads.
 *
 * Node >= 20, ESM, stdlib only. See ../docs/HUB-API.md for the wire contract.
 *
 *   node server/hub.mjs --port 8787 --data <dir> --token-file <path>
 *
 * Never logs the token. Binds 127.0.0.1 unless `--host 0.0.0.0` is passed.
 */

import http from 'node:http';
import process from 'node:process';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_MAX_BODY_BYTES = 67108864; // 64 MiB
const MAX_HISTORY_ENTRIES = 1000;
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 1000;
const MAX_DEVICE_ID = 256;
const MAX_MESSAGE = 2048;
const MAX_MANIFEST_PATH = 1024;
const DRAIN_LIMIT = 8 * 1024 * 1024; // bytes to drain past the cap before hanging up

const REPO_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

const HELP = `dsh-hub ${VERSION} — optional sync hub for dsh-workspace-sync

Usage:
  node server/hub.mjs --port 8787 --data <dir> --token-file <path> [options]

Options:
  -p, --port <n>            TCP port to listen on (default ${DEFAULT_PORT}, 0 = ephemeral)
      --host <addr>         Bind address (default ${DEFAULT_HOST}; pass 0.0.0.0 to expose on LAN)
  -d, --data <dir>          Data directory for objects/ and repos/ (default ~/.dsh-hub)
  -t, --token-file <path>   File containing the shared bearer token (required)
      --max-body-bytes <n>  Maximum accepted request body (default ${DEFAULT_MAX_BODY_BYTES})
  -h, --help                Show this help and exit

Environment fallbacks (flags win):
  DSH_HUB_PORT, DSH_HUB_DATA, DSH_HUB_TOKEN_FILE

The server refuses to start when no token file is configured or the token file
is missing/empty. The token is never logged.

Examples:
  node server/hub.mjs --port 8787 --data ~/.dsh-hub --token-file ~/.dsh-hub-token
  node server/hub.mjs --host 0.0.0.0 --port 8787 --data /var/lib/dsh-hub --token-file /etc/dsh-hub/token
`;

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

/** An error that maps onto a JSON HTTP error response. */
class HttpError extends Error {
  constructor(status, code, message, extra = null, headers = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function log(message) {
  console.error(`[dsh-hub] ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'bad-request', `${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function assertRepoName(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw new HttpError(
      400,
      'invalid-name',
      'repo must match ^[A-Za-z0-9._-]{1,64}$ and must not be "." or ".."',
    );
  }
  return repo;
}

function assertHash(hash) {
  if (typeof hash !== 'string' || !HASH_RE.test(hash)) {
    throw new HttpError(400, 'invalid-name', 'hash must be a lowercase hex sha256 (64 chars)');
  }
  return hash;
}

function assertManifestPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > MAX_MANIFEST_PATH) {
    throw new HttpError(400, 'bad-request', 'file path must be a non-empty string of at most 1024 chars');
  }
  if (filePath.includes('\u0000') || filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath)) {
    throw new HttpError(400, 'bad-request', `file path must be relative: ${filePath}`);
  }
  const segments = filePath.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    throw new HttpError(400, 'bad-request', `file path must not contain "..": ${filePath}`);
  }
  return filePath;
}

function normalizeFileEntry(raw) {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'bad-request', 'files[] entries must be objects');
  }
  const filePath = assertManifestPath(raw.path);
  const hash = assertHash(raw.hash);
  const size = raw.size === undefined || raw.size === null ? 0 : toInteger(raw.size, 'files[].size');
  const mtimeMs =
    raw.mtimeMs === undefined || raw.mtimeMs === null ? 0 : toInteger(raw.mtimeMs, 'files[].mtimeMs');
  return { path: filePath, hash, size, mtimeMs };
}

function normalizeFileList(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return [];
  if (!Array.isArray(rawFiles)) {
    throw new HttpError(400, 'bad-request', 'files must be an array');
  }
  const byPath = new Map();
  for (const raw of rawFiles) {
    const entry = normalizeFileEntry(raw);
    byPath.set(entry.path, entry);
  }
  return [...byPath.values()];
}

function normalizeDeleted(rawDeleted) {
  if (rawDeleted === undefined || rawDeleted === null) return [];
  if (!Array.isArray(rawDeleted)) {
    throw new HttpError(400, 'bad-request', 'deleted must be an array of paths');
  }
  const out = [];
  const seen = new Set();
  for (const raw of rawDeleted) {
    const p = assertManifestPath(raw);
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function normalizeDeviceId(raw) {
  if (raw === undefined || raw === null) return 'unknown';
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_DEVICE_ID) {
    throw new HttpError(400, 'bad-request', `deviceId must be a non-empty string of at most ${MAX_DEVICE_ID} chars`);
  }
  return raw;
}

function normalizeMessage(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'bad-request', 'message must be a string');
  }
  return raw.length > MAX_MESSAGE ? raw.slice(0, MAX_MESSAGE) : raw;
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** Run `fn` over `items` with bounded concurrency (keeps the fs pool sane). */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Read + parse a JSON file, returning null when it is absent or unparseable. */
async function readJsonFile(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    log(`warning: ignoring unparseable json file ${file}`);
    return null;
  }
}

/** Write a file atomically: temp file in the same directory + rename. */
async function writeFileAtomic(file, data) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

/**
 * On-disk layout:
 *   <data>/objects/<sha256[0:2]>/<sha256>
 *   <data>/repos/<repo>/manifest.json
 *   <data>/repos/<repo>/refs.json
 */
export class HubStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.objectsDir = path.join(this.dataDir, 'objects');
    this.reposDir = path.join(this.dataDir, 'repos');
    this.repoLocks = new Map();
  }

  async init() {
    await fs.mkdir(this.objectsDir, { recursive: true });
    await fs.mkdir(this.reposDir, { recursive: true });
  }

  /** Interaction with one repository is serialized in-process (see docs). */
  async withRepoLock(repo, fn) {
    const previous = this.repoLocks.get(repo) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const mine = previous.then(() => gate);
    this.repoLocks.set(repo, mine);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(repo) === mine) this.repoLocks.delete(repo);
    }
  }

  repoDir(repo) {
    const dir = path.join(this.reposDir, assertRepoName(repo));
    // defence in depth: never escape the repos directory
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(this.reposDir) + path.sep)) {
      throw new HttpError(400, 'invalid-name', 'repo resolves outside the data directory');
    }
    return resolved;
  }

  objectPath(hash) {
    const safe = assertHash(hash);
    return path.join(this.objectsDir, safe.slice(0, 2), safe);
  }

  async hasObject(hash) {
    try {
      await fs.access(this.objectPath(hash));
      return true;
    } catch {
      return false;
    }
  }

  async readObject(hash) {
    try {
      return await fs.readFile(this.objectPath(hash));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new HttpError(404, 'not-found', `object ${hash} is not stored on this hub`);
      }
      throw err;
    }
  }

  /** Verify the payload and store it atomically. Idempotent. */
  async putObject(hash, buffer) {
    const actual = createHash('sha256').update(buffer).digest('hex');
    if (actual !== hash) {
      throw new HttpError(
        400,
        'hash-mismatch',
        `received content hashes to ${actual}, which does not match the requested object id`,
      );
    }
    const target = this.objectPath(hash);
    if (await this.hasObject(hash)) return { hash, size: buffer.length, stored: false };
    await writeFileAtomic(target, buffer);
    return { hash, size: buffer.length, stored: true };
  }

  async listRepos() {
    let entries;
    try {
      entries = await fs.readdir(this.reposDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    return entries
      .filter((entry) => entry.isDirectory() && REPO_RE.test(entry.name) && entry.name !== '.' && entry.name !== '..')
      .map((entry) => entry.name)
      .sort();
  }

  /** Load (or synthesize) the persisted state of a repository. */
  async readRepoState(repo) {
    const dir = this.repoDir(repo);
    const manifestRaw = await readJsonFile(path.join(dir, 'manifest.json'));
    const refsRaw = await readJsonFile(path.join(dir, 'refs.json'));
    const manifest = isPlainObject(manifestRaw) ? manifestRaw : {};
    const refs = isPlainObject(refsRaw) ? refsRaw : {};
    if (!isPlainObject(manifest.files)) manifest.files = {};
    if (!Array.isArray(refs.history)) refs.history = [];
    refs.revision = Number.isInteger(refs.revision) && refs.revision >= 0 ? refs.revision : 0;
    return { dir, manifest, refs };
  }

  async writeRepoState(dir, manifest, refs) {
    // manifest.json first, refs.json last: refs.json is the commit point.
    await writeFileAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFileAtomic(path.join(dir, 'refs.json'), JSON.stringify(refs, null, 2) + '\n');
  }

  async plan(repo, files) {
    assertRepoName(repo);
    const missing = new Set();
    await mapLimit(files, 32, async (file) => {
      if (!(await this.hasObject(file.hash))) missing.add(file.hash);
    });
    const sorted = [...missing].sort();
    // `missing` and `upload` are both hash arrays; see docs/HUB-API.md.
    return { missing: sorted, upload: sorted.slice() };
  }

  /**
   * Merge the submitted entries into the manifest and apply the deletions.
   * Returns the new revision and the number of manifest records that changed.
   */
  async commit(repo, body) {
    assertRepoName(repo);
    const files = normalizeFileList(body.files);
    const deleted = normalizeDeleted(body.deleted);
    const deviceId = normalizeDeviceId(body.deviceId);
    const message = normalizeMessage(body.message);
    let baseRevision = null;
    if (body.baseRevision !== undefined && body.baseRevision !== null) {
      baseRevision = toInteger(body.baseRevision, 'baseRevision');
    }

    return this.withRepoLock(repo, async () => {
      const { dir, manifest, refs } = await this.readRepoState(repo);
      const current = refs.revision;
      if (baseRevision !== null && baseRevision !== current) {
        throw new HttpError(
          409,
          'stale-revision',
          `baseRevision ${baseRevision} does not match the current revision ${current}`,
          { revision: current },
        );
      }

      const nowIso = new Date().toISOString();
      const nextFiles = { ...(isPlainObject(manifest.files) ? manifest.files : {}) };
      const changedFiles = [];
      let changed = 0;

      for (const entry of files) {
        const previous = nextFiles[entry.path];
        nextFiles[entry.path] = entry;
        if (
          !previous ||
          previous.hash !== entry.hash ||
          previous.size !== entry.size ||
          previous.mtimeMs !== entry.mtimeMs
        ) {
          changedFiles.push(entry);
          changed += 1;
        }
      }

      const removedPaths = [];
      for (const p of deleted) {
        // a path listed in `deleted` always wins over a stale `files` entry
        if (Object.prototype.hasOwnProperty.call(nextFiles, p)) {
          delete nextFiles[p];
          changed += 1;
        }
        if (!removedPaths.includes(p)) removedPaths.push(p);
      }

      const revision = current + 1;
      const historyEntry = {
        revision,
        deviceId,
        message,
        at: nowIso,
        changed,
        files: changedFiles,
        deleted: removedPaths,
      };

      const nextManifest = {
        repo,
        revision,
        updatedAt: nowIso,
        files: nextFiles,
      };
      const nextRefs = {
        repo,
        revision,
        updatedAt: nowIso,
        history: [...refs.history, historyEntry].slice(-MAX_HISTORY_ENTRIES),
      };

      await this.writeRepoState(dir, nextManifest, nextRefs);
      return { revision, changed };
    });
  }

  /**
   * Full manifest when `since` is null; otherwise the accumulated delta of the
   * revisions strictly after `since`. Falls back to the full manifest when the
   * requested revision is older than what the retained history can describe.
   */
  async manifest(repo, since) {
    assertRepoName(repo);
    const { manifest, refs } = await this.readRepoState(repo);
    const revision = refs.revision;
    const full = () => ({
      revision,
      files: Object.values(manifest.files).map((entry) => ({ ...entry })).sort(byPath),
    });

    if (since === null) return full();
    // `since=0` is the documented "give me everything" form: it returns the live
    // file table, never a replayed delta with tombstones.
    if (since === 0) return full();
    if (since > revision) return full(); // client is ahead (e.g. hub restored from backup)
    if (since === revision) return { revision, files: [] };

    const history = refs.history;
    const oldest = history.length ? history[0].revision : null;
    // History is pruned at MAX_HISTORY_ENTRIES; a delta we cannot prove is unsafe.
    if (oldest === null || since < oldest - 1) return full();

    const acc = new Map();
    for (const entry of history) {
      if (entry.revision <= since) continue;
      for (const file of Array.isArray(entry.files) ? entry.files : []) acc.set(file.path, file);
      for (const p of Array.isArray(entry.deleted) ? entry.deleted : []) {
        // Deletions MUST reach the client, so they travel as tombstones. A
        // tombstone carries only the path: it never fabricates hash/size/mtimeMs,
        // which a naive client could mistake for a real zero-byte file.
        acc.set(p, { path: p, deleted: true });
      }
    }
    return { revision, files: [...acc.values()].map((entry) => ({ ...entry })).sort(byPath) };
  }

  async log(repo, limit) {
    assertRepoName(repo);
    const { refs } = await this.readRepoState(repo);
    const entries = [...refs.history]
      .sort((a, b) => b.revision - a.revision)
      .slice(0, limit)
      .map((entry) => ({
        revision: entry.revision,
        deviceId: entry.deviceId,
        message: entry.message,
        at: entry.at,
        changed: entry.changed,
      }));
    return { entries };
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function respondJson(res, status, payload, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function respondBytes(res, status, buffer, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(buffer.length),
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(buffer);
}

/** Collect the request body, enforcing the configured cap. */
function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const tooLarge = () =>
      new HttpError(413, 'payload-too-large', `request body exceeds the ${maxBytes} byte limit`);

    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > maxBytes) settle(reject, tooLarge());
    }

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        // Reject as soon as the cap is crossed, then keep draining so the 413
        // response can still be flushed; hang up only if the client keeps going.
        settle(reject, tooLarge());
        if (total > maxBytes + DRAIN_LIMIT) {
          if (typeof req.destroy === 'function') req.destroy();
        }
        return;
      }
      if (!settled) chunks.push(chunk);
    });

    req.on('end', () => {
      settle(resolve, Buffer.concat(chunks));
    });

    req.on('error', (err) => settle(reject, err));
    req.on('aborted', () => settle(reject, new HttpError(400, 'client-abort', 'client aborted the request')));
  });
}

async function readJsonBody(req, maxBytes) {
  const raw = await readRequestBody(req, maxBytes);
  if (raw.length === 0) {
    throw new HttpError(400, 'bad-request', 'request body must be a JSON object');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad-request', 'request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'bad-request', 'request body must be a JSON object');
  }
  return parsed;
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  if (!match) return null;
  return match[1].trim();
}

/**
 * Constant-time bearer-token comparison. Length mismatch always fails; a dummy
 * compare keeps the failure path from leaking the expected length.
 */
export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function requireMethod(req, allowed) {
  const method = (req.method || 'GET').toUpperCase();
  if (allowed.includes(method)) return method;
  throw new HttpError(405, 'method-not-allowed', `method ${method} is not allowed here`, null, {
    Allow: allowed.join(', '),
  });
}

function decodeSegments(pathname) {
  const raw = pathname.split('/').filter((segment) => segment !== '');
  return raw.map((segment) => {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new HttpError(400, 'bad-request', 'request path contains invalid percent-encoding');
    }
    if (decoded.includes('\u0000')) {
      throw new HttpError(400, 'bad-request', 'request path contains a NUL byte');
    }
    return decoded;
  });
}

function parseSince(searchParams) {
  const raw = searchParams.get('since');
  if (raw === null || raw.trim() === '') return null;
  return toInteger(raw, 'since');
}

function parseLimit(searchParams) {
  const raw = searchParams.get('limit');
  if (raw === null || raw.trim() === '') return DEFAULT_LOG_LIMIT;
  const value = toInteger(raw, 'limit');
  return Math.min(value, MAX_LOG_LIMIT);
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

/**
 * Build the HTTP server. `config` is `{ dataDir, token, maxBodyBytes? }`.
 * The caller owns listening and closing.
 */
export function createHubServer(config) {
  if (!isPlainObject(config) || typeof config.token !== 'string' || config.token.length === 0) {
    throw new Error('createHubServer requires a non-empty token');
  }
  const token = config.token;
  const maxBodyBytes = Number.isInteger(config.maxBodyBytes) ? config.maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
  const store = new HubStore(config.dataDir);
  const startedAt = Date.now();
  let ready = null;

  function ensureReady() {
    if (ready === null) {
      ready = store.init().catch((err) => {
        ready = null;
        throw err;
      });
    }
    return ready;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const segments = decodeSegments(url.pathname);
    await ensureReady();

    if (segments.length === 3 && segments[0] === 'hub' && segments[1] === 'v1' && segments[2] === 'health') {
      requireMethod(req, ['GET']);
      respondJson(res, 200, {
        ok: true,
        version: VERSION,
        uptimeMs: Date.now() - startedAt,
        repos: await store.listRepos(),
      });
      return;
    }

    // Every other route requires the shared bearer token.
    if (!tokenMatches(extractBearerToken(req), token)) {
      throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token');
    }

    if (segments[0] !== 'hub' || segments[1] !== 'v1' || segments[2] !== 'repos' || segments.length < 5) {
      throw new HttpError(404, 'not-found', `no route for ${req.method} ${url.pathname}`);
    }

    const repo = assertRepoName(segments[3]);
    const tail = segments.slice(4);

    if (tail.length === 1 && tail[0] === 'plan') {
      requireMethod(req, ['POST']);
      const body = await readJsonBody(req, maxBodyBytes);
      const files = normalizeFileList(body.files);
      respondJson(res, 200, await store.plan(repo, files));
      return;
    }

    if (tail.length === 1 && tail[0] === 'commit') {
      requireMethod(req, ['POST']);
      const body = await readJsonBody(req, maxBodyBytes);
      const result = await store.commit(repo, body);
      respondJson(res, 200, { ok: true, revision: result.revision, changed: result.changed });
      return;
    }

    if (tail.length === 1 && tail[0] === 'manifest') {
      requireMethod(req, ['GET']);
      respondJson(res, 200, await store.manifest(repo, parseSince(url.searchParams)));
      return;
    }

    if (tail.length === 1 && tail[0] === 'log') {
      requireMethod(req, ['GET']);
      respondJson(res, 200, await store.log(repo, parseLimit(url.searchParams)));
      return;
    }

    if (tail.length === 2 && tail[0] === 'objects') {
      const hash = assertHash(tail[1]);
      const method = requireMethod(req, ['GET', 'PUT']);
      if (method === 'PUT') {
        const buffer = await readRequestBody(req, maxBodyBytes);
        const result = await store.putObject(hash, buffer);
        respondJson(res, 200, { ok: true, hash: result.hash, size: result.size });
        return;
      }
      const buffer = await store.readObject(hash);
      respondBytes(res, 200, buffer, { ETag: hash });
      return;
    }

    throw new HttpError(404, 'not-found', `no route for ${req.method} ${url.pathname}`);
  }

  function handleFailure(req, res, err) {
    if (
      err &&
      (err.code === 'ECONNRESET' ||
        err.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        err.name === 'AbortError' ||
        err.code === 'client-abort')
    ) {
      return; // the client went away; nothing to answer
    }
    const known = err instanceof HttpError ? err : null;
    if (!known) log(`unhandled request error: ${(err && err.stack) || err}`);
    if (res.writableEnded || res.destroyed) return;
    const status = known ? known.status : 500;
    const payload = known
      ? { error: known.code, message: known.message, ...(known.extra || {}) }
      : { error: 'internal-error', message: 'internal error' };
    const headers = known && known.headers ? { ...known.headers } : {};
    if (status === 413) headers.Connection = 'close';
    try {
      respondJson(res, status, payload, headers);
    } catch (writeErr) {
      log(`failed to send error response: ${writeErr && writeErr.message}`);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => handleFailure(req, res, err));
  });

  server.on('clientError', (err, socket) => {
    if (socket && socket.writable) {
      // The HTTP framing was unparseable, so this is the one response that is not
      // produced by the normal JSON responder — keep the body shape identical.
      const body = JSON.stringify({
        error: 'bad-request',
        message: 'malformed HTTP request',
      });
      socket.end(
        'HTTP/1.1 400 Bad Request\r\n' +
          'Content-Type: application/json; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body,
      );
    } else if (socket) {
      socket.destroy();
    }
  });

  server.on('error', (err) => log(`server error: ${(err && err.message) || err}`));

  server.hubStore = store;
  server.maxBodyBytes = maxBodyBytes;
  return server;
}

// ---------------------------------------------------------------------------
// cli
// ---------------------------------------------------------------------------

export function parseArgs(argv, env = process.env) {
  const opts = {
    port: env.DSH_HUB_PORT ? toInteger(env.DSH_HUB_PORT, 'DSH_HUB_PORT', { max: 65535 }) : DEFAULT_PORT,
    host: DEFAULT_HOST,
    dataDir: path.resolve(env.DSH_HUB_DATA || path.join(os.homedir(), '.dsh-hub')),
    tokenFile: env.DSH_HUB_TOKEN_FILE ? path.resolve(env.DSH_HUB_TOKEN_FILE) : null,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let flag = arg;
    let inline = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      const at = arg.indexOf('=');
      flag = arg.slice(0, at);
      inline = arg.slice(at + 1);
    }
    const value = () => {
      if (inline !== null) return inline;
      i += 1;
      if (i >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[i];
    };

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        return opts;
      case '--version':
        opts.version = true;
        return opts;
      case '-p':
      case '--port':
        opts.port = toInteger(value(), 'port', { max: 65535 });
        break;
      case '--host':
        opts.host = value();
        if (!opts.host) throw new Error('--host requires a non-empty address');
        break;
      case '-d':
      case '--data':
        opts.dataDir = path.resolve(value());
        break;
      case '-t':
      case '--token-file':
        opts.tokenFile = path.resolve(value());
        break;
      case '--max-body-bytes':
        opts.maxBodyBytes = toInteger(value(), 'max-body-bytes', { min: 1 });
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

async function loadToken(tokenFile) {
  let raw;
  try {
    raw = await fs.readFile(tokenFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`token file not found: ${tokenFile}`);
    }
    throw new Error(`cannot read token file ${tokenFile}: ${(err && err.message) || err}`);
  }
  const token = raw.trim();
  if (token.length === 0) {
    throw new Error(`token file ${tokenFile} is empty (or contains only whitespace)`);
  }
  return token;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (err) {
    console.error(`dsh-hub: ${err.message}`);
    console.error('Run `node server/hub.mjs --help` for usage.');
    process.exitCode = 2;
    return null;
  }

  // Only the long-running CLI installs process-level guards. Importing this module
  // (tests, embedding) must not mutate the host process's global handlers.
  if (!process.__dshHubGuards) {
    process.__dshHubGuards = true;
    process.on('unhandledRejection', (reason) => {
      log(`unhandled rejection: ${(reason && reason.stack) || reason}`);
    });
    process.on('uncaughtException', (err) => {
      log(`uncaught exception: ${(err && err.stack) || err}`);
    });
  }

  if (opts.help) {
    process.stdout.write(HELP);
    return null;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return null;
  }

  if (!opts.tokenFile) {
    console.error(
      'dsh-hub: refusing to start: no token file configured.\n' +
        '         Pass --token-file <path> (or set DSH_HUB_TOKEN_FILE).',
    );
    process.exitCode = 1;
    return null;
  }

  let token;
  try {
    token = await loadToken(opts.tokenFile);
  } catch (err) {
    console.error(`dsh-hub: refusing to start: ${err.message}`);
    process.exitCode = 1;
    return null;
  }

  const store = new HubStore(opts.dataDir);
  await store.init();

  const server = createHubServer({ dataDir: opts.dataDir, token, maxBodyBytes: opts.maxBodyBytes });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(opts.port, opts.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : opts.port;
  const shownHost = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  process.stdout.write(
    `dsh-hub ${VERSION} listening on http://${shownHost}:${boundPort} ` +
      `(data=${opts.dataDir}, token-file=${opts.tokenFile})\n`,
  );
  if (!isLoopbackHost(opts.host)) {
    log(`warning: bound to ${opts.host}; the hub is reachable from the network — use TLS or a private network`);
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`dsh-hub: fatal: ${(err && err.message) || err}`);
    process.exit(1);
  });
}
