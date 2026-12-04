'use strict';

const { spawn } = require('node:child_process');
const { which } = require('./lib/run');

/** Indicators of an infrastructure failure while building wp-env images: retry these, but not other failures. */
const INFRA = /lease does not exist|apk (add|update)[^|]*exit code [0-9]+|returned a non-zero code: [0-9]+.*apk|TLS handshake timeout|i\/o timeout|connection reset by peer|failed to (do request|fetch).*(timeout|EOF)/i;

/** Runs `pnpm exec wp-env … start` with real-time output; returns { code, output }. */
function startOnce(args, out, err) {
  return new Promise((resolve) => {
    const child = spawn('pnpm', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const take = (stream, sink) => stream.on('data', (chunk) => {
      output += chunk;
      sink.write(chunk);
    });
    take(child.stdout, out);
    take(child.stderr, out);
    child.on('error', (e) => resolve({ code: 127, output: String(e.message) }));
    child.on('close', (code) => resolve({ code: code === null ? 1 : code, output }));
  });
}

const sleep = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));

/**
 * `ci-wp-env-start [--config <file>]`: the sole owner of starting wp-env in CI. On an infrastructure failure while
 * building images (indicated by `INFRA`), retries the start: `CI_WP_ENV_ATTEMPTS` attempts (3), with a
 * `CI_WP_ENV_PAUSE`-second pause (20).
 * Exit: 0 — started; wp-env's code — failure without a retry or attempts exhausted; 2 — pnpm missing or invalid arguments.
 */
async function run(argv, out, err) {
  const args = [...argv];
  let config = '';
  if (args[0] === '--config') {
    config = args[1] || '';
    args.splice(0, 2);
  }
  if (args.length > 0) {
    err.write('usage: ci-wp-env-start [--config <file>]\n');
    return 2;
  }
  if (which('pnpm') === null) {
    err.write('ci-wp-env-start: pnpm not found (NO_DEP)\n');
    return 2;
  }
  const attempts = Number(process.env.CI_WP_ENV_ATTEMPTS || 3);
  const pause = Number(process.env.CI_WP_ENV_PAUSE || 20);
  const cmd = ['exec', 'wp-env', ...(config ? [`--config=${config}`] : []), 'start'];
  let last = { code: 1, output: '' };
  for (let i = 1; i <= attempts; i += 1) {
    last = await startOnce(cmd, out, err);
    if (last.code === 0) {
      return 0;
    }
    const match = INFRA.exec(last.output);
    if (match === null) {
      err.write(`ci-wp-env-start: wp-env start rc=${last.code} — not an infrastructure failure; no retry\n`);
      return last.code;
    }
    err.write(`ci-wp-env-start: infrastructure failure (attempt ${i} of ${attempts}): ${match[0]}\n`);
    if (i < attempts) {
      await sleep(pause);
    }
  }
  err.write(`ci-wp-env-start: infrastructure failure did not clear after ${attempts} attempt(s)\n`);
  return last.code;
}

module.exports = { run, INFRA };
