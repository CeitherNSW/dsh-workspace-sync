/**
 * Tests for packages/lib/git-sync.mjs
 *
 * Real git repositories live under os.tmpdir() and are always removed in a
 * finally block / t.after. Tests that need a `git` binary are skipped when
 * /usr/bin/git is missing, and tests that must observe argv/env use a fake
 * `git` shim placed first on PATH.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_GITIGNORE,
  TOKEN_ENV_VAR,
  TOKEN_HELPER,
  ensureRepo,
  redact,
  remoteHead,
  runGit,
  syncRepo,
} from '../packages/lib/git-sync.mjs';

const GIT_PATH = '/usr/bin/git';

let hasGit = false;
try {
  hasGit = (await stat(GIT_PATH)).isFile();
} catch {
  hasGit = false;
}

const GIT_REQUIRED = hasGit
  ? false
  : `skipped: ${GIT_PATH} is not available`;

/** Create a unique temp dir and guarantee its removal. */
async function tempDir(t, prefix = 'dsh-git-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Run git, asserting success. */
async function git(cwd, args) {
  const result = await runGit({ cwd, args });
  assert.equal(result.code, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

/** Write a file, creating parents. */
async function writeFileAt(root, rel, contents) {
  const abs = join(root, ...rel.split('/'));
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, contents);
  return abs;
}

/** Create an empty bare repository to act as `origin`. */
async function makeOrigin(t) {
  const base = await tempDir(t, 'dsh-git-origin-');
  const origin = join(base, 'origin.git');
  await git(base, ['init', '--bare', '-b', 'main', origin]);
  return { base, origin };
}

/** Clone `origin` into a fresh directory. */
async function clone(t, origin, name = 'work') {
  const base = await tempDir(t, 'dsh-git-work-');
  const dir = join(base, name);
  await git(base, ['clone', origin, dir]);
  return { base, dir };
}

/** Names of every path tracked in a ref of the repository at `dir`. */
async function trackedFiles(dir, ref) {
  const result = await git(dir, ['ls-tree', '-r', '--name-only', ref]);
  return result.stdout.split('\n').filter(Boolean).sort();
}

// ---------------------------------------------------------------------------
// pure helpers + token handling (no git binary needed)
// ---------------------------------------------------------------------------

test('redact replaces every secret occurrence', () => {
  assert.equal(redact('token abc here abc', ['abc']), 'token *** here ***');
  assert.equal(redact('nothing to hide', ['abc']), 'nothing to hide');
  assert.equal(redact('abc', []), 'abc');
  assert.equal(redact(undefined, ['x']), '');
  assert.equal(redact(null, ['x']), '');
  // empty secrets are ignored rather than matching everywhere
  assert.equal(redact('abc', ['', undefined, null]), 'abc');
});

test('the credential helper reads the token from the environment', () => {
  assert.match(TOKEN_HELPER, /^\*?!/);
  assert.match(TOKEN_HELPER, /\$DSH_SYNC_TOKEN/);
  assert.match(TOKEN_HELPER, /printf/);
  assert.equal(TOKEN_ENV_VAR, 'DSH_SYNC_TOKEN');
  // the helper must not contain a literal secret of its own
  assert.equal(TOKEN_HELPER.includes('***'), false);
});

/** Create a fake `git` executable that records its argv and environment. */
async function makeFakeGit(t, { exitCode = 0, sleepSeconds = 0 } = {}) {
  const base = await tempDir(t, 'dsh-fakegit-');
  const bin = join(base, 'bin');
  await mkdir(bin, { recursive: true });
  const out = join(base, 'observed.txt');
  const script = [
    '#!/bin/sh',
    '{',
    '  echo "ARGV"',
    '  for a in "$@"; do echo "ARG:$a"; done',
    '  echo "TOKEN=${DSH_SYNC_TOKEN-<unset>}"',
    '} > "$FAKE_GIT_OUT"',
    sleepSeconds > 0 ? `sleep ${sleepSeconds}` : ':',
    `exit ${exitCode}`,
    '',
  ].join('\n');
  await writeFile(join(bin, 'git'), script, 'utf8');
  await chmod(join(bin, 'git'), 0o755);
  // Keep the real PATH after the shim so the shim's own tools (sleep) resolve.
  const pathValue = `${bin}:${process.env.PATH ?? ''}`;
  return { base, bin, out, script, path: pathValue };
}

test('runGit never puts the token in argv and passes it via env only', async (t) => {
  const fake = await makeFakeGit(t);
  const secret = 'ghp_supersecret_value_123';

  const result = await runGit({
    cwd: fake.base,
    args: ['push', 'origin', 'HEAD:main'],
    token: secret,
    env: { PATH: fake.path, FAKE_GIT_OUT: fake.out },
  });

  assert.equal(result.code, 0);
  const observed = await readFile(fake.out, 'utf8');
  const argvLines = observed.split('\n').filter((line) => line.startsWith('ARG:'));

  // argv must carry the helper, never the secret
  for (const line of argvLines) {
    assert.equal(line.includes(secret), false, `token leaked into argv: ${line}`);
  }
  assert.match(observed, /ARG:credential\.helper=/);
  assert.match(observed, /ARG:push/);
  assert.match(observed, /ARG:HEAD:main/);
  assert.equal(observed.includes('ARGV'), true);

  // the secret travels through the environment only
  assert.match(observed, new RegExp(`TOKEN=${secret}`));

  // without a token there is no helper and no token variable
  const plain = await runGit({
    cwd: fake.base,
    args: ['status'],
    env: { PATH: fake.path, FAKE_GIT_OUT: fake.out },
  });
  assert.equal(plain.code, 0);
  const observedPlain = await readFile(fake.out, 'utf8');
  assert.equal(observedPlain.includes('ARG:credential.helper='), false);
  assert.match(observedPlain, /TOKEN=<unset>/);

  // an inherited token is never leaked to a child that was not given one
  const previous = process.env[TOKEN_ENV_VAR];
  process.env[TOKEN_ENV_VAR] = 'inherited-should-not-propagate';
  try {
    await runGit({
      cwd: fake.base,
      args: ['status'],
      env: { PATH: fake.path, FAKE_GIT_OUT: fake.out },
    });
    const observedInherited = await readFile(fake.out, 'utf8');
    assert.match(observedInherited, /TOKEN=<unset>/);
  } finally {
    if (previous === undefined) delete process.env[TOKEN_ENV_VAR];
    else process.env[TOKEN_ENV_VAR] = previous;
  }
});

test('runGit returns non-zero results instead of throwing', async (t) => {
  const fake = await makeFakeGit(t, { exitCode: 3 });
  const result = await runGit({
    cwd: fake.base,
    args: ['fetch'],
    env: { PATH: fake.path, FAKE_GIT_OUT: fake.out },
  });
  assert.deepEqual(result, { code: 3, stdout: '', stderr: '' });
});

test('runGit rejects on spawn failure and on timeout', async (t) => {
  await assert.rejects(
    () => runGit({ args: ['--version'], env: { PATH: '/nonexistent-path-for-test' } }),
    (error) => error.code === 'GIT_SPAWN',
  );

  const slow = await makeFakeGit(t, { sleepSeconds: 5 });
  await assert.rejects(
    () => runGit({
      args: ['--version'],
      timeoutMs: 300,
      env: { PATH: slow.path, FAKE_GIT_OUT: slow.out },
    }),
    (error) => error.code === 'GIT_TIMEOUT',
  );
});

// ---------------------------------------------------------------------------
// repository setup
// ---------------------------------------------------------------------------

test('ensureRepo initializes the repository, remote and .gitignore', { skip: GIT_REQUIRED }, async (t) => {
  const base = await tempDir(t, 'dsh-ensure-');
  const dir = join(base, 'work');
  const calls = [];
  const deps = {
    runGit: (options) => {
      calls.push(options.args);
      return runGit(options);
    },
  };

  const first = await ensureRepo({ dir, remote: 'https://example.invalid/repo.git', branch: 'main', deps });
  assert.equal(first.created, true);

  // repository, branch and remote are all in place
  // (no commit yet, so read the symbolic ref rather than HEAD)
  assert.equal(
    (await git(dir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(),
    'main',
  );
  assert.equal(
    (await git(dir, ['remote', 'get-url', 'origin'])).stdout.trim(),
    'https://example.invalid/repo.git',
  );

  // .gitignore is written with only the two documented patterns
  assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), DEFAULT_GITIGNORE);
  assert.equal(DEFAULT_GITIGNORE, '*.lock\nsession.lock\n.dsh-sync/\n');

  // a user's .gitignore is preserved
  await writeFile(join(dir, '.gitignore'), 'custom\n');
  const second = await ensureRepo({ dir, remote: 'https://example.invalid/other.git', branch: 'main', deps });
  assert.equal(second.created, false);
  assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), 'custom\n');
  assert.equal(
    (await git(dir, ['remote', 'get-url', 'origin'])).stdout.trim(),
    'https://example.invalid/other.git',
  );

  // never touch global config
  for (const args of calls) {
    assert.equal(args.includes('--global'), false, `global config used: ${args.join(' ')}`);
    assert.equal(args[0] === 'config' && args.includes('--global'), false);
  }
});

// ---------------------------------------------------------------------------
// syncRepo against real repositories
// ---------------------------------------------------------------------------

test('syncRepo commits and pushes, then reports committed:false when clean', { skip: GIT_REQUIRED }, async (t) => {
  const { origin } = await makeOrigin(t);
  const { dir } = await clone(t, origin);

  await writeFileAt(dir, 'data/a.txt', 'alpha\n');

  const first = await syncRepo({ dir, remote: origin, branch: 'main', deviceId: 'device-a' });
  assert.equal(first.committed, true);
  assert.ok(first.commit, 'a commit hash is reported');
  assert.equal(first.pushed, true);
  assert.equal(first.conflict, false);
  assert.equal(first.pulled, false);
  assert.equal(first.behind, 0);
  assert.equal(first.ahead, 0, 'after pushing, local and remote agree');
  assert.deepEqual(await trackedFiles(dir, 'origin/main'), ['data/a.txt']);

  // a second run with nothing to do must not create a commit
  const second = await syncRepo({ dir, remote: origin, branch: 'main', deviceId: 'device-a' });
  assert.equal(second.committed, false);
  assert.equal(second.commit, null);
  assert.equal(second.pushed, true, 'push still succeeds because the branch is up to date');
  assert.equal(second.conflict, false);

  // the commit is stable across the no-op run
  const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  assert.equal(head, first.commit);
});

test('syncRepo transfers data between two devices through a bare origin', { skip: GIT_REQUIRED }, async (t) => {
  const { origin } = await makeOrigin(t);
  const deviceA = await clone(t, origin, 'device-a');
  const deviceB = await clone(t, origin, 'device-b');

  // device A publishes the first snapshot
  await writeFileAt(deviceA.dir, 'data/from-a.txt', 'A\n');
  const a1 = await syncRepo({ dir: deviceA.dir, remote: origin, branch: 'main', deviceId: 'device-a' });
  assert.equal(a1.committed, true);
  assert.equal(a1.pushed, true);

  // device B starts behind, rebases, and publishes its own addition
  await writeFileAt(deviceB.dir, 'data/from-b.txt', 'B\n');
  const b1 = await syncRepo({ dir: deviceB.dir, remote: origin, branch: 'main', deviceId: 'device-b' });
  assert.equal(b1.committed, true);
  assert.equal(b1.pushed, true);
  assert.equal(b1.conflict, false);
  assert.equal(b1.behind >= 0, true);

  // both devices' data is now in origin
  assert.deepEqual(await trackedFiles(origin, 'main'), ['data/from-a.txt', 'data/from-b.txt']);

  // device A pulls B's commit on its next run
  const a2 = await syncRepo({ dir: deviceA.dir, remote: origin, branch: 'main', deviceId: 'device-a' });
  assert.equal(a2.committed, false);
  assert.equal(a2.pushed, true);
  assert.equal(await readFile(join(deviceA.dir, 'data/from-b.txt'), 'utf8'), 'B\n');
  assert.equal(
    (await git(deviceA.dir, ['rev-parse', 'HEAD'])).stdout.trim(),
    (await git(deviceB.dir, ['rev-parse', 'HEAD'])).stdout.trim(),
  );
});

test('syncRepo resolves a rebase conflict by resetting to the remote', { skip: GIT_REQUIRED }, async (t) => {
  const { origin } = await makeOrigin(t);
  const deviceA = await clone(t, origin, 'device-a');
  const deviceB = await clone(t, origin, 'device-b');

  await writeFileAt(deviceA.dir, 'data/shared.txt', 'from A\n');
  const a1 = await syncRepo({ dir: deviceA.dir, remote: origin, branch: 'main', deviceId: 'device-a' });
  assert.equal(a1.pushed, true);

  // Device B edits the same file without having seen A's commit.
  await writeFileAt(deviceB.dir, 'data/shared.txt', 'from B\n');
  const b1 = await syncRepo({ dir: deviceB.dir, remote: origin, branch: 'main', deviceId: 'device-b' });

  assert.equal(b1.conflict, true, 'the rebase conflict is reported');
  assert.equal(b1.pushed, true, 'the tree converges on the remote afterwards');
  assert.equal(b1.commit, (await git(origin, ['rev-parse', 'main'])).stdout.trim());
  assert.equal(b1.ahead, 0);
  assert.equal(b1.behind, 0);

  // no rebase is left in progress and the worktree is clean
  assert.equal((await git(deviceB.dir, ['status', '--porcelain'])).stdout.trim(), '');
  const rebaseHead = await runGit({ cwd: deviceB.dir, args: ['rev-parse', '--verify', 'REBASE_HEAD'] });
  assert.notEqual(rebaseHead.code, 0, 'no rebase in progress');

  // the remote content won and device B is identical to origin
  assert.equal(await readFile(join(deviceB.dir, 'data/shared.txt'), 'utf8'), 'from A\n');
  assert.equal(
    (await git(deviceB.dir, ['rev-parse', 'HEAD'])).stdout.trim(),
    (await git(origin, ['rev-parse', 'main'])).stdout.trim(),
  );
});

test('syncRepo leaves the branch local when push is false', { skip: GIT_REQUIRED }, async (t) => {
  const { origin } = await makeOrigin(t);
  const { dir } = await clone(t, origin);

  await writeFileAt(dir, 'data/local.txt', 'local\n');
  const result = await syncRepo({ dir, remote: origin, branch: 'main', deviceId: 'd', push: false });

  assert.equal(result.committed, true);
  assert.equal(result.pushed, false);
  assert.equal(result.pulled, false);
  // the remote never received the commit
  const remote = await runGit({ cwd: origin, args: ['rev-parse', '--verify', 'main'] });
  assert.notEqual(remote.code, 0);
});

test('syncRepo reports push failure without throwing', { skip: GIT_REQUIRED }, async (t) => {
  const base = await tempDir(t, 'dsh-pushfail-');
  const dir = join(base, 'work');
  await git(base, ['init', '-b', 'main', dir]);
  await writeFileAt(dir, 'data/a.txt', 'alpha\n');

  // Unreachable remote: fetch/push must fail, be logged, and never throw.
  const result = await syncRepo({
    dir,
    remote: join(base, 'no-such-origin.git'),
    branch: 'main',
    deviceId: 'device-a',
  });

  assert.equal(result.committed, true, 'the local commit still happens');
  assert.equal(result.pushed, false);
  assert.ok(result.log.length > 0, 'the failure is logged');
  assert.ok(result.log.some((line) => line.includes('failed') || line.includes('does not exist')));
});

test('syncRepo redacts the token from every log line', { skip: GIT_REQUIRED }, async (t) => {
  const base = await tempDir(t, 'dsh-redact-');
  const dir = join(base, 'work');
  await git(base, ['init', '-b', 'main', dir]);
  await writeFileAt(dir, 'data/a.txt', 'alpha\n');

  const secret = 'tok_live_abcdef123456';
  const result = await syncRepo({
    dir,
    remote: join(base, 'no-such-origin.git'),
    branch: 'main',
    token: secret,
    deviceId: 'device-a',
  });

  const joined = result.log.join('\n');
  assert.equal(joined.includes(secret), false, 'log must not contain the token');
  assert.ok(result.log.length > 0);
});

// ---------------------------------------------------------------------------
// remoteHead
// ---------------------------------------------------------------------------

test('remoteHead reports whether the remote is reachable', { skip: GIT_REQUIRED }, async (t) => {
  const { origin } = await makeOrigin(t);
  const { dir } = await clone(t, origin);

  // `ls-remote` succeeds for a reachable remote even when the branch does not
  // exist yet: `ok` is a connectivity signal, not a branch-existence check.
  const empty = await remoteHead({ dir, remote: 'origin', branch: 'main' });
  assert.equal(empty.ok, true);
  assert.equal(empty.error, undefined);

  await writeFileAt(dir, 'data/a.txt', 'alpha\n');
  await syncRepo({ dir, remote: origin, branch: 'main', deviceId: 'd' });

  const reachable = await remoteHead({ dir, remote: 'origin', branch: 'main' });
  assert.equal(reachable.ok, true);
  assert.equal(reachable.error, undefined);

  // An unreachable remote is reported as a failure with a message.
  const missing = await remoteHead({ dir, remote: join(dir, 'no-such-origin.git'), branch: 'main' });
  assert.equal(missing.ok, false);
  assert.ok(typeof missing.error === 'string' && missing.error.length > 0);
});

test('remoteHead redacts the token from its error', { skip: GIT_REQUIRED }, async (t) => {
  const base = await tempDir(t, 'dsh-rh-');
  const secret = 'tok_secret_999';
  const result = await remoteHead({
    dir: base,
    remote: join(base, 'no-such.git'),
    branch: 'main',
    token: secret,
  });
  assert.equal(result.ok, false);
  assert.equal(String(result.error).includes(secret), false);
});
