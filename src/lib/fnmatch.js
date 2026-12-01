'use strict';

/**
 * Шаблон оболочки (`*`, `?`, `[набор]`, `[!набор]`) как регулярное выражение на весь текст. `*` совпадает и с `/`:
 * так работают и `fnmatch` Python, и `-path` команды `find`, по которым исходные правила сборки и написаны.
 */
function toRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      out += '[\\s\\S]*';
    } else if (ch === '?') {
      out += '[\\s\\S]';
    } else if (ch === '[') {
      let j = i + 1;
      if (pattern[j] === '!' || pattern[j] === '^') {
        j += 1;
      }
      if (pattern[j] === ']') {
        j += 1;
      }
      while (j < pattern.length && pattern[j] !== ']') {
        j += 1;
      }
      if (j >= pattern.length) {
        out += '\\[';
      } else {
        let body = pattern.slice(i + 1, j);
        const negate = body[0] === '!' || body[0] === '^';
        if (negate) {
          body = body.slice(1);
        }
        out += `[${negate ? '^' : ''}${body.replace(/\\/g, '\\\\')}]`;
        i = j;
      }
    } else {
      out += ch.replace(/[.+^${}()|\\/]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

const matches = (pattern, text) => toRegExp(pattern).test(text);

module.exports = { toRegExp, matches };
