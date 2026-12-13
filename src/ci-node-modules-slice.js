'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EXTRA_FILES = ['package.json', 'pnpm-workspace.yaml'];

/** The build in flight, so that SIGTERM can stop pnpm and remove the transient directory. */
const current = { child: null, work: null };

function cleanup() {
  if (current.child !== null) {
    current.child.kill('SIGTERM');
  }
  if (current.work !== null) {
    fs.rmSync(current.work, { recursive: true, force: true });
  }
}

function installPnpm(work) {
  return new Promise((resolve) => {
    const child = spawn('pnpm', ['install', '--frozen-lockfile', '--network-concurrency=4'], { cwd: work, stdio: 'inherit' });
    current.child = child;
    child.on('error', () => resolve(127));
    child.on('close', (code) => {
      current.child = null;
      resolve(code === null ? 1 : code);
    });
  });
}

/**
 * Builds the shared node_modules slice of one checkout. The reader (`ci-node-modules-sync`) sees only the final name `<sha256 of the lockfile>/`:
 * the build goes into `.building-<sha>-<pid>` and is renamed by one rename(2) inside one filesystem, so the reader sees either the previous
 * slice whole or the new one whole. The slice directory is explicit (`CI_NODE_MODULES_SLICE_DIR` or the argument): host paths are never guessed.
 * Codes: 0 — built and swapped in (or already current); 1 — `pnpm install` failed; 2 — usage or environment (no slice directory, no lockfile).
 */
async function build(checkout, sliceDir, env, out, err) {
  const dir = sliceDir || env.CI_NODE_MODULES_SLICE_DIR;
  if (!dir) {
    err.write(`ci-node-modules-slice: no slice directory for ${checkout}: set CI_NODE_MODULES_SLICE_DIR or pass <checkout>:<slice-dir> to cron\n`);
    return 2;
  }
  const lockfile = path.join(checkout, env.CI_NODE_MODULES_LOCKFILE || 'pnpm-lock.yaml');
  if (!fs.existsSync(lockfile) || !fs.statSync(lockfile).isFile()) {
    err.write(`ci-node-modules-slice: ${lockfile} not found\n`);
    return 2;
  }
  const digest = crypto.createHash('sha256').update(fs.readFileSync(lockfile)).digest('hex');
  const final = path.join(dir, digest);
  if (fs.existsSync(final) && fs.statSync(final).isDirectory()) {
    out.write(`ci-node-modules-slice: slice for ${digest} already exists, nothing to do\n`);
    return 0;
  }
  fs.mkdirSync(dir, { recursive: true });
  // The reader never sees the transient directory (it looks for exactly the final name): a failed or interrupted build is invisible.
  const work = path.join(dir, `.building-${digest}-${process.pid}`);
  current.work = work;
  try {
    fs.mkdirSync(work);
    fs.copyFileSync(lockfile, path.join(work, 'pnpm-lock.yaml'));
    for (const name of EXTRA_FILES) {
      const file = path.join(checkout, name);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        fs.copyFileSync(file, path.join(work, name));
      }
    }
    if ((await installPnpm(work)) !== 0) {
      return 1;
    }
    // Atomic swap: rename inside one filesystem is one system call, there is no window with a partial directory.
    fs.renameSync(path.join(work, 'node_modules'), final);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    current.work = null;
  }
  out.write(`ci-node-modules-slice: built and swapped in slice for ${digest}\n`);
  return 0;
}

/** One build per `<checkout>:<slice-dir>` pair; a broken pair does not block its neighbours. */
async function cron(pairs, env, out, err) {
  if (pairs.length === 0) {
    err.write('usage: ci-node-modules-slice cron <repo-checkout>:<slice-dir> [...]\n');
    return 2;
  }
  const failed = [];
  for (const pair of pairs) {
    const colon = pair.indexOf(':');
    const checkout = colon === -1 ? pair : pair.slice(0, colon);
    const sliceDir = colon === -1 ? '' : pair.slice(colon + 1);
    if (colon === -1 || sliceDir === '') {
      err.write(`ci-node-modules-slice: malformed pair '${pair}', expected <repo-checkout>:<slice-dir>\n`);
      failed.push(pair);
      continue;
    }
    out.write(`ci-node-modules-slice: building ${checkout} -> ${sliceDir}\n`);
    if ((await build(checkout, sliceDir, env, out, err)) !== 0) {
      err.write(`ci-node-modules-slice: FAILED for ${pair}\n`);
      failed.push(pair);
    }
  }
  if (failed.length > 0) {
    err.write(`ci-node-modules-slice: ${failed.length} pair(s) failed: ${failed.join(' ')}\n`);
    return 1;
  }
  out.write('ci-node-modules-slice: all pairs OK\n');
  return 0;
}

/**
 * `ci-node-modules-slice`: host-side builder of the node_modules slice shared by the runners; run by hand or by a host timer when the lockfile
 * changes, never from a live CI job. `build <checkout>` or `cron <checkout>:<slice-dir> [...]`. SIGTERM is an ordinary exit: pnpm is stopped and
 * the transient directory is removed (exit 143).
 */
async function run(argv, out, err, env = process.env) {
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });
  if (argv[0] === 'build' && argv.length === 2) {
    return build(argv[1], '', env, out, err);
  }
  if (argv[0] === 'cron') {
    return cron(argv.slice(1), env, out, err);
  }
  err.write('usage: ci-node-modules-slice build <path-to-repo-checkout> | cron <repo-checkout>:<slice-dir> [...]\n');
  return 2;
}

module.exports = { run };
