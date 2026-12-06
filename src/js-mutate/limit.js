'use strict';

/**
 * A mutation run executes deliberately broken code. A mutant can loop in the microtask queue and grow memory until the
 * kernel kills the whole machine's workload, not just the test. So the limit is not a reminder for the caller but part of
 * the command: the first thing a mutation command does is re-run itself under `ulimit -v` and a V8 old-space cap; there is no
 * way to start the mutator without them. The limit is inherited by every child (jest, git), which is where the memory goes.
 *
 * `PLX_MUTATE_MEMORY_KB` changes the virtual-memory cap (kilobytes, default 10 GB); `PLX_MUTATE_LIMITED=1` marks the
 * re-run process and is set only here.
 */

const { spawnSync } = require('node:child_process');

const DEFAULT_MEMORY_KB = 10485760;
const OLD_SPACE_MB = 2048;

function nodeOptions(current) {
  const base = current || '';
  return /--max-old-space-size=/.test(base) ? base : `${base} --max-old-space-size=${OLD_SPACE_MB}`.trim();
}

/** Re-runs the current command under the limits and exits with its code; returns only inside the limited process. */
function ensureLimited() {
  if (process.env.PLX_MUTATE_LIMITED === '1') {
    return;
  }
  const kb = process.env.PLX_MUTATE_MEMORY_KB || String(DEFAULT_MEMORY_KB);
  if (!/^[1-9][0-9]*$/.test(kb)) {
    console.error(`mutation: PLX_MUTATE_MEMORY_KB must be a positive integer (kilobytes), got "${kb}"`);
    process.exit(2);
  }
  const r = spawnSync('sh', ['-c', 'ulimit -v "$1" || exit 2; shift; exec "$@"', 'sh', kb, process.execPath, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, PLX_MUTATE_LIMITED: '1', NODE_OPTIONS: nodeOptions(process.env.NODE_OPTIONS) },
  });
  if (r.error || r.status === null) {
    console.error(`mutation: the limited process did not finish: ${r.error ? r.error.message : `signal ${r.signal}`}`);
    process.exit(2);
  }
  process.exit(r.status);
}

module.exports = { ensureLimited, DEFAULT_MEMORY_KB, nodeOptions };
