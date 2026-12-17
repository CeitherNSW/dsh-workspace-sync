#!/usr/bin/env node
/**
 * Integration tests for the dsh-hub reference server.
 *
 *   node --test server/test/hub.test.mjs
 *
 * Starts the real CLI as a child process on an ephemeral port (--port 0) with a
 * throwaway data directory, drives it over HTTP, and always shuts the child
 * process down and removes the temp directory in `finally`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_PATH = fileURLToPath(new URL('../hub.mjs', import.meta.url));
const NODE = process.execPath;
const START_TIMEOUT_MS = 15000;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Spawn `server/hub.mjs` on port 0 and resolve once it reports its address. */
async function startHub(extraArgs = []) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-hub-test-'));
  const tokenFile = path.join(dir, 'token');
  const token = `test-token-${randomBytes(16).toString('hex')}`;
  await fs.writeFile(tokenFile, `${token}\n`);
  const dataDir = path.join(dir, 'data');

  const child = spawn(
    NODE,
    [
      HUB_PATH,
      '--port',
      '0',
      '--host',
      '127.0.0.1',
      '--data',
      dataDir,
      '--token-file',
      tokenFile,
      ...extraArgs,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const base = await new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`hub did not start within ${START_TIMEOUT_MS}ms; stderr:\n${stderr}`));
    }, START_TIMEOUT_MS);
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const match = /listening on (http:\/\/[^\s]+)/.exec(out);
      if (match) done(resolve, match[1]);
    });
    child.once('error', (err) => done(reject, err));
    child.once('exit', (code, signal) => {
      done(reject, new Error(`hub exited early (code=${code} signal=${signal}); stderr:\n${stderr}`));
    });
  });

  return { child, dir, token, dataDir, base, stderr: () => stderr };
}

/** Terminate the child process and delete its temp directory. Safe to re-run. */
async function stopHub(handle) {
  if (!handle) return;
  const { child, dir } = handle;
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(2000)]);
      if (child.exitCode === null && child.signalCode === null) {
        const killed = once(child, 'exit');
        child.kill('SIGKILL');
        await Promise.race([killed, sleep(2000)]);
      }
    }
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Minimal fetch wrapper around one hub. `token: null` sends no Authorization header. */
function makeClient(base, defaultToken) {
  const client = {
    base,
    async request(method, route, opts = {}) {
      const { token = defaultToken, body, headers = {} } = opts;
      const merged = { ...headers };
      if (token !== null && token !== undefined) merged.authorization = `Bearer ${token}`;
      const init = { method, headers: merged };
      if (body !== undefined) {
        init.body = body;
        merged['content-type'] = Buffer.isBuffer(body)
          ? 'application/octet-stream'
          : 'application/json';
      }
      const res = await fetch(`${base}${route}`, init);
      const raw = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || '';
      let json = null;
      if (contentType.includes('application/json')) {
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          json = null;
        }
      }
      return { res, status: res.status, headers: res.headers, raw, json };
    },
    get(route, opts) {
      return client.request('GET', route, opts);
    },
    post(route, payload, opts = {}) {
      const body =
        payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload);
      return client.request('POST', route, { ...opts, body });
    },
    put(route, payload, opts = {}) {
      return client.request('PUT', route, { ...opts, body: payload });
    },
  };
  return client;
}

test('dsh-hub reference server', async (t) => {
  let hub = null;
  let big = null;
  try {
    hub = await startHub();
    const api = makeClient(hub.base, hub.token);
    const anon = makeClient(hub.base, null);

    const bodyA = Buffer.from('alpha content\n');
    const bodyB = Buffer.from('bravo content\n');
    const bodyC = Buffer.from('charlie content\n');
    const hashA = sha256(bodyA);
    const hashB = sha256(bodyB);
    const hashC = sha256(bodyC);

    await t.test('GET /hub/v1/health is unauthenticated', async () => {
      const { status, json } = await anon.get('/hub/v1/health');
      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(typeof json.version, 'string');
      assert.equal(typeof json.uptimeMs, 'number');
      assert.ok(json.uptimeMs >= 0);
      assert.deepEqual(json.repos, []);
    });

    await t.test('missing or wrong bearer token returns 401 unauthorized', async () => {
      const missing = await anon.get('/hub/v1/repos/main/manifest');
      assert.equal(missing.status, 401);
      assert.equal(missing.json.error, 'unauthorized');
      assert.equal(typeof missing.json.message, 'string');

      const wrong = await api.get('/hub/v1/repos/main/manifest', { token: 'wrong-token' });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.json.error, 'unauthorized');

      const empty = await api.get('/hub/v1/repos/main/manifest', { token: '' });
      assert.equal(empty.status, 401);

      const nonBearer = await api.get('/hub/v1/repos/main/manifest', {
        token: null,
        headers: { authorization: 'Basic YWJj' },
      });
      assert.equal(nonBearer.status, 401);
      assert.equal(nonBearer.json.error, 'unauthorized');

      const putUnauthorized = await anon.put(`/hub/v1/repos/main/objects/${hashA}`, bodyA);
      assert.equal(putUnauthorized.status, 401);
      assert.equal(putUnauthorized.json.error, 'unauthorized');

      const commitUnauthorized = await anon.post('/hub/v1/repos/main/commit', {
        deviceId: 'd',
        baseRevision: 0,
        files: [],
        deleted: [],
      });
      assert.equal(commitUnauthorized.status, 401);
    });

    await t.test('plan reports missing hashes', async () => {
      const { status, json } = await api.post('/hub/v1/repos/main/plan', {
        deviceId: 'device-a',
        files: [{ path: 'a.txt', hash: hashA, size: bodyA.length, mtimeMs: 1000 }],
      });
      assert.equal(status, 200);
      assert.deepEqual(json.missing, [hashA]);
      assert.deepEqual(json.upload, [hashA]);
    });

    await t.test('PUT object stores bytes and plan then reports nothing missing', async () => {
      const first = await api.put(`/hub/v1/repos/main/objects/${hashA}`, bodyA);
      assert.equal(first.status, 200);
      assert.deepEqual(first.json, { ok: true, hash: hashA, size: bodyA.length });

      const again = await api.put(`/hub/v1/repos/main/objects/${hashA}`, bodyA);
      assert.equal(again.status, 200);
      assert.equal(again.json.hash, hashA);

      const plan = await api.post('/hub/v1/repos/main/plan', {
        deviceId: 'device-a',
        files: [
          { path: 'a.txt', hash: hashA, size: bodyA.length, mtimeMs: 1000 },
          { path: 'b.txt', hash: hashB, size: bodyB.length, mtimeMs: 2000 },
        ],
      });
      assert.equal(plan.status, 200);
      assert.deepEqual(plan.json.missing, [hashB]);
      assert.deepEqual(plan.json.upload, [hashB]);

      const expected = path.join(hub.dataDir, 'objects', hashA.slice(0, 2), hashA);
      assert.deepEqual(await fs.readFile(expected), bodyA);
    });

    await t.test('commit creates revision 1 and persists manifest + refs', async () => {
      await api.put(`/hub/v1/repos/main/objects/${hashB}`, bodyB);

      const commit = await api.post('/hub/v1/repos/main/commit', {
        deviceId: 'device-a',
        baseRevision: 0,
        message: 'first sync',
        files: [
          { path: 'a.txt', hash: hashA, size: bodyA.length, mtimeMs: 1000 },
          { path: 'b.txt', hash: hashB, size: bodyB.length, mtimeMs: 2000 },
        ],
        deleted: [],
      });
      assert.equal(commit.status, 200, JSON.stringify(commit.json));
      assert.deepEqual(commit.json, { ok: true, revision: 1, changed: 2 });

      const manifest = await api.get('/hub/v1/repos/main/manifest');
      assert.equal(manifest.status, 200);
      assert.equal(manifest.json.revision, 1);
      assert.deepEqual(manifest.json.files, [
        { path: 'a.txt', hash: hashA, size: bodyA.length, mtimeMs: 1000 },
        { path: 'b.txt', hash: hashB, size: bodyB.length, mtimeMs: 2000 },
      ]);

      const repoDir = path.join(hub.dataDir, 'repos', 'main');
      const refs = JSON.parse(await fs.readFile(path.join(repoDir, 'refs.json'), 'utf8'));
      assert.equal(refs.revision, 1);
      const manifestOnDisk = JSON.parse(await fs.readFile(path.join(repoDir, 'manifest.json'), 'utf8'));
      assert.equal(manifestOnDisk.revision, 1);
    });

    await t.test('stale baseRevision returns 409 stale-revision', async () => {
      const stale = await api.post('/hub/v1/repos/main/commit', {
        deviceId: 'device-b',
        baseRevision: 0,
        message: 'stale write',
        files: [{ path: 'a.txt', hash: hashA, size: bodyA.length, mtimeMs: 1000 }],
        deleted: [],
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error, 'stale-revision');
      assert.equal(stale.json.revision, 1);
      assert.equal(typeof stale.json.message, 'string');

      const manifest = await api.get('/hub/v1/repos/main/manifest');
      assert.equal(manifest.json.revision, 1);
      assert.equal(manifest.json.files.length, 2);
    });

    await t.test('commit applies additions and deletions as revision 2', async () => {
      await api.put(`/hub/v1/repos/main/objects/${hashC}`, bodyC);
      const commit = await api.post('/hub/v1/repos/main/commit', {
        deviceId: 'device-b',
        baseRevision: 1,
        message: 'swap a for c',
        files: [{ path: 'c.txt', hash: hashC, size: bodyC.length, mtimeMs: 3000 }],
        deleted: ['a.txt'],
      });
      assert.equal(commit.status, 200, JSON.stringify(commit.json));
      assert.deepEqual(commit.json, { ok: true, revision: 2, changed: 2 });

      const full = await api.get('/hub/v1/repos/main/manifest');
      assert.deepEqual(full.json.files, [
        { path: 'b.txt', hash: hashB, size: bodyB.length, mtimeMs: 2000 },
        { path: 'c.txt', hash: hashC, size: bodyC.length, mtimeMs: 3000 },
      ]);
    });

    await t.test('manifest?since=<revision> returns only the delta', async () => {
      const delta = await api.get('/hub/v1/repos/main/manifest?since=1');
      assert.equal(delta.status, 200);
      assert.equal(delta.json.revision, 2);
      // c.txt was added; a.txt was deleted and must arrive as a tombstone.
      assert.deepEqual(delta.json.files, [
        { path: 'a.txt', deleted: true },
        { path: 'c.txt', hash: hashC, size: bodyC.length, mtimeMs: 3000 },
      ]);

      const current = await api.get('/hub/v1/repos/main/manifest?since=2');
      assert.equal(current.status, 200);
      assert.equal(current.json.revision, 2);
      assert.deepEqual(current.json.files, []);

      const full = await api.get('/hub/v1/repos/main/manifest?since=0');
      assert.equal(full.json.revision, 2);
      assert.deepEqual(
        full.json.files.map((f) => f.path),
        ['b.txt', 'c.txt'],
      );

      const future = await api.get('/hub/v1/repos/main/manifest?since=99');
      assert.equal(future.json.revision, 2);
      assert.deepEqual(
        future.json.files.map((f) => f.path),
        ['b.txt', 'c.txt'],
      );

      // A deletion older than the requested window must not be replayed.
      const tombstoneOnly = await api.get('/hub/v1/repos/main/manifest?since=2');
      assert.deepEqual(tombstoneOnly.json.files, []);

      const bad = await api.get('/hub/v1/repos/main/manifest?since=nope');
      assert.equal(bad.status, 400);
      assert.equal(typeof bad.json.error, 'string');
      assert.equal(typeof bad.json.message, 'string');
    });

    await t.test('deletions replicate to a device that syncs later', async () => {
      // device-b had revision 1 (a.txt + b.txt); it must learn that a.txt is gone.
      const delta = await api.get('/hub/v1/repos/main/manifest?since=1');
      const paths = delta.json.files.map((f) => f.path);
      assert.deepEqual(paths, ['a.txt', 'c.txt']);
      const tombstone = delta.json.files.find((f) => f.path === 'a.txt');
      assert.equal(tombstone.deleted, true);
      assert.deepEqual(tombstone, { path: 'a.txt', deleted: true });
      assert.equal(delta.json.files.find((f) => f.path === 'c.txt').deleted, undefined);

      // after applying the delta the device is at the current revision with no work left
      const caughtUp = await api.get(`/hub/v1/repos/main/manifest?since=${delta.json.revision}`);
      assert.deepEqual(caughtUp.json.files, []);
    });

    await t.test('GET object returns raw bytes with octet-stream and ETag', async () => {
      const { status, headers, raw } = await api.get(`/hub/v1/repos/main/objects/${hashB}`);
      assert.equal(status, 200);
      assert.equal(headers.get('content-type'), 'application/octet-stream');
      assert.equal(headers.get('etag'), hashB);
      assert.deepEqual(raw, bodyB);

      const missing = await api.get(`/hub/v1/repos/main/objects/${sha256(Buffer.from('never uploaded'))}`);
      assert.equal(missing.status, 404);
      assert.equal(typeof missing.json.error, 'string');
    });

    await t.test('PUT object rejects a hash mismatch with 400', async () => {
      const wrongHash = sha256(Buffer.from('something else entirely'));
      const { status, json } = await api.put(
        `/hub/v1/repos/main/objects/${wrongHash}`,
        Buffer.from('tampered'),
      );
      assert.equal(status, 400);
      assert.equal(json.error, 'hash-mismatch');
      assert.equal(typeof json.message, 'string');

      const fetchBack = await api.get(`/hub/v1/repos/main/objects/${wrongHash}`);
      assert.equal(fetchBack.status, 404);
    });

    await t.test('invalid repo/hash/path values are rejected with 400', async () => {
      const cases = [
        ['/hub/v1/repos/%2e%2e%2f%2e%2e/manifest', 'path traversal in repo'],
        ['/hub/v1/repos/bad*name/manifest', 'illegal character in repo'],
        [`/hub/v1/repos/${'x'.repeat(65)}/manifest`, 'repo longer than 64 chars'],
        ['/hub/v1/repos/main/objects/NOTAHASH', 'non-hex hash'],
        [`/hub/v1/repos/main/objects/${'A'.repeat(64)}`, 'uppercase hash'],
      ];
      for (const [route, label] of cases) {
        const { status, json } = await api.get(route);
        assert.equal(status, 400, `${label} should be 400`);
        assert.equal(typeof json.error, 'string');
        assert.equal(typeof json.message, 'string');
      }

      const traversalCommit = await api.post('/hub/v1/repos/main/commit', {
        deviceId: 'device-a',
        baseRevision: 2,
        message: 'escape',
        files: [{ path: '../../etc/passwd', hash: hashA, size: bodyA.length, mtimeMs: 1 }],
        deleted: [],
      });
      assert.equal(traversalCommit.status, 400);
      assert.equal(typeof traversalCommit.json.error, 'string');

      const absolutePath = await api.post('/hub/v1/repos/main/commit', {
        deviceId: 'device-a',
        baseRevision: 2,
        message: 'absolute',
        files: [{ path: '/etc/passwd', hash: hashA, size: bodyA.length, mtimeMs: 1 }],
        deleted: [],
      });
      assert.equal(absolutePath.status, 400);

      const badPlan = await api.post('/hub/v1/repos/main/plan', { deviceId: 'device-a', files: 'nope' });
      assert.equal(badPlan.status, 400);

      const noBody = await api.post('/hub/v1/repos/main/commit');
      assert.equal(noBody.status, 400);

      const badJson = await api.post('/hub/v1/repos/main/commit', '{not json');
      assert.equal(badJson.status, 400);
    });

    await t.test('log returns newest-first entries and honours limit', async () => {
      const { status, json } = await api.get('/hub/v1/repos/main/log?limit=10');
      assert.equal(status, 200);
      assert.equal(json.entries.length, 2);
      assert.equal(json.entries[0].revision, 2);
      assert.equal(json.entries[1].revision, 1);
      for (const entry of json.entries) {
        assert.equal(typeof entry.revision, 'number');
        assert.equal(typeof entry.deviceId, 'string');
        assert.equal(typeof entry.message, 'string');
        assert.equal(typeof entry.at, 'string');
        assert.ok(!Number.isNaN(Date.parse(entry.at)), `unparseable timestamp ${entry.at}`);
        assert.equal(typeof entry.changed, 'number');
      }
      assert.equal(json.entries[0].deviceId, 'device-b');
      assert.equal(json.entries[1].message, 'first sync');

      const limited = await api.get('/hub/v1/repos/main/log?limit=1');
      assert.deepEqual(
        limited.json.entries.map((e) => e.revision),
        [2],
      );

      const bad = await api.get('/hub/v1/repos/main/log?limit=-1');
      assert.equal(bad.status, 400);
    });

    await t.test('unknown routes return a JSON 404 and wrong methods a 405', async () => {
      const notFound = await api.get('/hub/v1/nope');
      assert.equal(notFound.status, 404);
      assert.equal(typeof notFound.json.error, 'string');
      assert.equal(typeof notFound.json.message, 'string');

      const method = await api.request('DELETE', '/hub/v1/repos/main/manifest');
      assert.equal(method.status, 405);
      assert.equal(typeof method.json.error, 'string');

      const healthPost = await anon.post('/hub/v1/health');
      assert.equal(healthPost.status, 405);
    });

    await t.test('health lists repositories and the server is still alive', async () => {
      const { status, json } = await anon.get('/hub/v1/health');
      assert.equal(status, 200);
      assert.deepEqual(json.repos, ['main']);
    });

    await t.test('a second repository is isolated from the first', async () => {
      const other = await api.post('/hub/v1/repos/other/commit', {
        deviceId: 'device-c',
        baseRevision: 0,
        message: 'other repo',
        files: [{ path: 'only.txt', hash: hashA, size: bodyA.length, mtimeMs: 10 }],
        deleted: [],
      });
      assert.equal(other.status, 200, JSON.stringify(other.json));
      assert.equal(other.json.revision, 1);

      const main = await api.get('/hub/v1/repos/main/manifest');
      assert.equal(main.json.revision, 2);
      assert.deepEqual(
        main.json.files.map((f) => f.path),
        ['b.txt', 'c.txt'],
      );

      const health = await anon.get('/hub/v1/health');
      assert.deepEqual(health.json.repos, ['main', 'other']);
    });

    await t.test('--max-body-bytes rejects oversized bodies with 413', async () => {
      big = await startHub(['--max-body-bytes', '1024']);
      const bigApi = makeClient(big.base, big.token);
      const oversized = Buffer.alloc(4096, 0x61);
      const { status, json } = await bigApi.put(
        `/hub/v1/repos/main/objects/${sha256(oversized)}`,
        oversized,
      );
      assert.equal(status, 413);
      assert.equal(typeof json.error, 'string');

      const health = await makeClient(big.base, null).get('/hub/v1/health');
      assert.equal(health.status, 200);
    });

    await t.test('client abort does not crash the server', async () => {
      const controller = new AbortController();
      const promise = fetch(`${hub.base}/hub/v1/repos/main/objects/${hashA}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${hub.token}`,
          'content-type': 'application/octet-stream',
        },
        body: Buffer.alloc(1024 * 512, 0x62),
        signal: controller.signal,
      }).catch(() => null);
      setTimeout(() => controller.abort(), 20);
      await promise;
      await sleep(100);
      const health = await anon.get('/hub/v1/health');
      assert.equal(health.status, 200);
    });
  } finally {
    await stopHub(big);
    await stopHub(hub);
  }
});
