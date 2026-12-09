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
    fail(`git ${args.join(' ')} failed: ${(r.stderr || '').toString().trim()}`);
  }
  return r.stdout;
};

/**
 * Product publication profile (contains no product-specific data or terms in the code):
 *   snapshot_paths — what is published (top-level or nested files and directories, such as `docs/user`);
 *   never          — { "<top-level entry>": "<reason>" } — what is never published;
 *   exclude_paths  — paths inside snapshot_paths that remain included (such as `tests/stand`);
 *   as_is_globs    — tests alongside source files that are published as written (a mask with `/` matches by path, otherwise by name);
 *   tests_dir      — test directory published as written (default `tests`);
 *   as_is_roots    — where to look for tests alongside source files;
 *   bin_roots      — product data in `bin/` needed by the public build; bin_never — `bin/` files named by manifests,
 *                    but needed only by the private side;
 *   generated      — { "<path in snapshot>": "<source in repository root>" };
 *   purge          — what is removed from the snapshot in any case;
 *   public_url     — public repository address; committer — { name, email } for the publishing commit (needed for publish);
 *   sweep_keep     — { "<path in snapshot>": [ "<line as published>", … ] } — line-level opt-out for files without comments
 *                    (JSON data): pairs are added to the allowlist; a line absent from the file is rejected.
 */
function readProfile(file) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fail(`publication profile could not be read: ${file}`);
  }
  const list = (k, def = []) => {
    const v = p[k] ?? def;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) {
      fail(`publication profile: ${k} — list of non-empty strings`);
    }
    return v;
  };
  const map = (k) => {
    const v = p[k] ?? {};
    if (typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string' || x === '')) {
      fail(`publication profile: ${k} — string-valued object`);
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
    fail('publication profile: sweep_keep — object mapping paths to lists of strings');
  }
  if (profile.snapshotPaths.length === 0) {
    fail('publication profile: snapshot_paths is empty — nothing to publish');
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

/** File names on lines that are not entirely comments (like the original `code_file_tokens`). */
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

/** Removes `# sweep:keep` markers from `.sh`/`.php`/`.js` and writes allowed “path<TAB>line as published” pairs. */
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
    fail('working tree does not match HEAD — snapshots are made only from a clean commit');
  }
  const commit = git(root, ['rev-parse', 'HEAD']).toString().trim();
  const tracked = git(root, ['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
  if (tracked.length === 0) {
    fail('the repository has no files tracked by git');
  }

  const heads = new Set(tracked.map((f) => f.split('/', 1)[0]));
  const declared = new Set(profile.snapshotPaths.map((p) => p.split('/', 1)[0]));
  const unclassified = [...heads].filter((h) => !declared.has(h) && !Object.hasOwn(profile.never, h)).sort();
  if (unclassified.length) {
    fail(`top-level entries are in neither snapshot_paths nor never: ${unclassified.join(' ')} — decide for each whether it is published or retained with a reason`);
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const asIs = (f) => isAsIs(f, profile.asIsGlobs);
  for (const p of profile.snapshotPaths) {
    const files = tracked.filter((f) => under(f, p));
    if (files.length === 0) {
      fail(`declared in snapshot_paths but absent from the repository: ${p}`);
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
  for (const manifest of ['package.json', 'composer.json', 'Makefile']) {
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
      fail(`file needed by the public build is missing: bin/${rel}`);
    }
    copy(src, path.join(stageDir, 'bin', rel));
  }
  // Closure: names of existing bin/ files on non-comment lines of published scripts, until no new ones appear.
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
      fail(`generated file source is missing: ${src}`);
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
      fail(`sweep_keep: ${rel} does not contain lines ${stale.map((x) => JSON.stringify(x)).join(', ')} — the permission is stale; remove it from the profile`);
    }
    fs.appendFileSync(allowFile, keep.map((line) => `${rel}\t${line}\n`).join(''));
    allowed += keep.length;
  }
  // Internal-reference tags are stripped after removing markers (otherwise the stripper would consume the marker itself) and before “as-is” tests.
  const stripped = stripRules ? stripInternalRefs(stageDir, stripRules) : 0;

  // Tests are published as written — after all tree modifications.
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
 * Checks the completed snapshot — `core-tests` commands (profile-defined composition, template classes with line-level opt-out). All are run;
 * check output is passed through to stderr. Returns the number of failures and the number not run.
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
      err.write(`BLOCKED: check ${name} is not installed (${candidates.join(', ')}) — the snapshot cannot be considered verified.\n`);
      broken += 1;
      continue;
    }
    const r = spawnSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    err.write(`${r.stdout || ''}${r.stderr || ''}`);
    if (r.status === 1) {
      red += 1;
    } else if (r.status !== 0) {
      err.write(`BLOCKED: check ${name} failed to run (code ${r.status ?? r.signal}).\n`);
      broken += 1;
    }
  }
  return { red, broken };
}

/**
 * `publish-snapshot stage <repository> <snapshot directory> [--profile=<file>] [--allowlist=<file>]`: builds a cleaned snapshot
 * of the repository for a public mirror according to the publication profile (default `<repository>/bin/publish-profile.json`); pairs
 * of “path<TAB>line” from removed `sweep:keep` markers are written to `--allowlist` (by default next to the snapshot). stdout report:
 * `STAGE=`, `ALLOWLIST=`, `COMMIT=`, `FILES=`, `STRIPPED=`. `--strip-rules` — rules for stripping internal-reference tags
 * (`lib/internal-refs.js`); without them, tags are left untouched. Exit: 0 — snapshot built; 1 — rejected (BLOCKED and reason); 2 — invalid arguments.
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
  const usage = 'Usage: publish-snapshot stage <repository> <snapshot directory> [--profile=<file>] [--allowlist=<file>] [--strip-rules=<file>]\n'
    + '       publish-snapshot check <repository> <snapshot directory> --sweep-rules=<file> [--profile=<file>] [--allowlist=<file>]\n'
    + '       publish-snapshot publish <repository> <snapshot directory> --message=<file> --message-rules=<file> [--release-zip=<zip>] [--clone=<directory>] [--dry-run] [--profile=<file>]\n'
    + '       publish-snapshot check-release <repository> <zip> [--clone=<directory>] [--profile=<file>]\n';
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
      err.write(`BLOCKED: snapshot checks failed (failures: ${red}, not run: ${broken}) — publication stopped.\n`);
      return 1;
    }
    out.write(`CHECKED=${stageDir}\n`);
    return 0;
  }
  if (plain[0] === 'publish' || plain[0] === 'check-release') {
    try {
      const profile = readProfile(profileFile);
      if (!profile.publicUrl || !profile.committer) {
        fail('publication profile: public_url and committer { name, email } are required for publication');
      }
      // The ZIP top-level directory matters only when a release ZIP is checked; a package without a build profile publishes without one.
      const needsZip = plain[0] === 'check-release' || Boolean(opts['release-zip']);
      let build = {};
      if (needsZip) {
        try {
          build = JSON.parse(fs.readFileSync(path.join(root, 'bin/build-profile.json'), 'utf8'));
        } catch {
          fail('bin/build-profile.json could not be read — the ZIP top-level directory is unknown');
        }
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
        throw new Error(`BLOCKED: stripping rules could not be read: ${opts['strip-rules']}`);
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
