'use strict';

/**
 * A mutation run executes deliberately broken code. A mutant can loop in the microtask queue and grow memory until the
 * kernel kills the whole machine's workload, not just the test. So the limit is not a reminder for the caller but part of
 * the command: the first thing a mutation command does is make sure it runs under `ulimit -v` and a V8 old-space cap, and
 * re-run itself under them when it does not. The limit is inherited by every child (jest, git), which is where the memory goes.
 *
 * The decision is taken from the limit the process actually has (`/proc/self/limits` where it exists), not from a variable the
 * caller could set: a process that is not capped is re-run capped, whatever its environment says. Where there is no
 * `/proc`, the marker `PLX_MUTATE_LIMITED` set by the re-run is the only evidence available.
 *
 * `PLX_MUTATE_MEMORY_KB` changes the virtual-memory cap (kilobytes, default 10 GB).
 */

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const DEFAULT_MEMORY_KB = 10485760;
const OLD_SPACE_MB = 2048;

function nodeOptions(current) {
  const base = current || '';
  return /--max-old-space-size=/.test(base) ? base : `${base} --max-old-space-size=${OLD_SPACE_MB}`.trim();
}

/** @returns {number|null} the address-space soft limit in bytes (Infinity when unlimited), null when it cannot be read */
function addressSpaceLimitBytes() {
  try {
    const line = fs.readFileSync('/proc/self/limits', 'utf8').split('\n').find((l) => l.startsWith('Max address space'));
    const soft = line ? line.replace('Max address space', '').trim().split(/\s+/)[0] : '';
    if (soft === 'unlimited') {
      return Infinity;
    }
    return /^[0-9]+$/.test(soft) ? Number(soft) : null;
  } catch (e) {
    return null;
  }
}

function alreadyLimited(kb) {
  const bytes = addressSpaceLimitBytes();
  if (bytes === null) {
    return process.env.PLX_MUTATE_LIMITED === '1';
  }
  return bytes <= kb * 1024;
}

/**
 * Makes sure the current command runs under the limits.
 * @returns {boolean} true — this process is limited, carry on; false — it started a limited copy of itself (the copy does
 *   the work and this process exits with its code and signals)
 */
function ensureLimited() {
  const kb = process.env.PLX_MUTATE_MEMORY_KB || String(DEFAULT_MEMORY_KB);
  if (!/^[1-9][0-9]*$/.test(kb)) {
    console.error(`mutation: PLX_MUTATE_MEMORY_KB must be a positive integer (kilobytes), got "${kb}"`);
    process.exit(2);
  }
  if (alreadyLimited(Number(kb))) {
    return true;
  }
  const child = spawn('sh', ['-c', 'ulimit -v "$1" || exit 2; shift; exec "$@"', 'sh', kb, process.execPath, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, PLX_MUTATE_LIMITED: '1', NODE_OPTIONS: nodeOptions(process.env.NODE_OPTIONS) },
  });
  // A signal sent to this wrapper goes to the process that does the work: it restores the mutated file before it exits.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => child.kill(sig));
  }
  child.on('error', (e) => {
    console.error(`mutation: the limited process did not start: ${e.message}`);
    process.exit(2);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      console.error(`mutation: the limited process was stopped by signal ${signal}`);
      process.exit(2);
    }
    process.exit(code);
  });
  return false;
}

module.exports = { ensureLimited, DEFAULT_MEMORY_KB, nodeOptions };
