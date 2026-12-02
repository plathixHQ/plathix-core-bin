'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run: exec, which } = require('./lib/run');

// Квалификатор между `Owned by` и номером в архивах не один (source issue / issue / new issue / без слова), `(live)` бывает и
// `(live, open)`. Паттерн только на `source issue` дал бы неполный индекс и ложное «всё найдено».
const PATTERN = /Owned by (?:[A-Za-z][A-Za-z ]{0,30}?)?(?:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#|#)([0-9]+) \(live\b/g;

const USAGE = `check-archive-owner-index --repos <путь>[,<путь>...] [--default-owner-repo <владелец/репо>] [--no-github] [--quiet]
  --repos                 каталоги репозиториев; у каждого должен быть spec/_done/ (обязателен)
  --default-owner-repo    репозиторий для ссылок вида «#N» без владельца
  --no-github             состояния не запрашивать: только индекс (offline)
  --quiet                 печатать только нарушения и итог
Выход: 0 — все заявленные живыми владельцы открыты (или --no-github); 1 — архивные остатки под закрытыми владельцами; 2 — ошибка входа.
`;

class InputError extends Error {}

const lineSplit = (text) => {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
};

const byParts = (a, b) => {
  const x = a.split('/');
  const y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) {
      return Buffer.compare(Buffer.from(x[i]), Buffer.from(y[i]));
    }
  }
  return x.length - y.length;
};

function listFiles(dir, prefix, found) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const abs = path.join(dir, entry.name);
    const rel = prefix + '/' + entry.name;
    if (entry.isDirectory()) {
      listFiles(abs, rel, found);
      continue;
    }
    // Как `Path.rglob`: в каталог по символической ссылке не входить, а ссылку на файл читать как файл.
    try {
      if (fs.statSync(abs).isFile()) {
        found.push(rel);
      }
    } catch {
      /* битая ссылка */
    }
  }
}

/** [{ ownerRepo, number, label, where }] по `spec/_done/` репозитория; скрытые каталоги и файлы пропускаются. */
function scanRepo(repoPath, defaultOwner) {
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new InputError(`каталог репозитория не найден: ${repoPath}`);
  }
  const doneDir = path.join(repoPath, 'spec', '_done');
  if (!fs.existsSync(doneDir) || !fs.statSync(doneDir).isDirectory()) {
    throw new InputError(`нет spec/_done/ в репозитории: ${repoPath}`);
  }
  const label = path.basename(path.resolve(repoPath));
  const files = [];
  listFiles(doneDir, 'spec/_done', files);
  files.sort(byParts);
  const found = [];
  for (const rel of files) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(repoPath, rel)));
    } catch {
      continue;
    }
    lineSplit(text).forEach((line, index) => {
      for (const match of line.matchAll(PATTERN)) {
        const ownerRepo = match[1] || defaultOwner;
        if (!ownerRepo) {
          throw new InputError(`ссылка #${match[2]} без владельца (${rel}:${index + 1}), а --default-owner-repo не задан`);
        }
        found.push({ ownerRepo, number: match[2], label, where: `${rel}:${index + 1}` });
      }
    });
  }
  return found;
}

/** Map «владелец/репо#N» → STATE: один GraphQL-запрос на репозиторий (rate limit общий на аккаунт). */
function fetchStates(owners) {
  const states = new Map();
  for (const orepo of [...new Set(owners.map((o) => o.ownerRepo))].sort()) {
    const [ghOwner, ghName] = [orepo.slice(0, orepo.indexOf('/')), orepo.slice(orepo.indexOf('/') + 1)];
    const numbers = [...new Set(owners.filter((o) => o.ownerRepo === orepo).map((o) => Number(o.number)))].sort((a, b) => a - b);
    const query = `query{repository(owner:"${ghOwner}",name:"${ghName}"){` + numbers.map((n) => ` i${n}:issue(number:${n}){number state}`).join('') + '}}';
    const done = exec('gh', ['api', 'graphql', '-f', `query=${query}`]);
    if (done.code !== 0) {
      throw new InputError(`запрос состояний не удался для ${orepo}: ${done.output}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(done.output);
    } catch (e) {
      throw new InputError(`ответ gh не разобран: ${e.message}`);
    }
    const repository = (parsed.data && parsed.data.repository) || {};
    for (const value of Object.values(repository)) {
      if (value !== null) {
        states.set(`${orepo}#${value.number}`, { ownerRepo: orepo, number: String(value.number), state: value.state });
      }
    }
  }
  return states;
}

/**
 * `check-archive-owner-index --repos <путь>[,...]` (замена `check-archive-owner-index.py`): обратный индекс «архив → владелец
 * живого остатка». Архивный пакет неизменяем, поэтому запись `Owned by … #N (live)` в `spec/_done/` не обновляется, когда
 * issue #N закрывают; команда находит такие записи и спрашивает у GitHub, какие заявленные владельцы уже закрыты.
 */
function run(argv, out, err) {
  const args = [...argv];
  let repos = '';
  let useGithub = true;
  let quiet = false;
  let defaultOwner = '';
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === '--repos' || flag === '--default-owner-repo') {
      if (args.length === 0) {
        err.write(`✗ ${flag} требует значение\n`);
        return 2;
      }
      const value = args.shift();
      if (flag === '--repos') {
        repos = value;
      } else {
        defaultOwner = value;
      }
    } else if (flag === '--no-github') {
      useGithub = false;
    } else if (flag === '--quiet') {
      quiet = true;
    } else if (flag === '-h' || flag === '--help') {
      out.write(USAGE);
      return 0;
    } else {
      err.write(`✗ неизвестный аргумент: ${flag}\n`);
      return 2;
    }
  }
  if (repos === '') {
    err.write('✗ --repos обязателен\n' + USAGE);
    return 2;
  }
  if (useGithub && (which('gh') === null || exec('gh', ['--version']).code !== 0)) {
    err.write('✗ gh (GitHub CLI) требуется для проверки состояний; используй --no-github\n');
    return 2;
  }
  let index = [];
  let scanned = 0;
  try {
    for (const repoPath of repos.split(',').filter(Boolean)) {
      index = index.concat(scanRepo(repoPath, defaultOwner));
      scanned += 1;
    }
  } catch (e) {
    if (e instanceof InputError) {
      err.write(`✗ ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  if (scanned === 0) {
    err.write('✗ не просканировано ни одного репозитория (--repos пуст?)\n');
    return 2;
  }
  if (!quiet) {
    out.write(`обратный индекс архивов: ${index.length} ссылок, репозиториев просканировано: ${scanned}\n`);
  }
  if (index.length === 0) {
    out.write('обратный индекс OK — архивных ссылок на живого владельца не найдено\n');
    return 0;
  }
  const seen = new Map();
  for (const item of index) {
    seen.set(`${item.ownerRepo}#${item.number}`, { ownerRepo: item.ownerRepo, number: item.number });
  }
  const owners = [...seen.values()].sort((a, b) => (a.ownerRepo === b.ownerRepo ? (a.number < b.number ? -1 : a.number > b.number ? 1 : 0) : a.ownerRepo < b.ownerRepo ? -1 : 1));
  const refsOf = (o) => index.filter((i) => i.ownerRepo === o.ownerRepo && i.number === o.number);
  if (!quiet) {
    out.write(`уникальных заявленных владельцев: ${owners.length}\n`);
  }
  if (!useGithub) {
    if (!quiet) {
      for (const o of owners) {
        out.write(`  ${o.ownerRepo}#${o.number}  state=unknown(--no-github)  refs=${refsOf(o).length}\n`);
      }
    }
    out.write('обратный индекс собран (--no-github): состояния владельцев не проверялись\n');
    return 0;
  }
  let states;
  try {
    states = fetchStates(owners);
  } catch (e) {
    if (e instanceof InputError) {
      err.write(`✗ ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const violations = [];
  let violatingRefs = 0;
  const ordered = [...states.values()].sort((a, b) => (a.ownerRepo === b.ownerRepo ? Number(a.number) - Number(b.number) : a.ownerRepo < b.ownerRepo ? -1 : 1));
  for (const s of ordered) {
    const refs = refsOf(s);
    if (s.state === 'CLOSED') {
      violations.push(`${s.ownerRepo}#${s.number} CLOSED, архивных ссылок: ${refs.length}`);
      refs.forEach((r) => violations.push(`    ${r.label}/${r.where}`));
      violatingRefs += refs.length;
    } else if (!quiet) {
      out.write(`  ${s.ownerRepo}#${s.number}  state=${s.state}  refs=${refs.length}\n`);
    }
  }
  if (violations.length > 0) {
    err.write(`✗ архивные остатки под ЗАКРЫТЫМИ владельцами (${violatingRefs} ссылок):\n${violations.join('\n')}\n`);
    err.write(
      '\nARCHIVE OWNER INDEX FAILED — закрытый issue заявлен живым владельцем остатка.\n' +
        'Архив неизменяем: правка spec/_done/ запрещена. По каждой ссылке реши:\n' +
        '  остаток жив  → маршрут в открытый владелец или новый issue (вне архива);\n' +
        '  доставлено   → зафиксируй пакет-доставщик в отчёте проверяющего пакета;\n' +
        '  остаток мёртв → зафиксируй основание там же.\n'
    );
    return 1;
  }
  out.write(`обратный индекс OK — все ${owners.length} заявленных владельцев открыты (${index.length} ссылок)\n`);
  return 0;
}

module.exports = { run };
