/**
 * Tests for packages/lib/sync-core.mjs
 *
 * Uses only Node stdlib. Every temp directory is created under os.tmpdir()
 * and removed in a finally block (or via t.after).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_IGNORE_PATTERNS,
  MANIFEST_DIR,
  MANIFEST_NAME,
  applyToWorktree,
  buildState,
  hashBuffer,
  matchesAny,
  parsePatterns,
  planSync,
  readManifest,
} from '../packages/lib/sync-core.mjs';

/** Create a unique temp dir and guarantee its removal. */
async function tempDir(t, prefix = 'dsh-sync-core-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Write a file, creating parents. */
async function writeFileAt(root, rel, contents) {
  const abs = join(root, ...rel.split('/'));
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, contents);
  return abs;
}

/** Recursively list relative POSIX paths of every file under `dir`. */
async function listFiles(dir, prefix = '') {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await listFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------
// patterns
// ---------------------------------------------------------------------------

test('DEFAULT_IGNORE_PATTERNS holds the documented globs', () => {
  assert.deepEqual([...DEFAULT_IGNORE_PATTERNS], [
    '**/session.lock',
    '**/*.lock',
    '.credentials.yaml',
    '**/.credentials.yaml',
    'cache/**',
    'telemetry/**',
    'attachments/**',
    '**/*.tmp',
    '**/.DS_Store',
    'logs/**',
  ]);
  assert.ok(Object.isFrozen(DEFAULT_IGNORE_PATTERNS));
});

test('matchesAny implements **, *, ? and basename matching', () => {
  const [dotLock] = parsePatterns(['**/*.lock']);
  const [cacheDir] = parsePatterns(['cache/**']);
  const [dsStore] = parsePatterns(['**/.DS_Store']);

  // `**/` matches zero directories.
  assert.equal(matchesAny('session.lock', dotLock), true);
  assert.equal(matchesAny('a/session.lock', dotLock), true);
  assert.equal(matchesAny('a/b/c/session.lock', dotLock), true);
  assert.equal(matchesAny('state.lock', dotLock), true);
  assert.equal(matchesAny('a/state.lock', dotLock), true);
  assert.equal(matchesAny('locked', dotLock), false);
  assert.equal(matchesAny('a/notes.txt', dotLock), false);

  assert.equal(matchesAny('cache', cacheDir), true);
  assert.equal(matchesAny('cache/x.json', cacheDir), true);
  assert.equal(matchesAny('cache/deep/x.json', cacheDir), true);
  // A pattern containing `/` is anchored at the scanned root, so a nested
  // `a/cache/x.json` is not matched by `cache/**`.
  assert.equal(matchesAny('a/cache/x.json', cacheDir), false);
  assert.equal(matchesAny('cached/x.json', cacheDir), false);

  assert.equal(matchesAny('.DS_Store', dsStore), true);
  assert.equal(matchesAny('deep/.DS_Store', dsStore), true);

  // `*` stays inside one segment, `?` matches one non-slash char.
  assert.equal(matchesAny('a/b.txt', ['a/*']), true);
  assert.equal(matchesAny('a/b/c.txt', ['a/*']), false);
  assert.equal(matchesAny('ab', ['a?']), true);
  assert.equal(matchesAny('a/b', ['a?']), false);

  // A pattern without `/` matches a basename at any depth.
  assert.equal(matchesAny('notes.md', ['.credentials.yaml']), false);
  assert.equal(matchesAny('.credentials.yaml', ['.credentials.yaml']), true);
  assert.equal(matchesAny('nested/.credentials.yaml', ['**/.credentials.yaml']), true);

  // Raw strings are accepted without pre-compiling, POSIX separators only.
  assert.equal(matchesAny('logs/x.txt', 'logs/**'), true);
  assert.equal(matchesAny('logs\\x.txt', 'logs/**'), true);
  assert.equal(matchesAny('logs/deep/x.txt', DEFAULT_IGNORE_PATTERNS.map((p) => p)), true);

  assert.equal(matchesAny('anything', []), false);
  assert.equal(matchesAny('anything', undefined), false);
});

test('parsePatterns normalizes stray prefixes and accepts RegExp', () => {
  const compiled = parsePatterns(['./cache/**', '/logs/**', '', '  ', 'notes/*.md']);
  assert.equal(compiled.length, 3);
  assert.ok(compiled.every((r) => r instanceof RegExp));
  assert.equal(matchesAny('cache/a', compiled), true);
  assert.equal(matchesAny('logs/a', compiled), true);
  assert.equal(matchesAny('notes/a.md', compiled), true);

  const viaRegExp = parsePatterns([/^foo\/bar$/]);
  assert.equal(matchesAny('foo/bar', viaRegExp), true);
  assert.equal(matchesAny('foo/baz', viaRegExp), false);

  assert.deepEqual(parsePatterns(undefined), []);
  assert.deepEqual(parsePatterns([]), []);
});

// ---------------------------------------------------------------------------
// buildState
// ---------------------------------------------------------------------------

test('buildState hashes, sorts, applies defaults and reports stats', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  await writeFileAt(root, 'a.txt', 'alpha\n');
  await writeFileAt(root, 'nested/b.txt', 'bravo\n');
  await writeFileAt(root, 'nested/secret.lock', 'lock\n');
  await writeFileAt(root, 'cache/c.txt', 'cached\n');
  await writeFileAt(root, '.DS_Store', 'junk');
  await writeFileAt(root, 'session.lock', 'lock\n');

  const state = await buildState(root, { deviceId: 'device-a' });

  assert.deepEqual(Object.keys(state.files), ['a.txt', 'nested/b.txt']);
  assert.deepEqual(state.files['a.txt'], {
    size: 6,
    mtimeMs: state.files['a.txt'].mtimeMs,
    hash: sha256('alpha\n'),
    mode: state.files['a.txt'].mode,
  });
  assert.equal(state.files['nested/b.txt'].hash, sha256('bravo\n'));
  assert.equal(state.root, root);
  assert.equal(state.deviceId, 'device-a');
  assert.ok(!Number.isNaN(Date.parse(state.generatedAt)));

  // ignored files and the ignored `cache/` subtree are never recorded
  for (const rel of ['nested/secret.lock', 'cache/c.txt', '.DS_Store', 'session.lock']) {
    assert.equal(rel in state.files, false, `${rel} must be ignored`);
  }

  // exact scan accounting for this fixture: 2 included files, 3 ignored files
  // and the ignored `cache/` directory itself.
  assert.deepEqual(state.stats, { scanned: 7, included: 2, ignored: 4, bytes: 12 });

  // stable JSON: keys sorted
  const keys = Object.keys(state.files);
  assert.deepEqual(keys, [...keys].sort());
});

test('buildState honours ignore, extensions and maxFileBytes', async (t) => {
  const root = await tempDir(t, 'dsh-sync-opts-');
  await writeFileAt(root, 'keep.md', 'x');
  await writeFileAt(root, 'keep.txt', 'x');
  await writeFileAt(root, 'bin/blob.md', 'y');
  await writeFileAt(root, 'big.md', 'z'.repeat(64));

  const onlyMd = await buildState(root, { extensions: ['md'] });
  assert.deepEqual(Object.keys(onlyMd.files), ['big.md', 'bin/blob.md', 'keep.md']);

  // `extensions` filters by suffix; `maxFileBytes` drops anything larger.
  const small = await buildState(root, { extensions: ['md'], maxFileBytes: 10 });
  assert.deepEqual(Object.keys(small.files), ['bin/blob.md', 'keep.md']);
  assert.equal(small.stats.ignored, 2, 'keep.txt has the wrong extension, big.md is too large');

  const ignoredBin = await buildState(root, { ignore: ['bin/**'] });
  assert.deepEqual(Object.keys(ignoredBin.files).sort(), ['big.md', 'keep.md', 'keep.txt']);

  // an empty ignore list means "no defaults"
  const noIgnore = await buildState(root, { ignore: [] });
  assert.ok('keep.txt' in noIgnore.files);
});

test('buildState never follows symlinks and tolerates a missing root', async (t) => {
  const root = await tempDir(t, 'dsh-sync-link-');
  const outside = await tempDir(t, 'dsh-sync-out-');
  await writeFileAt(root, 'real/inside.txt', 'hello');
  await writeFileAt(outside, 'secret.txt', 'do-not-sync');

  await symlink(join(root, 'real'), join(root, 'link-inside'), 'dir');
  await symlink(join(outside, 'secret.txt'), join(root, 'link-file'), 'file');
  await symlink(outside, join(root, 'link-outside'), 'dir');

  const state = await buildState(root);
  assert.deepEqual(Object.keys(state.files), ['real/inside.txt']);

  const missing = await buildState(join(root, 'does-not-exist'));
  assert.deepEqual(missing.files, {});
  assert.deepEqual(missing.stats, { scanned: 0, included: 0, ignored: 0, bytes: 0 });
});

// ---------------------------------------------------------------------------
// applyToWorktree
// ---------------------------------------------------------------------------

test('applyToWorktree copies new files, then only rewrites what changed', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  const tree = await tempDir(t, 'dsh-sync-tree-');
  const dataDir = join(tree, 'data');

  await writeFileAt(root, 'a.txt', 'alpha\n');
  await writeFileAt(root, 'nested/b.txt', 'bravo\n');
  await writeFileAt(root, 'untouched/c.txt', 'charlie\n');

  const first = await buildState(root, { deviceId: 'dev-1' });
  const applied1 = await applyToWorktree(first, root, dataDir);

  assert.deepEqual(applied1.copied, ['a.txt', 'nested/b.txt', 'untouched/c.txt']);
  assert.deepEqual(applied1.updated, []);
  assert.deepEqual(applied1.deleted, []);
  assert.equal(applied1.unchanged, 0);
  assert.equal(applied1.bytesWritten, 6 + 6 + 8);
  assert.equal(await readFile(join(dataDir, 'nested/b.txt'), 'utf8'), 'bravo\n');
  assert.deepEqual(await listFiles(dataDir), ['a.txt', 'nested/b.txt', 'untouched/c.txt']);

  // Remember destination mtimes to prove unchanged files are not rewritten.
  const before = {};
  for (const rel of await listFiles(dataDir)) before[rel] = (await stat(join(dataDir, rel))).mtimeMs;

  // Change exactly one source file.
  await writeFileAt(root, 'nested/b.txt', 'bravo II\n');

  const second = await buildState(root, { deviceId: 'dev-1' });
  const applied2 = await applyToWorktree(second, root, dataDir);

  assert.deepEqual(applied2.copied, []);
  assert.deepEqual(applied2.updated, ['nested/b.txt']);
  assert.deepEqual(applied2.deleted, []);
  assert.equal(applied2.unchanged, 2);
  assert.equal(await readFile(join(dataDir, 'nested/b.txt'), 'utf8'), 'bravo II\n');

  // untouched files keep their recorded mtime => they were never written
  for (const rel of ['a.txt', 'untouched/c.txt']) {
    assert.equal((await stat(join(dataDir, rel))).mtimeMs, before[rel], `${rel} must not be rewritten`);
  }
  assert.notEqual((await stat(join(dataDir, 'nested/b.txt'))).mtimeMs, before['nested/b.txt']);

  // A third pass with no source change is a complete no-op.
  const applied3 = await applyToWorktree(await buildState(root), root, dataDir);
  assert.deepEqual(applied3.copied, []);
  assert.deepEqual(applied3.updated, []);
  assert.deepEqual(applied3.deleted, []);
  assert.equal(applied3.unchanged, 3);
});

test('applyToWorktree propagates deletions and prunes empty directories', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  const tree = await tempDir(t, 'dsh-sync-tree-');
  const dataDir = join(tree, 'data');

  await writeFileAt(root, 'keep.txt', 'keep\n');
  await writeFileAt(root, 'gone/one.txt', 'one\n');
  await writeFileAt(root, 'gone/deep/two.txt', 'two\n');

  await applyToWorktree(await buildState(root), root, dataDir);
  assert.deepEqual(await listFiles(dataDir), ['gone/deep/two.txt', 'gone/one.txt', 'keep.txt']);

  await rm(join(root, 'gone'), { recursive: true, force: true });

  const applied = await applyToWorktree(await buildState(root), root, dataDir);
  assert.deepEqual(applied.deleted, ['gone/deep/two.txt', 'gone/one.txt']);
  assert.deepEqual(await listFiles(dataDir), ['keep.txt']);

  // the emptied directories are pruned, not left behind
  const entries = await readdir(dataDir);
  assert.deepEqual(entries, ['keep.txt']);
});

test('applyToWorktree writes a manifest that round-trips', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  const tree = await tempDir(t, 'dsh-sync-tree-');
  const dataDir = join(tree, 'data');

  await writeFileAt(root, 'a.txt', 'alpha\n');
  await writeFileAt(root, 'nested/b.txt', 'bravo\n');

  const state = await buildState(root, { deviceId: 'dev-roundtrip' });
  await applyToWorktree(state, root, dataDir);

  const manifest = await readManifest(tree);
  assert.ok(manifest, 'manifest must exist');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.deviceId, 'dev-roundtrip');
  assert.equal(manifest.generatedAt, state.generatedAt);
  assert.deepEqual(Object.keys(manifest.files), ['a.txt', 'nested/b.txt']);
  for (const rel of Object.keys(state.files)) {
    assert.equal(manifest.files[rel].hash, state.files[rel].hash);
    assert.equal(manifest.files[rel].size, state.files[rel].size);
    assert.equal(manifest.files[rel].mtimeMs, state.files[rel].mtimeMs);
    assert.equal(manifest.files[rel].mode, state.files[rel].mode);
  }

  // The manifest lives in <worktreeDataDir>/../.dsh-sync/manifest.json
  const onDisk = JSON.parse(
    await readFile(join(tree, MANIFEST_DIR, MANIFEST_NAME), 'utf8'),
  );
  assert.deepEqual(onDisk, manifest);

  // readManifest returns undefined when absent
  assert.equal(await readManifest(join(tree, 'no-such-tree')), undefined);
});

test('applyToWorktree trusts the manifest hash and never deletes .dsh-sync', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  const tree = await tempDir(t, 'dsh-sync-tree-');
  const dataDir = join(tree, 'data');

  await writeFileAt(root, 'a.txt', 'alpha\n');
  await writeFileAt(root, 'b.txt', 'bravo\n');

  const state = await buildState(root, { deviceId: 'dev-1' });
  await applyToWorktree(state, root, dataDir);

  // Same-size, same-mtime destination change: the manifest is authoritative,
  // so the file is reported unchanged and left alone.
  const dest = join(dataDir, 'a.txt');
  const info = await stat(dest);
  await writeFile(dest, 'ALPHA\n'); // same length as 'alpha\n'
  await utimes(dest, info.atime, info.mtime);

  const again = await applyToWorktree(await buildState(root), root, dataDir);
  assert.deepEqual(again.updated, []);
  assert.equal(again.unchanged, 2);
  assert.equal(await readFile(dest, 'utf8'), 'ALPHA\n');

  // A manifest entry whose file vanished is restored.
  await rm(dest, { force: true });
  const restored = await applyToWorktree(await buildState(root), root, dataDir);
  assert.deepEqual(restored.copied, ['a.txt']);
  assert.equal(await readFile(dest, 'utf8'), 'alpha\n');

  // The manifest directory is never treated as stale worktree content.
  const manifest = await readManifest(tree);
  assert.ok(manifest);
  assert.deepEqual((await listFiles(dataDir)), ['a.txt', 'b.txt']);
});

test('applyToWorktree applies modes and excludes ignored files from the tree', async (t) => {
  const root = await tempDir(t, 'dsh-sync-src-');
  const tree = await tempDir(t, 'dsh-sync-tree-');
  const dataDir = join(tree, 'data');

  await writeFileAt(root, 'script.sh', '#!/bin/sh\necho hi\n');
  await writeFileAt(root, 'cache/skip.txt', 'nope');
  await writeFileAt(root, 'boring.tmp', 'nope');
  await writeFileAt(root, 'state.lock', 'nope');

  const state = await buildState(root);
  assert.deepEqual(Object.keys(state.files), ['script.sh']);

  await applyToWorktree(state, root, dataDir);
  const mode = (await stat(join(dataDir, 'script.sh'))).mode & 0o777;
  assert.equal(mode, state.files['script.sh'].mode);

  // ignored files are never present in the worktree
  const present = await listFiles(dataDir);
  for (const rel of ['cache/skip.txt', 'boring.tmp', 'state.lock']) {
    assert.equal(present.includes(rel), false, `${rel} must not be mirrored`);
  }
  assert.deepEqual(present, ['script.sh']);
});

// ---------------------------------------------------------------------------
// planSync
// ---------------------------------------------------------------------------

test('planSync reports added, changed, removed and unchanged', async (t) => {
  const root = await tempDir(t, 'dsh-sync-plan-');
  await writeFileAt(root, 'same.txt', 'same\n');
  await writeFileAt(root, 'edit.txt', 'v1\n');
  await writeFileAt(root, 'remove.txt', 'bye\n');

  const before = await buildState(root, { deviceId: 'd' });

  await writeFileAt(root, 'edit.txt', 'v2\n');
  await writeFileAt(root, 'new.txt', 'new\n');
  await rm(join(root, 'remove.txt'));

  const after = await buildState(root, { deviceId: 'd' });
  const plan = planSync(before.files, after.files);

  assert.deepEqual(plan.added, ['new.txt']);
  assert.deepEqual(plan.changed, ['edit.txt']);
  assert.deepEqual(plan.removed, ['remove.txt']);
  assert.equal(plan.unchanged, 1);

  // pure: no mutation of the inputs
  assert.deepEqual(Object.keys(before.files).sort(), ['edit.txt', 'remove.txt', 'same.txt']);
  assert.equal(before.files['edit.txt'].hash, sha256('v1\n'));

  // also accepts whole state objects
  const asStates = planSync(before, after);
  assert.deepEqual(asStates.added, ['new.txt']);

  // empty inputs
  const empty = planSync(undefined, undefined);
  assert.deepEqual(empty, { added: [], changed: [], removed: [], unchanged: 0 });
  const allAdded = planSync(undefined, after);
  assert.deepEqual(allAdded.added, ['edit.txt', 'new.txt', 'same.txt']);
  assert.equal(allAdded.unchanged, 0);
});

test('hashBuffer matches node:crypto sha256', () => {
  assert.equal(hashBuffer('hello'), sha256('hello'));
  assert.equal(hashBuffer(Buffer.from([0, 1, 2])), sha256(Buffer.from([0, 1, 2])));
});
