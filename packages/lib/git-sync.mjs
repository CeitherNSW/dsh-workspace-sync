/**
 * git-sync.mjs — git adapter for dsh-workspace-sync.
 *
 * Pure ESM, Node >= 20 stdlib only (no npm dependencies). Everything here
 * shells out to `git`; nothing here reads or writes DSH state.
 *
 * SECURITY: an access token is never placed in argv and never written to
 * disk. It travels only through the child process environment as
 * `DSH_SYNC_TOKEN`, and is consumed by an inline credential helper. Every
 * string this module logs is passed through {@link redact} first.
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Default per-command timeout. */
export const DEFAULT_TIMEOUT_MS = 120_000;

/** Environment variable carrying the token to the child process only. */
export const TOKEN_ENV_VAR = 'DSH_SYNC_TOKEN';

/**
 * Inline git credential helper. It reads the token from the child's
 * environment, so the secret never appears in argv or in `.git/config`.
 * Note: `\\n` below is a literal backslash + `n`, i.e. the escape sequence
 * `printf` must interpret.
 */
export const TOKEN_HELPER = '!f() { if [ "$1" = get ]; then printf \'username=x-access-token\\npassword=%s\\n\' "$DSH_SYNC_TOKEN"; fi; }; f';

/**
 * Contents written to `.gitignore` when the file is missing.
 *
 * The mirror manifest is device-local bookkeeping: it records which relative
 * paths THIS machine saw and mirrored. When it is committed, every device reads
 * another device's view of the tree and deletes files it does not own. Keep it
 * untracked so each machine keeps its own.
 */
export const DEFAULT_GITIGNORE = '*.lock\nsession.lock\n.dsh-sync/\n';

/**
 * The directory under the working tree that holds the mirrored harness home.
 * It is force-staged so an inherited `.gitignore` rule cannot suppress it.
 */
export const DATA_DIR = 'data';

/** The device-local manifest directory, kept untracked. */
export const MANIFEST_DIR = '.dsh-sync';
/** The `.gitignore` entry that keeps the manifest device-local. */
export const MANIFEST_IGNORE = '.dsh-sync/';

/**
 * Replace every secret occurrence with `***`.
 * @param {unknown} text
 * @param {Array<string|undefined|null>} [secrets]
 * @returns {string}
 */
export function redact(text, secrets = []) {
  let out = text === undefined || text === null ? '' : String(text);
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const secret of list) {
    if (typeof secret !== 'string' || secret === '') continue;
    out = out.split(secret).join('***');
  }
  return out;
}

/**
 * Build an Error carrying a machine-readable code.
 * @param {string} message
 * @param {string} code
 */
function gitError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** @param {string} p */
async function defaultExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `git` and capture its output.
 *
 * Resolves with `{ code, stdout, stderr }` for every completed process,
 * including non-zero exits. Rejects only when the process cannot be spawned
 * or the timeout elapses.
 *
 * @param {{
 *   cwd?: string,
 *   args?: string[],
 *   env?: Record<string,string|undefined>,
 *   token?: string,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
export async function runGit(options = {}) {
  const {
    cwd,
    args = [],
    env = {},
    token,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  const argv = token ? ['-c', `credential.helper=${TOKEN_HELPER}`, ...args] : [...args];

  const childEnv = { ...process.env, ...env };
  // Prevent any interactive prompt from hanging a background sync.
  childEnv.GIT_TERMINAL_PROMPT = childEnv.GIT_TERMINAL_PROMPT ?? '0';
  childEnv.GIT_EDITOR = childEnv.GIT_EDITOR ?? 'true';
  childEnv.GIT_MERGE_AUTOEDIT = childEnv.GIT_MERGE_AUTOEDIT ?? 'no';
  if (typeof token === 'string' && token !== '') {
    childEnv[TOKEN_ENV_VAR] = token;
  } else {
    // Never inherit an unrelated token from the parent environment.
    delete childEnv[TOKEN_ENV_VAR];
  }

  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', argv, {
        cwd: cwd || undefined,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      });
    } catch (error) {
      reject(gitError(`failed to spawn git: ${error?.message ?? error}`, 'GIT_SPAWN'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (error) => {
      if (timedOut) {
        finish(reject, gitError(`git timed out after ${timeoutMs}ms`, 'GIT_TIMEOUT'));
        return;
      }
      finish(reject, gitError(`failed to spawn git: ${error?.message ?? error}`, 'GIT_SPAWN'));
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish(reject, gitError(`git timed out after ${timeoutMs}ms`, 'GIT_TIMEOUT'));
        return;
      }
      finish(resolve, { code: code ?? 0, stdout, stderr });
    });
  });
}

/**
 * Turn a non-zero result into a short, redacted log line.
 * @param {string} label
 * @param {{code:number, stdout:string, stderr:string}} result
 */
function describeFailure(label, result) {
  const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(0, 3).join(' ');
  return detail ? `${label} failed (exit ${result.code}): ${detail}` : `${label} failed (exit ${result.code})`;
}

/**
 * Ensure `dir` is a git repository with the requested remote and branch.
 *
 * @param {{
 *   dir: string,
 *   remote?: string,
 *   branch?: string,
 *   token?: string,
 *   deps?: { runGit?: Function, exists?: Function },
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<{created: boolean, log: string[]}>}
 */
/**
 * Keep the device-local manifest out of this clone's index without touching the
 * repository's tracked `.gitignore`. `.git/info/exclude` is never committed.
 */
async function excludeLocally(dir, run, token, signal, say) {
  const file = join(dir, '.git', 'info', 'exclude');
  try {
    let current = '';
    try {
      current = await readFile(file, 'utf8');
    } catch {
      await mkdir(join(dir, '.git', 'info'), { recursive: true });
    }
    const lines = current.split('\n').map((line) => line.trim());
    if (lines.includes(MANIFEST_IGNORE)) return;
    const next = `${current.replace(/\n*$/, '')}${current.trim() === '' ? '' : '\n'}${MANIFEST_IGNORE}\n`;
    await writeFile(file, next, 'utf8');
    say(`excluded ${MANIFEST_IGNORE} locally via .git/info/exclude`);
  } catch (error) {
    say(`could not write .git/info/exclude: ${error?.message ?? error}`);
  }
}

export async function ensureRepo(options) {
  const {
    dir,
    remote,
    branch = 'main',
    token,
    deps = {},
    signal,
  } = options;

  const run = deps.runGit ?? runGit;
  const exists = deps.exists ?? defaultExists;
  const log = [];
  const secrets = [token];
  const say = (text) => log.push(redact(text, secrets));

  await mkdir(dir, { recursive: true });

  const created = !(await exists(join(dir, '.git')));
  if (created) {
    const result = await run({ cwd: dir, args: ['init', '-b', branch], token, signal });
    if (result.code !== 0) {
      throw gitError(`git init failed: ${redact((result.stderr || '').trim(), secrets)}`, 'GIT_INIT');
    }
    say(`initialized repository on branch ${branch}`);
  }

  // Remote: set origin to the requested URL without touching global config.
  if (remote) {
    const current = await run({ cwd: dir, args: ['remote', 'get-url', 'origin'], token, signal });
    const args = current.code === 0
      ? ['remote', 'set-url', 'origin', remote]
      : ['remote', 'add', 'origin', remote];
    const result = await run({ cwd: dir, args, token, signal });
    if (result.code !== 0) {
      throw gitError(
        `failed to configure remote origin: ${redact((result.stderr || '').trim(), secrets)}`,
        'GIT_REMOTE',
      );
    }
    say(`origin -> ${redact(remote, secrets)}`);
  }

  // `.gitignore` is written only when absent so a user's file is preserved.
  const gitignore = join(dir, '.gitignore');
  if (!(await exists(gitignore))) {
    await writeFile(gitignore, DEFAULT_GITIGNORE, 'utf8');
    say('wrote .gitignore');
  } else {
    // The user's own file is never rewritten. The device-local manifest is
    // excluded through `.git/info/exclude`, which is private to this clone and
    // is never committed, so appending there cannot leak or surprise anyone.
    await excludeLocally(dir, run, token, signal, say);
  }
  // Stop tracking the manifest if an earlier run committed it; leaving it in
  // the index would keep exporting this device's bookkeeping to every peer.
  const untrack = await run({ cwd: dir, args: ['rm', '-r', '--cached', '--ignore-unmatch', MANIFEST_DIR], token, signal });
  if (untrack.code !== 0 && !/did not match any files|pathspec/i.test(untrack.stderr || '')) {
    say(describeFailure('git rm --cached', untrack));
  }
  return { created, log };
}

/**
 * Commit, pull/rebase and push the working tree in `dir`.
 *
 * @param {{
 *   dir: string,
 *   remote?: string,
 *   branch?: string,
 *   token?: string,
 *   message?: string,
 *   authorName?: string,
 *   authorEmail?: string,
 *   deviceId?: string,
 *   push?: boolean,
 *   deps?: { runGit?: Function, exists?: Function },
 *   signal?: AbortSignal,
 *   regenerate?: () => void | Promise<void>,
 * }} options
 * @returns {Promise<{
 *   committed: boolean, commit: string|null, pushed: boolean, pulled: boolean,
 *   conflict: boolean, behind: number, ahead: number, log: string[],
 * }>}
 */
export async function syncRepo(options) {
  const {
    dir,
    remote,
    branch = 'main',
    token,
    message,
    authorName,
    authorEmail,
    deviceId,
    push = true,
    deps = {},
    signal,
    regenerate,
  } = options;

  const run = deps.runGit ?? runGit;
  const exists = deps.exists ?? defaultExists;
  const log = [];
  const secrets = [token];
  const say = (text) => log.push(redact(text, secrets));

  const identity = [
    '-c', `user.name=${authorName || 'dsh-workspace-sync'}`,
    '-c', `user.email=${authorEmail || 'dsh-workspace-sync@localhost'}`,
    '-c', 'commit.gpgsign=false',
  ];

  /**
   * @type {{committed:boolean,commit:string|null,pushed:boolean,pulled:boolean,conflict:boolean,behind:number,ahead:number,log:string[]}}
   */
  const result = {
    committed: false,
    commit: null,
    pushed: false,
    pulled: false,
    conflict: false,
    behind: 0,
    ahead: 0,
    log,
  };

  const invocation = (args) => run({ cwd: dir, args, token, signal });

  const headCommit = async () => {
    const r = await invocation(['rev-parse', 'HEAD']);
    return r.code === 0 ? r.stdout.trim() : null;
  };

  /**
   * Stage everything and commit when the index actually changed.
   * @returns {Promise<boolean>} whether a commit was created
   */
  const commitIfChanged = async () => {
    const added = await invocation(['add', '-A']);
    if (added.code !== 0) {
      say(describeFailure('git add', added));
      return false;
    }
    // The mirror directory is this plugin's own data. A repository may already
    // track its own `.gitignore` (for example the one shipped with this source
    // tree, which ignores `data/`), and an inherited rule must not silently
    // prevent the mirror from ever being published. Force-add the directory we
    // own so its content is staged regardless of any ignore rule above it.
    const forced = await invocation(['add', '-A', '-f', DATA_DIR]);
    if (forced.code !== 0) {
      say(describeFailure(`git add -f ${DATA_DIR}`, forced));
    }
    const staged = await invocation(['diff', '--cached', '--quiet']);
    if (staged.code === 0) return false; // nothing staged
    if (staged.code !== 1) {
      say(describeFailure('git diff --cached', staged));
      return false;
    }
    const text = message || `sync ${deviceId || 'device'} ${new Date().toISOString()}`;
    const commit = await invocation([...identity, 'commit', '-m', text]);
    if (commit.code !== 0) {
      say(describeFailure('git commit', commit));
      return false;
    }
    return true;
  };

  const counts = async () => {
    const r = await invocation(['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`]);
    if (r.code !== 0) return null;
    const parts = r.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
    if (parts.length < 2 || parts.some(Number.isNaN)) return null;
    return { behind: parts[0], ahead: parts[1] };
  };

  // --- 1. verify the remote is configured -------------------------------
  if (remote) {
    const current = await invocation(['remote', 'get-url', 'origin']);
    if (current.code !== 0) {
      const added = await invocation(['remote', 'add', 'origin', remote]);
      if (added.code !== 0) {
        say(describeFailure('git remote add', added));
        return result;
      }
      say(`origin -> ${redact(remote, secrets)}`);
    }
  }

  // --- 2/3. stage and commit -------------------------------------------
  const created = await commitIfChanged();
  if (created) {
    result.committed = true;
    result.commit = await headCommit();
    say(`committed ${result.commit ?? ''}`.trim());
  } else {
    say('no local changes to commit');
  }

  if (!push) return result;

  // --- 4. fetch, rebase when behind, push ------------------------------
  const fetched = await invocation(['fetch', 'origin', branch]);
  if (fetched.code !== 0) {
    const remoteBranchMissing = /couldn't find remote ref|no such remote/i.test(fetched.stderr || '');
    if (!remoteBranchMissing) {
      say(describeFailure('git fetch', fetched));
      return result;
    }
    say(`remote branch ${branch} does not exist yet`);
  }

  let ahead = (await counts())?.ahead ?? 0;
  let behind = (await counts())?.behind ?? 0;
  result.ahead = ahead;
  result.behind = behind;

  if (behind > 0) {
    say(`local branch is behind by ${behind}; rebasing`);
    const rebase = await invocation(['rebase', '--autostash', `origin/${branch}`]);
    if (rebase.code !== 0) {
      // Conflict: the tree is derived data, so the remote wins and local
      // content is regenerated rather than hand-merged.
      result.conflict = true;
      say(describeFailure('git rebase', rebase));
      const aborted = await invocation(['rebase', '--abort']);
      if (aborted.code !== 0) say(describeFailure('git rebase --abort', aborted));
      await invocation(['fetch', 'origin', branch]);
      const reset = await invocation(['reset', '--hard', `origin/${branch}`]);
      if (reset.code !== 0) {
        say(describeFailure('git reset --hard', reset));
        return result;
      }
      say(`reset --hard origin/${branch}`);
      // `reset --hard` discards the mirrored files together with the commit, so
      // the working tree must be REBUILT from the source before anything is
      // recommitted. Without this the tree is empty of mirror content and the
      // run would report success while uploading nothing.
      if (typeof regenerate === 'function') {
        try {
          await regenerate();
          say('regenerated the working tree after reset');
        } catch (error) {
          say(`regeneration failed: ${error?.message ?? error}`);
          result.commit = await headCommit();
          return result;
        }
      }
      // Re-run add/commit so regenerated content is captured.
      const recommitted = await commitIfChanged();
      if (recommitted) {
        result.committed = true;
        say('recommitted after reset');
      }
      // The pre-reset commit no longer exists on the branch, so always
      // re-read HEAD rather than reporting a stale hash.
      result.commit = await headCommit();
      if (result.commit) say(`now at ${result.commit}`);
      behind = 0;
      result.behind = 0;
    }
  }

  const pushed = await invocation(['push', 'origin', `HEAD:${branch}`]);
  if (pushed.code === 0) {
    result.pushed = true;
    say(`pushed HEAD:${branch}`);
    const finalCounts = await counts();
    if (finalCounts) {
      result.ahead = finalCounts.ahead;
      result.behind = finalCounts.behind;
    }
    return result;
  }

  // Push rejected (e.g. a concurrent push): integrate once, then retry once.
  say(describeFailure('git push', pushed));
  const pulled = await invocation(['pull', '--rebase', '--autostash']);
  if (pulled.code === 0) {
    result.pulled = true;
    const retry = await invocation(['push', 'origin', `HEAD:${branch}`]);
    if (retry.code === 0) {
      result.pushed = true;
      say(`pushed HEAD:${branch} after rebase`);
      const finalCounts = await counts();
      if (finalCounts) {
        result.ahead = finalCounts.ahead;
        result.behind = finalCounts.behind;
      }
      return result;
    }
    say(describeFailure('git push (retry)', retry));
  } else {
    say(describeFailure('git pull --rebase', pulled));
  }

  result.pushed = false;
  const finalCounts = await counts();
  if (finalCounts) {
    result.ahead = finalCounts.ahead;
    result.behind = finalCounts.behind;
  }
  return result;
}

/**
 * Connectivity probe for a remote branch.
 *
 * @param {{
 *   dir: string,
 *   remote?: string,
 *   branch?: string,
 *   token?: string,
 *   deps?: { runGit?: Function },
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function remoteHead(options) {
  const {
    dir,
    remote,
    branch = 'main',
    token,
    deps = {},
    signal,
  } = options;

  const run = deps.runGit ?? runGit;
  const target = remote || 'origin';
  const args = ['ls-remote', '--heads', target, branch];
  const result = await run({ cwd: dir, args, token, signal });
  if (result.code === 0) return { ok: true };
  return {
    ok: false,
    error: redact((result.stderr || result.stdout || `git exited with ${result.code}`).trim(), [token]),
  };
}

/** Exposed for tests. */
export const __internal = {
  defaultExists,
  describeFailure,
};
