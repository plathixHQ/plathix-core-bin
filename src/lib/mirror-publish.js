'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findGate } = require('./gates');

const fail = (message) => {
  throw new Error(`BLOCKED: ${message}`);
};

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.error) {
    return { code: 127, stdout: '', stderr: String(r.error.message) };
  }
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function git(dir, args, what) {
  const r = sh('git', ['-C', dir, ...args]);
  if (r.code !== 0) {
    fail(`${what || `git ${args.join(' ')}`} не выполнился: ${r.stderr.trim()}`);
  }
  return r.stdout.trim();
}

/** Публикуется только чистый `main`, равный `origin/main`; возвращает коммит. */
function assertCleanMain(repo) {
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    fail(`текущая ветка '${branch}', а не 'main' — публикуется только main`);
  }
  if (git(repo, ['status', '--porcelain', '-uno']) !== '') {
    fail('рабочее дерево не совпадает с HEAD — сначала коммит');
  }
  git(repo, ['fetch', '--quiet', 'origin', 'main'], 'получение origin/main');
  const local = git(repo, ['rev-parse', 'HEAD']);
  const remote = git(repo, ['rev-parse', 'origin/main']);
  if (local !== remote) {
    fail(`локальный main (${local}) не совпадает с origin/main (${remote})`);
  }
  return local;
}

/** `owner/name` репозитория по адресу `origin` (имя закрытого репозитория в данных не записывается). */
function originSlug(repo) {
  // Настроенный адрес, без раскрытия insteadOf: имя репозитория — то, что записано, а не куда git на самом деле ходит.
  const url = git(repo, ['config', '--get', 'remote.origin.url']);
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? m[1] : null;
}

/**
 * Статус коммита по контексту `main-guard` (GitHub combined status API через `gh`) — тот же сторож, что защищает
 * запись в `main` (`.github/workflows/main-guard.yml`, `bin/main-guard.py`), не конкретный workflow run: имя и
 * устройство CI-workflow меняются (issue sybered/plathix#1716 заменил `push`+`CI` на влитие PR), а контекст статуса,
 * которым сторож отмечает tip `main`, — контракт, не деталь реализации. PASS — `state: success`; иначе причина.
 * `PLX_PUBLISH_SKIP_CI_GATE=1` — явный обход, пишется в журнал.
 */
function ciVerdict(repo, commit) {
  const slug = originSlug(repo);
  if (!slug) {
    return { ok: false, reason: 'адрес origin — не репозиторий GitHub, статус CI не узнать' };
  }
  const r = sh('gh', ['api', `repos/${slug}/commits/${commit}/status`]);
  let data;
  try {
    data = r.code === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    data = null;
  }
  if (!data || !Array.isArray(data.statuses)) {
    return { ok: false, reason: `статус CI не получен (gh rc=${r.code})` };
  }
  const guard = data.statuses.find((s) => s.context === 'main-guard');
  if (!guard) {
    return { ok: false, reason: 'статуса main-guard для этого коммита нет' };
  }
  if (guard.state === 'success') {
    return { ok: true, reason: `main-guard success ${guard.target_url || ''}`.trim() };
  }
  if (guard.state === 'pending') {
    return { ok: false, reason: `main-guard ещё не завершён ${guard.target_url || ''}`.trim() };
  }
  return { ok: false, reason: `main-guard не success: ${guard.state} ${guard.target_url || ''}`.trim() };
}

/**
 * Сообщение публичного коммита: заголовок говорит, что изменилось (не пустой и не «Update: …»); текст проходит правила
 * (`check-tree-sweep` над деревом из одного файла — запрещённые имена и шаблоны — данные вызывающего). Возвращает итоговый
 * текст с трейлером `Private-Source-SHA`.
 */
function finalMessage(repo, file, rules, commit) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (text.trim() === '') {
    fail(`сообщение публичного коммита пустое или его нет: ${file}`);
  }
  const title = text.split('\n', 1)[0];
  if (title.trim() === '' || title.startsWith('Update:')) {
    fail(`заголовок коммита должен говорить, что изменилось, а не «Update: …» (сейчас: '${title}')`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plx-publish-message-'));
  try {
    const tree = path.join(dir, 'message');
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, 'message.txt'), text);
    const { command, candidates } = findGate(repo, 'check-tree-sweep');
    if (command === undefined) {
      fail(`проверка check-tree-sweep не установлена (${candidates.join(', ')})`);
    }
    const r = sh(command, [tree, rules]);
    if (r.code !== 0) {
      process.stderr.write(r.stdout + r.stderr);
      fail(r.code === 1 ? 'сообщение публичного коммита не прошло правила' : `проверка сообщения не выполнилась (rc=${r.code})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return `${text.replace(/\n*$/, '')}\n\nPrivate-Source-SHA: ${commit}\n`;
}

/** Коммит, из которого собран релизный ZIP (`<верхний каталог>/BUILD_INFO`, `dirty=false`). */
function releaseZipCommit(zip, topDir) {
  if (!fs.existsSync(zip)) {
    fail(`релизного ZIP нет: ${zip}`);
  }
  const r = sh('unzip', ['-p', zip, `${topDir}/BUILD_INFO`]);
  if (r.code !== 0 || r.stdout === '') {
    fail(`в ${zip} нет ${topDir}/BUILD_INFO`);
  }
  if (!/^dirty=false$/m.test(r.stdout)) {
    fail(`BUILD_INFO в ${zip} не dirty=false — ZIP не соответствует ни одному коммиту`);
  }
  const m = /^commit=([0-9a-f]{40})\s*$/m.exec(r.stdout);
  return m ? m[1] : '';
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (dir === base && e.name === '.git') {
      continue;
    }
    const f = path.join(dir, e.name);
    if (e.isDirectory() && !e.isSymbolicLink()) {
      out.push(...listFiles(f, base));
    } else {
      out.push(path.relative(base, f));
    }
  }
  return out;
}

/** Клон становится равен снимку: удаления тоже (снимок, а не накопление). */
function mirror(stage, clone) {
  const want = new Set(listFiles(stage));
  for (const rel of listFiles(clone)) {
    if (!want.has(rel)) {
      fs.rmSync(path.join(clone, rel), { force: true });
    }
  }
  for (const rel of want) {
    const src = path.join(stage, rel);
    const dest = path.join(clone, rel);
    const stat = fs.lstatSync(src);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && fs.readFileSync(dest).equals(fs.readFileSync(src)) && (fs.statSync(dest).mode & 0o777) === (stat.mode & 0o777)) {
      continue;
    }
    fs.rmSync(dest, { force: true });
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, stat.mode & 0o7777);
  }
  const prune = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory() && !(d === clone && e.name === '.git')) {
        prune(path.join(d, e.name));
        if (fs.readdirSync(path.join(d, e.name)).length === 0) {
          fs.rmdirSync(path.join(d, e.name));
        }
      }
    }
  };
  prune(clone);
}

/**
 * Публикация снимка: предусловия (чистый main = origin/main, снимок этого коммита, CI, сообщение, релизный ZIP) — затем,
 * если не `dryRun`, клон публичного репозитория становится равен снимку, коммит с трейлером и push с проверкой, что дошёл.
 * Возвращает строки отчёта.
 */
function publish(o, log) {
  const commit = assertCleanMain(o.repo);
  const staged = fs.existsSync(`${o.stage}.commit`) ? fs.readFileSync(`${o.stage}.commit`, 'utf8').trim() : '';
  if (staged !== commit) {
    fail(`снимок собран с '${staged || 'неизвестно'}', а публикуется '${commit}' — пересоберите снимок`);
  }
  const ci = ciVerdict(o.repo, commit);
  if (ci.ok) {
    log(`CI: ${ci.reason}`);
  } else if (process.env.PLX_PUBLISH_SKIP_CI_GATE === '1') {
    log(`CI: проверка ОБОЙДЕНА (PLX_PUBLISH_SKIP_CI_GATE=1): ${ci.reason}`);
  } else if (o.dryRun) {
    log(`CI: публикация была бы остановлена — ${ci.reason}`);
  } else {
    fail(`CI — ${ci.reason} (коммит ${commit}); обход явный: PLX_PUBLISH_SKIP_CI_GATE=1`);
  }
  const message = finalMessage(o.repo, o.message, o.messageRules, commit);
  if (o.releaseZip) {
    const got = releaseZipCommit(o.releaseZip, o.topDir);
    if (got !== commit) {
      fail(`релизный ZIP собран из '${got || 'неизвестно'}', снимок — из '${commit}'`);
    }
    log(`релизный ZIP собран из публикуемого коммита ${commit}`);
  }
  if (o.dryRun) {
    return [`DRY-RUN=${commit}`];
  }
  if (!fs.existsSync(path.join(o.clone, '.git'))) {
    fs.mkdirSync(path.dirname(o.clone), { recursive: true });
    const r = sh('git', ['clone', '--quiet', o.publicUrl, o.clone]);
    if (r.code !== 0) {
      fail(`клон публичного репозитория не получен: ${r.stderr.trim()}`);
    }
  }
  git(o.clone, ['checkout', '--quiet', 'main'], 'переход на main публичного клона');
  git(o.clone, ['pull', '--quiet', '--ff-only', 'origin', 'main'], 'обновление публичного main');
  mirror(o.stage, o.clone);
  if (git(o.clone, ['status', '--porcelain']) === '') {
    return [`NO-CHANGES=${commit}`];
  }
  git(o.clone, ['add', '-A']);
  const msgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plx-publish-commit-')), 'message.txt');
  fs.writeFileSync(msgFile, message);
  git(o.clone, ['-c', `user.name=${o.committer.name}`, '-c', `user.email=${o.committer.email}`, 'commit', '--quiet', '-F', msgFile], 'коммит публичного снимка');
  fs.rmSync(path.dirname(msgFile), { recursive: true, force: true });
  git(o.clone, ['push', '--quiet', 'origin', 'main'], 'push в публичный репозиторий');
  const head = git(o.clone, ['rev-parse', 'HEAD']);
  const remote = git(o.clone, ['ls-remote', 'origin', 'refs/heads/main']).split('\t')[0];
  if (head !== remote) {
    fail(`push не дошёл: локальный HEAD ${head}, публичный main ${remote} — повторите публикацию`);
  }
  return [`PUBLISHED=${head}`, `SOURCE=${commit}`];
}

/** Релиз выпускается только из коммита, который сейчас на публичном main (`Private-Source-SHA` его HEAD). */
function checkRelease(o) {
  const got = releaseZipCommit(o.releaseZip, o.topDir);
  if (!fs.existsSync(path.join(o.clone, '.git'))) {
    fail(`нет публичного клона: ${o.clone}`);
  }
  git(o.clone, ['fetch', '--quiet', 'origin', 'main'], 'получение публичного main');
  const body = git(o.clone, ['log', 'origin/main', '-1', '--format=%B']);
  const m = /^Private-Source-SHA:\s*([0-9a-f]{40})\s*$/m.exec(body);
  const pub = m ? m[1] : '';
  if (!got || !pub || got !== pub) {
    fail(`коммит BUILD_INFO '${got || 'нет'}' не равен Private-Source-SHA публичного HEAD '${pub || 'нет'}' — релиз не выпускать`);
  }
  return [`RELEASE-MATCHES=${got}`];
}

module.exports = { publish, checkRelease, ciVerdict, finalMessage, releaseZipCommit, mirror };
