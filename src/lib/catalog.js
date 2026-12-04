'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, which } = require('./run');

/**
 * `.po` translation catalog via gettext utilities: merging with the `.pot` template and the canonical file form.
 * The utilities are external (msgmerge, msgattrib); the canon rules live here, once.
 */
const missingTools = () => ['msgattrib', 'msgmerge', 'msgcat'].filter((tool) => which(tool) === null);

/** Template: the creation date is cleared, otherwise every run changes the file. */
function normalizePot(pot) {
  const text = fs.readFileSync(pot, 'utf8');
  fs.writeFileSync(pot, text.replace(/^"POT-Creation-Date:[^\\\n]*\\n"$/gm, '"POT-Creation-Date: \\n"'));
}

const tempFile = (prefix) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'f');

const dropTemp = (file) => fs.rmSync(path.dirname(file), { recursive: true, force: true });

/** Catalog merged with the template: new strings are added empty, strings gone from the code are removed, no fuzzy matching. */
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
 * Canonical form: without obsolete entries, location references, or line wrapping; entries are sorted; only the
 * `fuzzy` flag remains from comments; creation and revision dates are cleared.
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
