'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Strips internal-reference tags from comments in the public copy: the tag wrapper is removed, the process marker is replaced with
 * `[internal]`, and trailing whitespace is removed from the comment line. Patterns are provided by the caller:
 *   { "marker": "<marker regular expression>", "wrapper": "<wrapper regular expression>",
 *     "anchor": "<character before the trailing `//`>", "collapse_joint": true }
 * The pattern dot is `[^\n]`, not `.`: line-by-line processing uses `\n`, and `\r` remains part of the line.
 */
function compile(rules) {
  const need = (k) => {
    if (typeof rules[k] !== 'string' || rules[k] === '') {
      throw new Error(`BLOCKED: tag-stripping rules: a non-empty string is required for ${k}`);
    }
    return rules[k];
  };
  const mp = need('marker');
  const wrap = need('wrapper');
  const anchor = need('anchor');
  return {
    wrap: new RegExp(wrap, 'g'),
    marker: new RegExp(`(?:${mp})[A-Za-z0-9#_-]*`, 'g'),
    hashLine: /^\s*#/,
    hashTrailing: new RegExp(`^([^\\n]*\\S[ \\t]+#[ \\t])([^\\n]*(?:${wrap}|${mp})[^\\n]*)$`),
    codeComment: /^\s*(<\?php\s+)?(\/\/|\*)/,
    literal: new RegExp(`^\\s*'[^\\n]*(${mp})[^\\n]*'\\s*[.,)]\\s*$`),
    testTitle: /^\s*(describe|it|test)(OrSkip|\.skip|\.only|\.each\([^)]*\))?\(\s*['"]/,
    trailing: new RegExp(`^([^\\n]*${anchor}\\s*//\\s+)([^\\n]*(?:${wrap}|${mp})[^\\n]*)$`),
    joint: new RegExp(`(${anchor}\\s*//)\\s+`),
    collapse: rules.collapse_joint === true,
  };
}

const clean = (re, s) => s.replace(re.wrap, '').replace(re.marker, '[internal]');

/** Lines with terminators: `[body, terminator]`, where the terminator is `\n` or empty for the final unterminated line. */
function lines(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('\n', i);
    if (j === -1) {
      out.push([text.slice(i), '']);
      break;
    }
    out.push([text.slice(i, j), '\n']);
    i = j + 1;
  }
  return out;
}

function hashPass(re, text) {
  return lines(text).map(([body, end]) => {
    if (re.hashLine.test(body)) {
      return clean(re, body).replace(/[ \t]+$/, '') + end;
    }
    const m = re.hashTrailing.exec(body);
    if (m) {
      return `${m[1]}${clean(re, m[2]).replace(/[ \t]+$/, '')}\n`;
    }
    return body + end;
  }).join('');
}

const blockClean = (re, b) => clean(re, b).replace(/[ \t]+(?=\n|$)/g, '');

function xmlPass(re, text) {
  return text.replace(/<!--[\s\S]*?-->/g, (b) => blockClean(re, b));
}

function codePass(re, text) {
  const blocks = text.replace(/\/\*[\s\S]*?\*\//g, (b) => blockClean(re, b));
  return lines(blocks).map(([body0, end0]) => {
    let body = body0;
    let end = end0;
    if (re.codeComment.test(body)) {
      body = clean(re, body).replace(/[ \t]+$/, '');
    }
    if (re.literal.test(body)) {
      body = body.replace(re.marker, '[internal]');
    }
    if (re.testTitle.test(body)) {
      body = clean(re, body).replace(/[ \t]+$/, '');
    }
    const m = re.trailing.exec(body);
    if (m) {
      body = m[1] + clean(re, m[2]).replace(/[ \t]+$/, '');
      end = '\n';
      if (re.collapse) {
        body = body.replace(re.joint, '$1 ');
      }
    }
    return body + end;
  }).join('');
}

const CODE = new Set(['php', 'js', 'css', 'ts', 'mjs', 'cjs']);

/** Applies stripping to all matching files in the directory; returns the number of changed files. */
function stripInternalRefs(dir, rules) {
  const re = compile(rules);
  let changed = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(f);
        continue;
      }
      if (!e.isFile()) {
        continue;
      }
      const ext = e.name.includes('.') ? e.name.slice(e.name.lastIndexOf('.') + 1) : '';
      let pass;
      if (['neon', 'yml', 'yaml'].includes(ext)) {
        pass = (t) => hashPass(re, t);
      } else if (['sh', 'py'].includes(ext)) {
        pass = (t) => codePass(re, hashPass(re, t));
      } else if (['xml', 'dist'].includes(ext)) {
        pass = (t) => xmlPass(re, t);
      } else if (CODE.has(ext)) {
        pass = (t) => codePass(re, t);
      } else {
        continue;
      }
      const before = fs.readFileSync(f, 'utf8');
      const after = pass(before);
      if (after !== before) {
        fs.writeFileSync(f, after);
        changed += 1;
      }
    }
  };
  walk(dir);
  return changed;
}

module.exports = { stripInternalRefs, compile };
