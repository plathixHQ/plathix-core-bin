'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detect } = require('./lib/plugin-context');
const { run: exec } = require('./lib/run');

/** node_modules slice directory: explicit `CI_NODE_MODULES_SLICE_DIR`, otherwise in CI — next to the runner's work directories. */
function sliceBaseDir(cwd, err) {
  if (process.env.CI_NODE_MODULES_SLICE_DIR) {
    return process.env.CI_NODE_MODULES_SLICE_DIR;
  }
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace) {
    err.write('ci-node-modules-sync: CI_NODE_MODULES_SLICE_DIR is not set and this is not a CI job (no GITHUB_WORKSPACE)\n');
    return null;
  }
  let leaf;
  try {
    leaf = detect(cwd).ciCacheLeaf;
  } catch {
    err.write(`ci-node-modules-sync: could not detect plugin context in ${cwd}\n`);
    return null;
  }
  if (leaf === null) {
    err.write(`ci-node-modules-sync: ${path.join(cwd, 'bin/product-profile.json')} has no ci_cache_leaf\n`);
    return null;
  }
  return path.join(path.dirname(path.dirname(workspace)), '.ci-cache', `node-modules-slice-${leaf}`);
}

/**
 * `ci-node-modules-sync`: in a CI job, pulls node_modules from a shared slice by the lockfile hash (hard links,
 * `cp -al`), otherwise falls back to `pnpm install --frozen-lockfile`. Lockfile — `CI_NODE_MODULES_LOCKFILE`
 * (`pnpm-lock.yaml`). Exit: 0 — done; pnpm's code — fallback failed; 2 — no lockfile, slice directory is unreadable,
 * or is not defined.
 */
function run(_argv, out, err) {
  const cwd = process.cwd();
  const base = sliceBaseDir(cwd, err);
  if (base === null) {
    return 2;
  }
  const lockfile = process.env.CI_NODE_MODULES_LOCKFILE || 'pnpm-lock.yaml';
  if (!fs.existsSync(lockfile)) {
    err.write(`ci-node-modules-sync: ${lockfile} not found in ${cwd}\n`);
    return 2;
  }
  if (fs.existsSync(base)) {
    try {
      fs.accessSync(base, fs.constants.R_OK);
    } catch {
      err.write(`ci-node-modules-sync: slice base dir '${base}' exists but is not readable on this runner.\n`);
      err.write('ci-node-modules-sync: this points at a host mount/permission misconfiguration (see docs/ci-runner-runbook.md), not an ordinary missing-slice state.\n');
      return 2;
    }
  }
  const sha = crypto.createHash('sha256').update(fs.readFileSync(lockfile)).digest('hex');
  const slice = path.join(base, sha);
  if (fs.existsSync(slice) && fs.statSync(slice).isDirectory()) {
    out.write(`ci-node-modules-sync: matching slice found (${sha}), hardlinking\n`);
    fs.rmSync('node_modules', { recursive: true, force: true });
    const cp = exec('cp', ['-al', slice, 'node_modules']);
    if (cp.code !== 0) {
      err.write(`${cp.output}`);
      return cp.code;
    }
    out.write('ci-node-modules-sync: done (slice)\n');
    return 0;
  }
  out.write(`ci-node-modules-sync: no matching slice for ${sha}, falling back to pnpm install\n`);
  const install = spawnSync('pnpm', ['install', '--frozen-lockfile', '--network-concurrency=4'], { stdio: 'inherit' });
  if (install.error || install.status !== 0) {
    return install.status === null || install.error ? 127 : install.status;
  }
  out.write('ci-node-modules-sync: done (fallback install)\n');
  return 0;
}

module.exports = { run };
