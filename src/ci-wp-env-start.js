'use strict';

const { spawn } = require('node:child_process');
const { which } = require('./lib/run');

/** Признаки инфраструктурного сбоя сборки образов wp-env: их повторяем, остальные сбои — нет. */
const INFRA = /lease does not exist|apk (add|update)[^|]*exit code [0-9]+|returned a non-zero code: [0-9]+.*apk|TLS handshake timeout|i\/o timeout|connection reset by peer|failed to (do request|fetch).*(timeout|EOF)/i;

/** Запуск `pnpm exec wp-env … start` с выводом в реальном времени; возвращает { code, output }. */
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
 * `ci-wp-env-start [--config <файл>]`: единственный владелец запуска wp-env в CI. На инфраструктурном сбое сборки
 * образов (признаки — `INFRA`) повторяет запуск: `CI_WP_ENV_ATTEMPTS` попыток (3), пауза `CI_WP_ENV_PAUSE` секунд (20).
 * Выход: 0 — запущено; код wp-env — сбой без повтора или попытки исчерпаны; 2 — нет pnpm или плохие аргументы.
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
    err.write('ci-wp-env-start: нет pnpm (NO_DEP)\n');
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
      err.write(`ci-wp-env-start: wp-env start rc=${last.code} — не инфраструктурный сбой, без повтора\n`);
      return last.code;
    }
    err.write(`ci-wp-env-start: инфраструктурный сбой (попытка ${i} из ${attempts}): ${match[0]}\n`);
    if (i < attempts) {
      await sleep(pause);
    }
  }
  err.write(`ci-wp-env-start: инфраструктурный сбой не прошёл за ${attempts} попыт(ок)\n`);
  return last.code;
}

module.exports = { run, INFRA };
