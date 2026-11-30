'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { detect } = require('./lib/plugin-context');

const VERSION = '[0-9]+\\.[0-9]+\\.[0-9]+';

const isValidVersion = (version) => new RegExp(`^${VERSION}$`).test(version);

/** Текущая версия — первое `Version: X.Y.Z` главного файла; null, если заголовка нет. */
function currentVersion(mainFile) {
  const m = new RegExp(`Version:[ \\t]*(${VERSION})`).exec(mainFile);
  return m ? m[1] : null;
}

/** Замена с проверкой: шаблон не нашёл места — версия не сменилась бы, а скрипт сказал бы «обновлено». */
function replace(pattern, text, replacement, what) {
  let count = 0;
  const result = text.replace(pattern, (...m) => {
    count += 1;
    return replacement(m);
  });
  if (count === 0) {
    throw new Error(`не найдено место замены версии: ${what}`);
  }
  return result;
}

const mainFileText = (text, version) =>
  replace(new RegExp(`^(.*\\*[ \\t]*Version:[ \\t]*)${VERSION}`, 'gm'), text, (m) => m[1] + version, 'заголовок `Version:`');

const bootstrapText = (text, constant, version) =>
  replace(
    new RegExp(`(define\\(\\s*'${constant}',\\s*')${VERSION}(')`, 'g'),
    text,
    (m) => m[1] + version + m[2],
    `константа ${constant}`,
  );

const readmeText = (text, version) =>
  replace(new RegExp(`(Stable tag:[ \\t]*)${VERSION}`, 'g'), text, (m) => m[1] + version, '`Stable tag:`');

/**
 * `bump-version <корень> X.Y.Z [--profile=<каталог>]`. Профиль продукта берётся из корня или из указанного каталога
 * (так версия проставляется в stage сборки, где нет `bin/`). Выход: 0 — версия сменена во всех местах; 2 — честно выполнить нельзя
 * (формат версии, нет файла, нет места замены); при отказе ни один файл не изменён.
 */
function run(args, out, err) {
  const profileArg = args.find((a) => a.startsWith('--profile='));
  const rest = args.filter((a) => a !== profileArg);
  if (rest.length !== 2) {
    err.write('Usage: bump-version <корень репозитория> X.Y.Z [--profile=<каталог профиля>]\n');
    return 2;
  }
  const [root, version] = rest;
  if (!isValidVersion(version)) {
    err.write(`Error: version must match X.Y.Z (got: ${version})\n`);
    return 2;
  }
  try {
    const ctx = detect(root, profileArg ? profileArg.slice(10) : root);
    const files = [ctx.mainFile, 'includes/bootstrap.php'];
    if (ctx.hasReadmeStableTag) {
      files.push('readme.txt');
    }
    const old = {};
    for (const rel of files) {
      try {
        old[rel] = fs.readFileSync(path.join(ctx.root, rel), 'utf8');
      } catch {
        throw new Error(`expected file not found: ${path.join(ctx.root, rel)}`);
      }
    }
    const current = currentVersion(old[ctx.mainFile]);
    if (current === null) {
      throw new Error(`could not find current Version in ${path.join(ctx.root, ctx.mainFile)}`);
    }
    const next = {
      [ctx.mainFile]: mainFileText(old[ctx.mainFile], version),
      'includes/bootstrap.php': bootstrapText(old['includes/bootstrap.php'], ctx.versionConstant, version),
    };
    if (ctx.hasReadmeStableTag) {
      next['readme.txt'] = readmeText(old['readme.txt'], version);
    }
    for (const [rel, text] of Object.entries(next)) {
      fs.writeFileSync(path.join(ctx.root, rel), text);
    }
    out.write(`${ctx.slug} version bumped: ${current} -> ${version}\n`);
    for (const rel of Object.keys(next)) {
      out.write(`  updated: ${rel}\n`);
    }
    return 0;
  } catch (e) {
    err.write(`Error: ${e.message}\n`);
    return 2;
  }
}

module.exports = { run, isValidVersion };
