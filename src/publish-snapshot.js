'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { matches } = require('./lib/fnmatch');
const { stripInternalRefs } = require('./lib/internal-refs');
const { findGate } = require('./lib/gates');
const mirrorPublish = require('./lib/mirror-publish');

const fail = (message) => {
  throw new Error(`BLOCKED: ${message}`);
};

const git = (root, args) => {
  const r = spawnSync('git', ['-C', root, ...args], { maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    fail(`git ${args.join(' ')} не выполнился: ${(r.stderr || '').toString().trim()}`);
  }
  return r.stdout;
};

/**
 * Профиль публикации продукта (данные, слов о конкретном продукте в коде нет):
 *   snapshot_paths — что публикуется (файлы и каталоги верхнего уровня или вложенные, например `docs/user`);
 *   never          — { "<запись верхнего уровня>": "<причина>" } — что не публикуется никогда;
 *   exclude_paths  — пути внутри snapshot_paths, которые всё же остаются (например `tests/stand`);
 *   as_is_globs    — тесты рядом с исходниками, которые публикуются как написаны (маска с `/` — по пути, иначе по имени);
 *   tests_dir      — каталог тестов, публикуемый как написан (по умолчанию `tests`);
 *   as_is_roots    — где искать тесты рядом с исходниками;
 *   bin_roots      — данные продукта в `bin/`, которые нужны публичной сборке; bin_never — файлы `bin/`, названные манифестами,
 *                    но нужные только закрытой стороне;
 *   generated      — { "<путь в снимке>": "<источник в корне репозитория>" };
 *   purge          — что удаляется из снимка в любом случае;
 *   public_url     — адрес публичного репозитория; committer — { name, email } публикующего коммита (нужны для publish);
 *   sweep_keep     — { "<путь в снимке>": [ "<строка как опубликована>", … ] } — построчный опт-аут для файлов без комментариев
 *                    (данные JSON): пары добавляются в список разрешённых строк; строки, которой в файле нет, — отказ.
 */
function readProfile(file) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fail(`профиль публикации не прочитан: ${file}`);
  }
  const list = (k, def = []) => {
    const v = p[k] ?? def;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) {
      fail(`профиль публикации: ${k} — список непустых строк`);
    }
    return v;
  };
  const map = (k) => {
    const v = p[k] ?? {};
    if (typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string' || x === '')) {
      fail(`профиль публикации: ${k} — объект строк`);
    }
    return v;
  };
  const profile = {
    snapshotPaths: list('snapshot_paths'),
    never: map('never'),
    excludePaths: list('exclude_paths'),
    asIsGlobs: list('as_is_globs'),
    testsDir: typeof p.tests_dir === 'string' && p.tests_dir !== '' ? p.tests_dir : 'tests',
    asIsRoots: list('as_is_roots'),
    binRoots: list('bin_roots'),
    binNever: list('bin_never'),
    generated: map('generated'),
    purge: list('purge'),
    sweepKeep: p.sweep_keep ?? {},
    publicUrl: typeof p.public_url === 'string' ? p.public_url : '',
    committer: p.committer && typeof p.committer.name === 'string' && typeof p.committer.email === 'string' ? p.committer : null,
  };
  if (typeof profile.sweepKeep !== 'object' || Array.isArray(profile.sweepKeep)
    || Object.values(profile.sweepKeep).some((v) => !Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === ''))) {
    fail('профиль публикации: sweep_keep — объект «путь → список строк»');
  }
  if (profile.snapshotPaths.length === 0) {
    fail('профиль публикации: snapshot_paths пуст — публиковать нечего');
  }
  return profile;
}

const under = (file, dir) => file === dir || file.startsWith(`${dir}/`);

const isAsIs = (rel, globs) => globs.some((g) => (g.includes('/') ? matches(g, rel) : matches(g, path.posix.basename(rel))));

function copy(src, dest) {
  const stat = fs.lstatSync(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    return;
  }
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, stat.mode & 0o7777);
}

function listFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...listFiles(f, base));
    } else {
      out.push(path.relative(base, f));
    }
  }
  return out.sort();
}

/** Имена файлов на строках, которые не целиком комментарий (как `code_file_tokens` оригинала). */
function codeFileTokens(file) {
  const tokens = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(#|\/\/|\*|\/\*)/.test(line)) {
      continue;
    }
    for (const m of line.matchAll(/[A-Za-z0-9_./-]+\.(sh|js|cjs|mjs|py|php|json|dat|txt)\b/g)) {
      tokens.add(m[0]);
    }
  }
  return [...tokens].sort();
}

/** Снимает маркеры `# sweep:keep` с `.sh`/`.php`/`.js` и пишет разрешённые пары «путь<TAB>строка как опубликована». */
function takeSweepKeepMarkers(stage, allowFile) {
  const pairs = [];
  for (const rel of listFiles(stage)) {
    if (!/\.(sh|php|js)$/.test(rel)) {
      continue;
    }
    const file = path.join(stage, rel);
    const text = fs.readFileSync(file, 'utf8');
    if (!/#\s*sweep:keep/.test(text)) {
      continue;
    }
    const lines = text.split(/(?<=\n)/);
    const out = [];
    for (const raw of lines) {
      const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
      if (/^\s*#\s*sweep:keep\s*$/.test(body)) {
        continue;
      }
      if (/#\s*sweep:keep\s*$/.test(body)) {
        const kept = body.replace(/\s*#\s*sweep:keep\s*$/, '');
        pairs.push(`${rel}\t${kept}`);
        out.push(`${kept}\n`);
        continue;
      }
      out.push(raw);
    }
    fs.writeFileSync(file, out.join(''));
  }
  fs.writeFileSync(allowFile, pairs.length ? `${pairs.join('\n')}\n` : '');
  return pairs.length;
}

function stage(root, stageDir, profile, allowFile, stripRules) {
  if (git(root, ['status', '--porcelain', '-uno']).length !== 0) {
    fail('рабочее дерево не совпадает с HEAD — снимок делается только с чистого коммита');
  }
  const commit = git(root, ['rev-parse', 'HEAD']).toString().trim();
  const tracked = git(root, ['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
  if (tracked.length === 0) {
    fail('в репозитории нет файлов под git');
  }

  const heads = new Set(tracked.map((f) => f.split('/', 1)[0]));
  const declared = new Set(profile.snapshotPaths.map((p) => p.split('/', 1)[0]));
  const unclassified = [...heads].filter((h) => !declared.has(h) && !Object.hasOwn(profile.never, h)).sort();
  if (unclassified.length) {
    fail(`записи верхнего уровня ни в snapshot_paths, ни в never: ${unclassified.join(' ')} — решите для каждой: публикуется или остаётся с причиной`);
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const asIs = (f) => isAsIs(f, profile.asIsGlobs);
  for (const p of profile.snapshotPaths) {
    const files = tracked.filter((f) => under(f, p));
    if (files.length === 0) {
      fail(`объявлено в snapshot_paths, но нет в репозитории: ${p}`);
    }
    if (p === profile.testsDir) {
      continue;
    }
    for (const f of files) {
      if (!asIs(f)) {
        copy(path.join(root, f), path.join(stageDir, f));
      }
    }
  }

  const trackedSet = new Set(tracked);
  const binSource = (rel) => {
    const f = path.join(root, 'bin', rel);
    return (trackedSet.has(`bin/${rel}`) || fs.existsSync(f)) && fs.statSync(f, { throwIfNoEntry: false })?.isFile() ? f : null;
  };
  const roots = [...profile.binRoots];
  for (const manifest of ['package.json', 'Makefile']) {
    const m = path.join(stageDir, manifest);
    if (!fs.existsSync(m)) {
      continue;
    }
    const named = [...new Set([...fs.readFileSync(m, 'utf8').matchAll(/bin\/[A-Za-z0-9_./-]+/g)].map((x) => x[0].slice(4)))].sort();
    for (const rel of named) {
      if (!profile.binNever.includes(rel) && binSource(rel)) {
        roots.push(rel);
      }
    }
  }
  for (const rel of roots) {
    const src = binSource(rel);
    if (!src) {
      fail(`нужного публичной сборке файла нет: bin/${rel}`);
    }
    copy(src, path.join(stageDir, 'bin', rel));
  }
  // Замыкание: имена существующих файлов bin/ на некомментарных строках публикуемых скриптов, пока не перестанут появляться новые.
  for (let changed = true; changed;) {
    changed = false;
    for (const rel of listFiles(path.join(stageDir, 'bin')).filter((f) => /\.(sh|js|py|php)$/.test(f))) {
      const dir = path.posix.dirname(rel);
      for (let tok of codeFileTokens(path.join(stageDir, 'bin', rel))) {
        tok = tok.replace(/^bin\//, '');
        for (let cand of [tok, `lib/${path.posix.basename(tok)}`, `${dir}/${tok}`]) {
          cand = path.posix.normalize(cand).replace(/^\.\//, '');
          if (fs.existsSync(path.join(stageDir, 'bin', cand))) {
            break;
          }
          if (!cand.startsWith('..') && binSource(cand)) {
            copy(binSource(cand), path.join(stageDir, 'bin', cand));
            changed = true;
            break;
          }
        }
      }
    }
  }

  for (const [dest, src] of Object.entries(profile.generated)) {
    const f = path.join(root, src);
    if (!fs.existsSync(f)) {
      fail(`источника генерируемого файла нет: ${src}`);
    }
    fs.copyFileSync(f, path.join(stageDir, dest));
  }
  for (const entry of profile.purge) {
    fs.rmSync(path.join(stageDir, entry), { recursive: true, force: true });
  }

  let allowed = takeSweepKeepMarkers(stageDir, allowFile);
  for (const [rel, keep] of Object.entries(profile.sweepKeep)) {
    const f = path.join(stageDir, rel);
    const present = fs.existsSync(f) ? new Set(fs.readFileSync(f, 'utf8').split('\n')) : new Set();
    const stale = keep.filter((line) => !present.has(line));
    if (stale.length) {
      fail(`sweep_keep: в ${rel} нет строк ${stale.map((x) => JSON.stringify(x)).join(', ')} — разрешение устарело, уберите его из профиля`);
    }
    fs.appendFileSync(allowFile, keep.map((line) => `${rel}\t${line}\n`).join(''));
    allowed += keep.length;
  }
  // Теги внутренних ссылок вырезаются после снятия маркеров (иначе вырезатель съел бы сам маркер) и до тестов «как есть».
  const stripped = stripRules ? stripInternalRefs(stageDir, stripRules) : 0;

  // Тесты публикуются как написаны — после всех правок дерева.
  for (const f of tracked) {
    const inTests = under(f, profile.testsDir) && !profile.excludePaths.some((x) => under(f, x));
    const besideSources = profile.asIsRoots.some((r) => under(f, r)) && asIs(f);
    if (inTests || besideSources) {
      copy(path.join(root, f), path.join(stageDir, f));
    }
  }
  fs.writeFileSync(`${stageDir}.commit`, `${commit}\n`);
  return { commit, files: listFiles(stageDir).length, allowed, stripped };
}

/**
 * Проверки готового снимка — команды `core-tests` (состав по профилю, классы шаблонов с построчным опт-аутом). Выполняются все;
 * вывод проверок идёт в stderr как есть. Возвращает число красных и число невыполненных.
 */
function check(root, stageDir, profileFile, sweepRules, allowFile, err) {
  const gates = [
    ['verify-snapshot-composition', [stageDir, profileFile]],
    ['check-tree-sweep', [stageDir, sweepRules, `--allowlist=${allowFile}`]],
  ];
  let red = 0;
  let broken = 0;
  for (const [name, args] of gates) {
    const { command, candidates } = findGate(root, name);
    if (command === undefined) {
      err.write(`BLOCKED: проверка ${name} не установлена (${candidates.join(', ')}) — снимок нельзя считать проверенным.\n`);
      broken += 1;
      continue;
    }
    const r = spawnSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    err.write(`${r.stdout || ''}${r.stderr || ''}`);
    if (r.status === 1) {
      red += 1;
    } else if (r.status !== 0) {
      err.write(`BLOCKED: проверка ${name} не выполнилась (код ${r.status ?? r.signal}).\n`);
      broken += 1;
    }
  }
  return { red, broken };
}

/**
 * `publish-snapshot stage <репозиторий> <каталог снимка> [--profile=<файл>] [--allowlist=<файл>]`: собирает очищенный снимок
 * репозитория для публичного зеркала по профилю публикации (по умолчанию `<репозиторий>/bin/publish-profile.json`); пары
 * «путь<TAB>строка» снятых маркеров `sweep:keep` пишутся в `--allowlist` (по умолчанию рядом со снимком). Отчёт в stdout:
 * `STAGE=`, `ALLOWLIST=`, `COMMIT=`, `FILES=`, `STRIPPED=`. `--strip-rules` — правила вырезания тегов внутренних ссылок
 * (`lib/internal-refs.js`); без них теги не трогаются. Выход: 0 — снимок собран; 1 — отказ (BLOCKED и причина); 2 — неверные аргументы.
 */
function run(argv, out, err) {
  const opts = {};
  const plain = [];
  for (const a of argv) {
    const m = /^--(profile|allowlist|strip-rules|sweep-rules|message|message-rules|clone|release-zip)=(.+)$/.exec(a);
    if (a === '--dry-run') {
      opts['dry-run'] = true;
    } else if (m) {
      opts[m[1]] = m[2];
    } else {
      plain.push(a);
    }
  }
  const usage = 'Usage: publish-snapshot stage <репозиторий> <каталог снимка> [--profile=<файл>] [--allowlist=<файл>] [--strip-rules=<файл>]\n'
    + '       publish-snapshot check <репозиторий> <каталог снимка> --sweep-rules=<файл> [--profile=<файл>] [--allowlist=<файл>]\n'
    + '       publish-snapshot publish <репозиторий> <каталог снимка> --message=<файл> --message-rules=<файл> [--release-zip=<zip>] [--clone=<каталог>] [--dry-run] [--profile=<файл>]\n'
    + '       publish-snapshot check-release <репозиторий> <zip> [--clone=<каталог>] [--profile=<файл>]\n';
  const needs = { check: ['sweep-rules'], publish: ['message', 'message-rules'] };
  if (!['stage', 'check', 'publish', 'check-release'].includes(plain[0]) || plain.length !== 3 || (needs[plain[0]] || []).some((k) => !opts[k])) {
    err.write(usage);
    return 2;
  }
  const root = path.resolve(plain[1]);
  const stageDir = path.resolve(plain[2]);
  const allowFile = path.resolve(opts.allowlist || `${stageDir}.sweep-keep-allowlist`);
  const profileFile = path.resolve(opts.profile || path.join(root, 'bin/publish-profile.json'));
  if (plain[0] === 'check') {
    const { red, broken } = check(root, stageDir, profileFile, path.resolve(opts['sweep-rules']), allowFile, err);
    if (red || broken) {
      err.write(`BLOCKED: снимок не прошёл проверки (красных: ${red}, не выполнено: ${broken}) — публикация остановлена.\n`);
      return 1;
    }
    out.write(`CHECKED=${stageDir}\n`);
    return 0;
  }
  if (plain[0] === 'publish' || plain[0] === 'check-release') {
    try {
      const profile = readProfile(profileFile);
      if (!profile.publicUrl || !profile.committer) {
        fail('профиль публикации: для публикации нужны public_url и committer { name, email }');
      }
      let build;
      try {
        build = JSON.parse(fs.readFileSync(path.join(root, 'bin/build-profile.json'), 'utf8'));
      } catch {
        fail('bin/build-profile.json не прочитан — верхний каталог ZIP неизвестен');
      }
      const clone = path.resolve(opts.clone || path.join(require('node:os').homedir(), '.cache/publish-snapshot', path.basename(profile.publicUrl).replace(/\.git$/, '')));
      const o = {
        repo: root, stage: stageDir, clone, publicUrl: profile.publicUrl, committer: profile.committer, topDir: build.top_dir,
        message: opts.message && path.resolve(opts.message), messageRules: opts['message-rules'] && path.resolve(opts['message-rules']),
        releaseZip: plain[0] === 'check-release' ? stageDir : opts['release-zip'] && path.resolve(opts['release-zip']), dryRun: opts['dry-run'] === true,
      };
      const lines = plain[0] === 'publish' ? mirrorPublish.publish(o, (l) => err.write(`${l}\n`)) : mirrorPublish.checkRelease(o);
      out.write(`${lines.join('\n')}\n`);
      return 0;
    } catch (e) {
      err.write(`${e.message}\n`);
      return 1;
    }
  }
  try {
    const profile = readProfile(profileFile);
    let strip = null;
    if (opts['strip-rules']) {
      try {
        strip = JSON.parse(fs.readFileSync(path.resolve(opts['strip-rules']), 'utf8'));
      } catch {
        throw new Error(`BLOCKED: правила вырезания тегов не прочитаны: ${opts['strip-rules']}`);
      }
    }
    const r = stage(root, stageDir, profile, allowFile, strip);
    out.write(`STAGE=${stageDir}\nALLOWLIST=${allowFile}\nCOMMIT=${r.commit}\nFILES=${r.files}\nSTRIPPED=${r.stripped}\n`);
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

module.exports = { run, readProfile, takeSweepKeepMarkers };
