'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { which } = require('./lib/run');

const KEYS = ['free', 'pro'];
const TOKEN_URL = /x-access-token:[^@]*@/g;
const JOB_LINE = /^\[[^/]*\/([^\]]+)\][^A-Za-z]*Job (succeeded|failed).*/;
const GIT_ID = ['-c', 'user.name=ci-status', '-c', 'user.email=ci-status@users.noreply.github.com'];

/** A run could not be carried out (not a "red CI"): exit 2. */
class Broken extends Error {}

function mask(text) {
  return text.replace(TOKEN_URL, 'x-access-token:***@');
}

function stamp(date, utc) {
  const p = (n) => String(n).padStart(2, '0');
  return utc
    ? `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}`
    : `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** An executable given by name (searched in PATH) or by path. */
function resolveExecutable(command) {
  if (command.includes('/')) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return fs.statSync(command).isFile() ? command : null;
    } catch {
      return null;
    }
  }
  return which(command);
}

/** One full run of one repository. Everything that names a repository or a remote comes from the environment: nothing is guessed. */
class Run {
  constructor(key, env, out, err) {
    this.key = key;
    this.env = env;
    this.out = out;
    this.err = err;
    this.repo = env[`CI_FULL_RUN_REPO_${key.toUpperCase()}`] || '';
    this.act = env.CI_FULL_RUN_ACT || 'act';
    this.workflow = env.CI_FULL_RUN_WORKFLOW || '.github/workflows/ci.yml';
    this.report = env.CI_FULL_RUN_REPORT || key;
    this.statusRemote = env.CI_STATUS_REMOTE || '';
    this.statusBranch = env.CI_STATUS_BRANCH || 'ci-status';
    this.statusKey = env.CI_STATUS_KEY || path.join(os.homedir(), '.ssh', 'ci-status');
    let url = env.CI_FULL_RUN_SOURCE_URL || (this.repo === '' ? '' : `https://github.com/${this.repo}.git`);
    const token = env.CI_FULL_RUN_SOURCE_TOKEN || '';
    if (token !== '' && url.startsWith('https://')) {
      url = `https://x-access-token:${token}@${url.slice('https://'.length)}`;
    }
    this.sourceUrl = url;
  }

  log(message) {
    this.out.write(`[${stamp(new Date(), false)}] [ci-full-run:${this.key}] ${message}\n`);
  }

  die(message) {
    this.log(`ERROR: ${message}`);
    throw new Broken(message);
  }

  git(args, { cwd, env } = {}) {
    const r = spawnSync('git', args, { cwd, env: env || this.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  run() {
    if (this.sourceUrl === '') {
      this.die(`no source: set CI_FULL_RUN_REPO_${this.key.toUpperCase()} (owner/name) or CI_FULL_RUN_SOURCE_URL`);
    }
    if (this.statusRemote === '') {
      this.die('CI_STATUS_REMOTE is not set (the repository that receives the reports)');
    }
    if (which('git') === null) {
      this.die('git not found');
    }
    const actPath = resolveExecutable(this.act);
    if (actPath === null) {
      this.die(`act not found (${this.act})`);
    }
    const work = fs.mkdtempSync(path.join(this.env.TMPDIR || os.tmpdir(), 'ci-full-run.'));
    try {
      return this.withWork(work, actPath);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  withWork(work, actPath) {
    this.log(`cloning a fresh main of ${this.repo || 'the source'}`);
    const src = path.join(work, 'src');
    const cloned = this.git(['clone', '-q', '--depth', '1', '--branch', 'main', this.sourceUrl, src]);
    if (cloned.code !== 0) {
      this.err.write(`${mask(cloned.stderr)}\n`);
      this.die('could not clone main');
    }
    const sha = this.git(['-C', src, 'rev-parse', 'HEAD']).stdout.trim();
    if (!fs.existsSync(path.join(src, this.workflow))) {
      this.die(`the clone has no ${this.workflow}`);
    }

    this.log(`act: ${this.workflow} as a whole, main ${sha.slice(0, 12)}`);
    const actLog = path.join(work, 'act.log');
    const extra = (this.env.CI_FULL_RUN_ACT_ARGS || '').split(/\s+/).filter((a) => a !== '');
    const fd = fs.openSync(actLog, 'w');
    let actRc;
    try {
      const r = spawnSync(actPath, ['workflow_dispatch', '-W', this.workflow, ...extra], { cwd: src, stdio: ['ignore', fd, fd], env: this.env });
      actRc = r.status === null ? 1 : r.status;
    } finally {
      fs.closeSync(fd);
    }
    this.log(`act rc=${actRc}`);

    // The report is written by a separate clone of the status branch. One file per repository: <report>.md.
    const gitEnv = { ...this.env, GIT_SSH_COMMAND: `ssh -i ${this.statusKey} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new` };
    const status = path.join(work, 'status');
    const branch = this.statusBranch;
    const listed = this.git(['ls-remote', '--exit-code', '--heads', this.statusRemote, branch], { env: gitEnv });
    if (listed.code === 0) {
      if (this.git(['clone', '-q', '--depth', '1', '--branch', branch, this.statusRemote, status], { env: gitEnv }).code !== 0) {
        this.die(`could not clone ${branch}`);
      }
    } else {
      fs.mkdirSync(status, { recursive: true });
      this.git(['init', '-q'], { cwd: status });
      this.git(['checkout', '-q', '-b', branch], { cwd: status });
      this.git(['remote', 'add', 'origin', this.statusRemote], { cwd: status });
    }
    const reportName = `${this.report}.md`;
    const reportPath = path.join(status, reportName);

    if (actRc === 0) {
      if (fs.existsSync(reportPath)) {
        this.git(['rm', '-q', reportName], { cwd: status });
        if (this.git([...GIT_ID, 'commit', '-q', '-m', `ci-status: ${this.report} green on ${sha.slice(0, 12)}`], { cwd: status }).code !== 0) {
          this.die('commit');
        }
        if (this.git(['push', '-q', 'origin', branch], { cwd: status, env: gitEnv }).code !== 0) {
          this.die('push of the report (removal)');
        }
        this.log('green: the report is removed');
      } else {
        this.log('green: there was no report');
      }
      return 0;
    }

    const lines = fs.readFileSync(actLog, 'utf8').split(/\r?\n/);
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    const jobs = [...new Set(lines.map((l) => JOB_LINE.exec(l)).filter((m) => m !== null).map((m) => `- ${m[1]}: ${m[2]}`))].sort();
    const body = [`# ${this.repo || this.key}: ${path.basename(this.workflow)} is red (${this.report})`, '', `- main SHA: ${sha}`, `- time: ${stamp(new Date(), true)} UTC`, `- act rc: ${actRc}`];
    if (this.env.CI_FULL_RUN_NOTE) {
      body.push(`- ${this.env.CI_FULL_RUN_NOTE}`);
    }
    body.push('', '## Jobs', ...jobs, '', '## Log tail (last 200 lines)', '```', ...lines.slice(-200).map(mask), '```');
    fs.writeFileSync(reportPath, `${body.join('\n')}\n`);
    this.git(['add', reportName], { cwd: status });
    if (this.git([...GIT_ID, 'commit', '-q', '-m', `ci-status: ${this.report} red on ${sha.slice(0, 12)}`], { cwd: status }).code !== 0) {
      this.die('commit of the report');
    }
    if (this.git(['push', '-q', 'origin', branch], { cwd: status, env: gitEnv }).code !== 0) {
      this.die('push of the report');
    }
    this.log(`red: the report is written to ${branch}/${reportName}`);
    return 1;
  }
}

function one(key, env, out, err) {
  try {
    return new Run(key, env, out, err).run();
  } catch (e) {
    if (e instanceof Broken) {
      return 2;
    }
    throw e;
  }
}

/**
 * `ci-full-run <free|pro> [<free|pro> ...]`: a full run of a repository's ci.yml outside GitHub Actions. A fresh main is cloned, `act` runs the
 * whole workflow (the command does not list jobs or steps); red: a report (jobs, log tail, main SHA) is committed to the status branch; green:
 * that repository's report file is removed. Meant for a host timer. Nothing about a repository or a remote is built in: `CI_FULL_RUN_REPO_FREE`,
 * `CI_FULL_RUN_REPO_PRO` (owner/name) or `CI_FULL_RUN_SOURCE_URL`, and `CI_STATUS_REMOTE` come from the environment.
 * Optional: `CI_FULL_RUN_ACT`, `CI_FULL_RUN_ACT_ARGS`, `CI_FULL_RUN_SOURCE_TOKEN` (never logged), `CI_STATUS_BRANCH` (ci-status),
 * `CI_STATUS_KEY` (~/.ssh/ci-status), `CI_FULL_RUN_WORKFLOW`, `CI_FULL_RUN_REPORT`, `CI_FULL_RUN_NOTE`.
 * One key: 0 — green; 1 — red (the report is written); 2 — the run itself failed (no act or git, no clone, no report). Several keys: a red run
 * does not fail the unit: 0 if no launch is broken, otherwise 2.
 */
function run(argv, out, err, env = process.env) {
  if (argv.length === 0 || argv.some((key) => !KEYS.includes(key))) {
    err.write('usage: ci-full-run <free|pro> [<free|pro> ...]\n');
    return 2;
  }
  if (argv.length === 1) {
    return one(argv[0], env, out, err);
  }
  const codes = argv.map((key) => one(key, env, out, err));
  return codes.some((code) => code > 1) ? 2 : 0;
}

module.exports = { run };
