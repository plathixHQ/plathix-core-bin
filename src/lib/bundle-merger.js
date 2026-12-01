'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const startsWithAny = (text, prefixes) => prefixes.some((p) => text.startsWith(p));
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * JSON с ключами объектов в порядке байтов (как `sort_keys=True`, `ensure_ascii=False`, компактные разделители).
 * Строка собирается вручную: у объекта JS целочисленные ключи всегда идут первыми, и порядок строк был бы другим.
 */
function encode(value) {
  if (Array.isArray(value)) {
    return `[${value.map(encode).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort(byBytes).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Сливает JSON-переводы по исходникам в JSON на каждый бандл (имя файла — md5 пути бандла), как их ищет
 * `wp_set_script_translations`. Исходный JSON, вошедший в бандл, удаляется; JSON, не покрытый `bundle_map`, — ошибка.
 * Возвращает `{ ok, log, errors }`.
 */
function mergeBundles(dir, domain, bundleMap) {
  const log = [];
  const errors = [];
  const names = fs.readdirSync(dir);
  const locales = names
    .filter((n) => n.startsWith(`${domain}-`) && n.endsWith('.po'))
    .map((n) => n.slice(domain.length + 1, -3))
    .sort(byBytes);
  const bundles = Object.keys(bundleMap).sort(byBytes);
  const covered = bundles.flatMap((b) => bundleMap[b]);
  let failed = false;
  for (const locale of locales) {
    const prefix = `${domain}-${locale}-`;
    const perSource = [];
    for (const name of names.filter((n) => n.startsWith(prefix) && n.endsWith('.json')).sort(byBytes)) {
      const file = path.join(dir, name);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const source = typeof data.source === 'string' ? data.source : '';
      if (Object.hasOwn(bundleMap, source)) {
        continue;
      }
      perSource.push({ file, source, data });
    }
    const consumed = new Set();
    for (const bundle of bundles) {
      const matched = perSource.filter((p) => startsWithAny(p.source, bundleMap[bundle]));
      if (matched.length === 0) {
        continue;
      }
      const messages = {};
      let header = null;
      for (const { data } of matched) {
        const msgs = (data.locale_data && data.locale_data.messages) || {};
        if (header === null && msgs[''] && Object.keys(msgs['']).length > 0) {
          header = msgs[''];
        }
        for (const [key, value] of Object.entries(msgs)) {
          if (key !== '') {
            messages[key] = value;
          }
        }
      }
      if (header === null) {
        errors.push(`merge_bundle_json: no source of bundle ${bundle} (${locale}) carries the "" header — the translation build is incorrect`);
        failed = true;
        continue;
      }
      messages[''] = header;
      const target = path.join(dir, `${domain}-${locale}-${crypto.createHash('md5').update(bundle).digest('hex')}.json`);
      const out = {
        'translation-revision-date': '',
        generator: 'build-i18n.sh (bundle merge)',
        source: bundle,
        domain: 'messages',
        locale_data: { messages },
      };
      fs.writeFileSync(target, encode(out));
      for (const { file } of matched) {
        if (path.basename(file) !== path.basename(target)) {
          consumed.add(file);
        }
      }
      log.push(`merge_bundle_json: ${target} <- ${matched.length} sources, ${Object.keys(messages).length - 1} strings`);
    }
    for (const file of consumed) {
      fs.rmSync(file, { force: true });
    }
    for (const { file, source } of perSource) {
      if (!startsWithAny(source, covered)) {
        errors.push(`merge_bundle_json: ${file} (source=${source}) is not covered by bundle_map — add the bundle/prefix to bin/build-i18n.config.json and a wp_set_script_translations call`);
        failed = true;
      }
    }
  }
  return { ok: !failed, log, errors };
}

module.exports = { mergeBundles };
