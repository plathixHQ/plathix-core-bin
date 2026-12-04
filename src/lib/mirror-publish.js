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
    fail(`${what || `git ${args.join(' ')}`} failed: ${r.stderr.trim()}`);
  }
  return r.stdout.trim();
}

/** Only a clean `main` matching `origin/main` is published; returns the commit. */
function assertCleanMain(repo) {
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    fail(`current branch is '${branch}', not 'main' — only main is published`);
  }
  if (git(repo, ['status', '--porcelain', '-uno']) !== '') {
    fail('working tree does not match HEAD — commit first');
  }
  git(repo, ['fetch', '--quiet', 'origin', 'main'], 'fetching origin/main');
  const local = git(repo, ['rev-parse', 'HEAD']);
  const remote = git(repo, ['rev-parse', 'origin/main']);
  if (local !== remote) {
    fail(`local main (${local}) does not match origin/main (${remote})`);
  }
  return local;
}

/** The repository's `owner/name` from the `origin` URL (the private repository name is not recorded in the data). */
function originSlug(repo) {
  // Configured URL, without expanding insteadOf: the repository name is what is recorded, not where git actually connects.
  const url = git(repo, ['config', '--get', 'remote.origin.url']);
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? m[1] : null;
}

/**
 * Commit status for the `main-guard` context (GitHub combined status API via `gh`) — the same guard that protects
 * writes to `main` (`.github/workflows/main-guard.yml`, `bin/main-guard.py`), not a specific workflow run: the name and
 * structure of the CI workflow change (issue sybered/plathix#1716 replaced `push`+`CI` with PR merges), while the status
 * context the guard marks the `main` tip with is a contract, not an implementation detail. PASS — `state: success`; otherwise, the reason.
 * `PLX_PUBLISH_SKIP_CI_GATE=1` — explicit bypass, recorded in the log.
 */
function ciVerdict(repo, commit) {
  const slug = originSlug(repo);
  if (!slug) {
    return { ok: false, reason: 'origin URL is not a GitHub repository; CI status is unavailable' };
  }
  const r = sh('gh', ['api', `repos/${slug}/commits/${commit}/status`]);
  let data;
  try {
    data = r.code === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    data = null;
  }
  if (!data || !Array.isArray(data.statuses)) {
    return { ok: false, reason: `CI status was not obtained (gh rc=${r.code})` };
  }
  const guard = data.statuses.find((s) => s.context === 'main-guard');
  if (!guard) {
    return { ok: false, reason: 'no main-guard status exists for this commit' };
  }
  if (guard.state === 'success') {
    return { ok: true, reason: `main-guard success ${guard.target_url || ''}`.trim() };
  }
  if (guard.state === 'pending') {
    return { ok: false, reason: `main-guard is not finished yet ${guard.target_url || ''}`.trim() };
  }
  return { ok: false, reason: `main-guard is not success: ${guard.state} ${guard.target_url || ''}`.trim() };
}

/**
 * Public commit message: the title says what changed (not empty and not `Update: …`); the text passes the rules
 * (`check-tree-sweep` over a one-file tree — forbidden names and patterns — caller-provided data). Returns the final
 * text with the `Private-Source-SHA` trailer.
 */
function finalMessage(repo, file, rules, commit) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (text.trim() === '') {
    fail(`public commit message is empty or missing: ${file}`);
  }
  const title = text.split('\n', 1)[0];
  if (title.trim() === '' || title.startsWith('Update:')) {
    fail(`commit title must say what changed, not be “Update: …” (current: '${title}')`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plx-publish-message-'));
  try {
    const tree = path.join(dir, 'message');
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, 'message.txt'), text);
    const { command, candidates } = findGate(repo, 'check-tree-sweep');
    if (command === undefined) {
      fail(`check-tree-sweep check is not installed (${candidates.join(', ')})`);
    }
    const r = sh(command, [tree, rules]);
    if (r.code !== 0) {
      process.stderr.write(r.stdout + r.stderr);
      fail(r.code === 1 ? 'public commit message did not pass the rules' : `message check failed to run (rc=${r.code})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return `${text.replace(/\n*$/, '')}\n\nPrivate-Source-SHA: ${commit}\n`;
}

/** The commit from which the release ZIP was built (`<top directory>/BUILD_INFO`, `dirty=false`). */
function releaseZipCommit(zip, topDir) {
  if (!fs.existsSync(zip)) {
    fail(`release ZIP is missing: ${zip}`);
  }
  const r = sh('unzip', ['-p', zip, `${topDir}/BUILD_INFO`]);
  if (r.code !== 0 || r.stdout === '') {
    fail(`${zip} does not contain ${topDir}/BUILD_INFO`);
  }
  if (!/^dirty=false$/m.test(r.stdout)) {
    fail(`BUILD_INFO in ${zip} is not dirty=false — ZIP does not correspond to any commit`);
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

/** The clone becomes identical to the snapshot, including deletions (a snapshot, not an accumulation). */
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
 * Snapshot publication: prerequisites (clean main = origin/main, snapshot of this commit, CI, message, release ZIP) — then,
 * if not `dryRun`, the public repository clone becomes identical to the snapshot, followed by a commit with a trailer and a
 * push verified to have reached its destination. Returns report lines.
 */
function publish(o, log) {
  const commit = assertCleanMain(o.repo);
  const staged = fs.existsSync(`${o.stage}.commit`) ? fs.readFileSync(`${o.stage}.commit`, 'utf8').trim() : '';
  if (staged !== commit) {
    fail(`snapshot was built from '${staged || 'unknown'}', but '${commit}' is being published — rebuild the snapshot`);
  }
  const ci = ciVerdict(o.repo, commit);
  if (ci.ok) {
    log(`CI: ${ci.reason}`);
  } else if (process.env.PLX_PUBLISH_SKIP_CI_GATE === '1') {
    log(`CI: check BYPASSED (PLX_PUBLISH_SKIP_CI_GATE=1): ${ci.reason}`);
  } else if (o.dryRun) {
    log(`CI: publication would be stopped — ${ci.reason}`);
  } else {
    fail(`CI — ${ci.reason} (commit ${commit}); explicit bypass: PLX_PUBLISH_SKIP_CI_GATE=1`);
  }
  const message = finalMessage(o.repo, o.message, o.messageRules, commit);
  if (o.releaseZip) {
    const got = releaseZipCommit(o.releaseZip, o.topDir);
    if (got !== commit) {
      fail(`release ZIP was built from '${got || 'unknown'}', while the snapshot is from '${commit}'`);
    }
    log(`release ZIP was built from the published commit ${commit}`);
  }
  if (o.dryRun) {
    return [`DRY-RUN=${commit}`];
  }
  if (!fs.existsSync(path.join(o.clone, '.git'))) {
    fs.mkdirSync(path.dirname(o.clone), { recursive: true });
    const r = sh('git', ['clone', '--quiet', o.publicUrl, o.clone]);
    if (r.code !== 0) {
      fail(`public repository clone was not obtained: ${r.stderr.trim()}`);
    }
  }
  git(o.clone, ['checkout', '--quiet', 'main'], 'switching to main of the public clone');
  git(o.clone, ['pull', '--quiet', '--ff-only', 'origin', 'main'], 'updating public main');
  mirror(o.stage, o.clone);
  if (git(o.clone, ['status', '--porcelain']) === '') {
    return [`NO-CHANGES=${commit}`];
  }
  git(o.clone, ['add', '-A']);
  const msgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plx-publish-commit-')), 'message.txt');
  fs.writeFileSync(msgFile, message);
  git(o.clone, ['-c', `user.name=${o.committer.name}`, '-c', `user.email=${o.committer.email}`, 'commit', '--quiet', '-F', msgFile], 'committing the public snapshot');
  fs.rmSync(path.dirname(msgFile), { recursive: true, force: true });
  git(o.clone, ['push', '--quiet', 'origin', 'main'], 'pushing to the public repository');
  const head = git(o.clone, ['rev-parse', 'HEAD']);
  const remote = git(o.clone, ['ls-remote', 'origin', 'refs/heads/main']).split('\t')[0];
  if (head !== remote) {
    fail(`push did not reach its destination: local HEAD ${head}, public main ${remote} — repeat publication`);
  }
  return [`PUBLISHED=${head}`, `SOURCE=${commit}`];
}

/** A release is made only from the commit currently on public main (`Private-Source-SHA` of its HEAD). */
function checkRelease(o) {
  const got = releaseZipCommit(o.releaseZip, o.topDir);
  if (!fs.existsSync(path.join(o.clone, '.git'))) {
    fail(`public clone is missing: ${o.clone}`);
  }
  git(o.clone, ['fetch', '--quiet', 'origin', 'main'], 'fetching public main');
  const body = git(o.clone, ['log', 'origin/main', '-1', '--format=%B']);
  const m = /^Private-Source-SHA:\s*([0-9a-f]{40})\s*$/m.exec(body);
  const pub = m ? m[1] : '';
  if (!got || !pub || got !== pub) {
    fail(`BUILD_INFO commit '${got || 'missing'}' does not equal the Private-Source-SHA of public HEAD '${pub || 'missing'}' — do not release`);
  }
  return [`RELEASE-MATCHES=${got}`];
}

module.exports = { publish, checkRelease, ciVerdict, finalMessage, releaseZipCommit, mirror };
