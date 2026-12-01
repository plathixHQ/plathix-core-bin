'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detect } = require('./lib/plugin-context');
const { stageTrackedTree, removeTestFiles, removeSourceOnlyFiles } = require('./lib/stage-tree');
const { run: exec } = require('./lib/run');

const STEPS = {};

const fail = (message) => {
  throw new Error(`BUILD BLOCKED: ${message}`);
};

const readJson = (file, what) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fail(`${what} не прочитан: ${file}`);
  }
};

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

const fill = (template, vars) => template.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : fail(`в шаблоне неизвестная переменная {${k}}`)));

/** Первая версия `X.Y.Z` из заголовка главного файла каталога; пусто — заголовка нет. */
function baseVersion(dir) {
  const ctx = detect(dir, dir);
  const head = fs.readFileSync(path.join(dir, ctx.mainFile), 'utf8');
  const m = /^ \* Version:[ \t]*([0-9]+\.[0-9]+\.[0-9]+)/m.exec(head);
  return m ? m[1] : fail(`в ${ctx.mainFile} не найдена версия X.Y.Z`);
}

const bin = (name) => path.join(__dirname, '..', 'bin', `${name}.js`);

function node(script, args, opts = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', ...opts });
  return r.status === null ? 1 : r.status;
}

/** Шаги производства: каждый получает контекст сборки `c` и выполняет одно действие над stage. */
STEPS['build-assets'] = (c) => {
  const r = exec(process.execPath, [bin('build-assets'), c.root], { cwd: c.root, env: { PLX_ASSETS_FORCE_BUILD: '1' } });
  fs.writeFileSync(path.join(c.stageRoot, 'build.log'), r.output);
  if (r.code !== 0) {
    process.stderr.write(`build-assets failed — log below:\n${r.output}\n`);
    fail('build-assets failed');
  }
};

STEPS.stage = (c) => {
  const excludes = [...(c.build.excludes || []), ...c.zip.dev_only_dirs.map((d) => `${d}/*`)];
  stageTrackedTree(c.root, c.stageDir, { deleteMode: true, excludes });
};

STEPS['strip-tests'] = (c) => removeTestFiles(c.stageDir);

STEPS['strip-source-only'] = (c) => removeSourceOnlyFiles(c.stageDir);

STEPS['generated-assets'] = (c) => {
  for (const sub of ['css', 'js']) {
    const from = path.join(c.root, 'assets', sub);
    if (!fs.existsSync(from) || fs.readdirSync(from).length === 0) {
      fail(`${from} is missing or empty — run build-assets first.`);
    }
    fs.rmSync(path.join(c.stageDir, 'assets', sub), { recursive: true, force: true });
    fs.cpSync(from, path.join(c.stageDir, 'assets', sub), { recursive: true, preserveTimestamps: true });
  }
};

STEPS['strip-comments'] = (c) => {
  const code = node(bin('strip-comments'), [c.stageDir, `--autoload=${path.join(c.root, 'vendor/autoload.php')}`]);
  if (code !== 0) {
    fail('comment strip failed.');
  }
};

STEPS['purge-roles'] = (c) => {
  for (const rel of c.zip.build_only_paths) {
    fs.rmSync(path.join(c.stageDir, rel), { recursive: true, force: true });
  }
};

STEPS['stamp-version'] = (c) => {
  const code = node(bin('bump-version'), [c.stageDir, c.baseVersion, `--profile=${c.root}`]);
  if (code !== 0) {
    fail('version stamp failed.');
  }
};

STEPS['normalize-permissions'] = (c) => {
  const walk = (dir) => {
    fs.chmodSync(dir, 0o755);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(f);
      } else if (e.isFile()) {
        fs.chmodSync(f, 0o644);
      }
    }
  };
  walk(c.stageDir);
};

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Шлюзы проверок: команды продукта (`vendor/bin/<имя>`), подстановки `{repo}`, `{zip}`, `{stage}`, `{version}`. */
function runGates(c, zip, unpacked) {
  for (const gate of c.build.verify || []) {
    const [name, ...rest] = gate;
    const command = path.join(c.root, 'vendor/bin', name);
    if (!fs.existsSync(command)) {
      fail(`the verification command ${name} is not installed (${command}) — the artifact cannot be considered verified.`);
    }
    const args = rest.map((a) => fill(a, { repo: c.root, zip, stage: unpacked, version: c.baseVersion }));
    const r = exec(command, args, { cwd: c.root });
    if (r.code !== 0) {
      process.stderr.write(r.output);
      fail(`the verification ${name} failed (rc=${r.code}).`);
    }
  }
}

function pipeline(root, kind) {
  const build = readJson(path.join(root, 'bin/build-profile.json'), 'профиль сборки');
  const zip = readJson(path.join(root, 'bin/zip-profile.json'), 'профиль состава');
  for (const key of ['dev_only_dirs', 'build_only_paths']) {
    zip[key] = Array.isArray(zip[key]) ? zip[key] : [];
  }
  const base = baseVersion(path.resolve(root, build.base_version_from || '.'));
  const now = new Date();
  const stampValue = stamp(now);
  const vars = { kind, build_version: `${base}.${stampValue}`, base_version: base, stamp: stampValue, test_suffix: kind === 'test' ? '-test' : '' };
  const out = path.join(root, 'builds', fill(build.name, vars));
  const latest = path.join(root, fill(build.latest, vars));

  fs.mkdirSync(path.join(root, 'builds'), { recursive: true });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${build.stage_prefix}.`));
  const stageDir = path.join(stageRoot, build.top_dir);
  fs.mkdirSync(stageDir);
  const c = { root, build, zip, stageRoot, stageDir, baseVersion: base, kind };
  let ok = false;
  try {
    for (const name of build.steps) {
      if (!STEPS[name]) {
        fail(`неизвестный шаг сборки: ${name}`);
      }
      STEPS[name](c);
    }
    if (!fs.existsSync(stageDir) || fs.readdirSync(stageDir).length === 0) {
      fail(`stage dir is missing or empty (${stageDir}) at step assemble — the artifact cannot be considered verified.`);
    }
    const candidate = path.join(stageRoot, 'archive-candidate.zip');
    const z = spawnSync('zip', ['-rq', candidate, build.top_dir], { cwd: stageRoot });
    if (z.status !== 0) {
      fail('the archive candidate could not be created.');
    }
    const verifyRoot = path.join(stageRoot, 'verify');
    fs.mkdirSync(verifyRoot);
    if (spawnSync('unzip', ['-q', candidate, '-d', verifyRoot]).status !== 0) {
      fail('the archive candidate cannot be unpacked — it is not a valid ZIP.');
    }
    runGates(c, candidate, path.join(verifyRoot, build.top_dir));
    const sealed = sha256(candidate);
    if (fs.lstatSync(out, { throwIfNoEntry: false }) !== undefined) {
      fail(`${out} already exists — an artifact name is unique per build and is never overwritten.`);
    }
    if (fs.existsSync(latest) && fs.statSync(latest).isDirectory()) {
      fail(`${latest} is a directory — the alias cannot be published over it; builds/ is unchanged.`);
    }
    publish(candidate, out, sealed);
    try {
      publish(candidate, latest, sealed);
    } catch (e) {
      fs.rmSync(out, { force: true });
      fail(`could not replace the alias ${latest} — the artifact was withdrawn from builds/.`);
    }
    ok = true;
    return { out, latest, base, stamp: stampValue, buildVersion: vars.build_version, sha: sealed };
  } finally {
    if (ok) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    } else {
      process.stdout.write(`STAGE=${stageRoot}\n`);
    }
  }
}

/** Публикация файла атомарным переименованием из соседнего временного; хэш сверяется до замены. */
function publish(src, dest, expected) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.publish.${process.pid}`;
  fs.copyFileSync(src, tmp);
  if (sha256(tmp) !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${src} did not match the expected sha256 — ${dest} left untouched`);
  }
  fs.renameSync(tmp, dest);
}

/**
 * `build-zip <корень репозитория> [test|release]`: собирает ZIP по профилям продукта `bin/build-profile.json` (шаги,
 * имя, псевдоним `latest`, исключения, команды проверок) и `bin/zip-profile.json` (роли). Проверки Z1 — команды
 * `vendor/bin/*` продукта, их список в профиле. Выход: 0 — собрано и доставлено в `builds/`; 1 — сбой сборки или проверки
 * (путь stage печатается как `STAGE=`); 2 — аргументы.
 */
function run(argv, out, err) {
  const [rootArg, kindArg = 'test'] = argv;
  if (!rootArg || !['test', 'release'].includes(kindArg) || argv.length > 2) {
    err.write('Usage: build-zip <корень репозитория> [test|release]\n');
    return 2;
  }
  try {
    const r = pipeline(path.resolve(rootArg), kindArg);
    out.write(`OUT=${r.out}\nLATEST=${r.latest}\nPLUGIN_VERSION=${r.base}\nSTAMP=${r.stamp}\nBUILD_VERSION=${r.buildVersion}\nSHA256=${r.sha}\n`);
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

module.exports = { run, STEPS };
