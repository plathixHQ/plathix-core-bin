'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** Запуск внешней программы: единственное место, где скрипты пакета вызывают процессы. Вывод — stdout, затем stderr. */
function run(command, args, { cwd, env } = {}) {
  const r = spawnSync(command, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) {
    return { code: 127, output: String(r.error.message) };
  }
  return { code: r.status === null ? 1 : r.status, output: (r.stdout || '') + (r.stderr || '') };
}

/** Путь исполняемого файла из PATH или null — вместо `command -v`. */
function which(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) {
        return file;
      }
    } catch {
      /* не подходит */
    }
  }
  return null;
}

module.exports = { run, which };
