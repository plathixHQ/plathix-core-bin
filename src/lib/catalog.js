'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, which } = require('./run');

/**
 * Каталог переводов `.po` через утилиты gettext: слияние с шаблоном `.pot` и канонический вид файла.
 * Утилиты внешние (msgmerge, msgattrib); правила канона — здесь, один раз.
 */
const missingTools = () => ['msgattrib', 'msgmerge', 'msgcat'].filter((tool) => which(tool) === null);

/** Шаблон: дата создания обнуляется, иначе каждый запуск меняет файл. */
function normalizePot(pot) {
  const text = fs.readFileSync(pot, 'utf8');
  fs.writeFileSync(pot, text.replace(/^"POT-Creation-Date:[^\\\n]*\\n"$/gm, '"POT-Creation-Date: \\n"'));
}

const tempFile = (prefix) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'f');

const dropTemp = (file) => fs.rmSync(path.dirname(file), { recursive: true, force: true });

/** Каталог, слитый с шаблоном: новые строки добавлены пустыми, исчезнувшие из кода удалены, нечёткого подбора нет. */
function merge(catalog, pot, out) {
  const tmp = tempFile('plx-merge-');
  try {
    if (run('msgmerge', ['--no-fuzzy-matching', '--no-wrap', '--quiet', catalog, pot, '-o', tmp]).code !== 0) {
      throw new Error(`i18n_catalog_merge: msgmerge failed for ${catalog}`);
    }
    if (run('msgattrib', ['--no-obsolete', '--no-wrap', tmp, '-o', out]).code !== 0) {
      throw new Error(`i18n_catalog_merge: msgattrib failed for ${catalog}`);
    }
  } finally {
    dropTemp(tmp);
  }
}

/**
 * Канонический вид: без устаревших записей, ссылок на места и переносов, записи отсортированы; из комментариев
 * остаётся только флаг `fuzzy`; даты создания и правки обнулены.
 */
function canonicalize(input, out) {
  const tmp = tempFile('plx-canon-');
  try {
    if (run('msgattrib', ['--no-obsolete', '--no-location', '--no-wrap', '--sort-output', input, '-o', tmp]).code !== 0) {
      throw new Error(`i18n_catalog_canonicalize: msgattrib could not parse ${input}`);
    }
    const lines = [];
    for (const line of fs.readFileSync(tmp, 'utf8').split('\n')) {
      if (line.startsWith('#.') || line.startsWith('#|')) {
        continue;
      }
      if (line.startsWith('#,')) {
        if (line.slice(2).split(',').some((flag) => flag.trim() === 'fuzzy')) {
          lines.push('#, fuzzy');
        }
        continue;
      }
      lines.push(line.replace(/^"(POT-Creation-Date|PO-Revision-Date):[^\\]*\\n"$/, '"$1: \\n"'));
    }
    fs.writeFileSync(out, lines.join('\n'));
  } finally {
    dropTemp(tmp);
  }
}

module.exports = { missingTools, normalizePot, merge, canonicalize };
