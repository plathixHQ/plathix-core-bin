'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run: exec, which } = require('./lib/run');

// The qualifier between `Owned by` and the number in archives is not unique (source issue / issue / new issue / no word), and
// `(live)` can also be `(live, open)`. A pattern matching only `source issue` would produce an incomplete index and a false “all found”.
const PATTERN = /Owned by (?:[A-Za-z][A-Za-z ]{0,30}?)?(?:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#|#)([0-9]+) \(live\b/g;

const USAGE = `check-archive-owner-index --repos <path>[,<path>...] [--default-owner-repo <owner/repo>] [--no-github] [--quiet]
  --repos                 repository directories; each must contain spec/_done/ (required)
  --default-owner-repo    repository for references of the form “#N” without an owner
  --no-github             do not request states: index only (offline)
  --quiet                 print only violations and the summary
Exit: 0 — all owners declared live are open (or --no-github); 1 — archive remnants under closed owners; 2 — input error.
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
    // Like `Path.rglob`: do not enter a directory through a symlink, but read a symlink to a file as a file.
    try {
      if (fs.statSync(abs).isFile()) {
        found.push(rel);
      }
    } catch {
      /* broken symlink */
    }
  }
}

/** [{ ownerRepo, number, label, where }] from the repository's `spec/_done/`; hidden directories and files are skipped. */
function scanRepo(repoPath, defaultOwner) {
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new InputError(`repository directory not found: ${repoPath}`);
  }
  const doneDir = path.join(repoPath, 'spec', '_done');
  if (!fs.existsSync(doneDir) || !fs.statSync(doneDir).isDirectory()) {
    throw new InputError(`spec/_done/ missing in repository: ${repoPath}`);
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
          throw new InputError(`reference #${match[2]} has no owner (${rel}:${index + 1}), and --default-owner-repo is not set`);
        }
        found.push({ ownerRepo, number: match[2], label, where: `${rel}:${index + 1}` });
      }
    });
  }
  return found;
}

/** Map “owner/repo#N” → STATE: one GraphQL request per repository (rate limit is shared across the account). */
function fetchStates(owners) {
  const states = new Map();
  for (const orepo of [...new Set(owners.map((o) => o.ownerRepo))].sort()) {
    const [ghOwner, ghName] = [orepo.slice(0, orepo.indexOf('/')), orepo.slice(orepo.indexOf('/') + 1)];
    const numbers = [...new Set(owners.filter((o) => o.ownerRepo === orepo).map((o) => Number(o.number)))].sort((a, b) => a - b);
    const query = `query{repository(owner:"${ghOwner}",name:"${ghName}"){` + numbers.map((n) => ` i${n}:issue(number:${n}){number state}`).join('') + '}}';
    const done = exec('gh', ['api', 'graphql', '-f', `query=${query}`]);
    if (done.code !== 0) {
      throw new InputError(`state request failed for ${orepo}: ${done.output}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(done.output);
    } catch (e) {
      throw new InputError(`could not parse gh response: ${e.message}`);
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
 * `check-archive-owner-index --repos <path>[,...]` (replacement for `check-archive-owner-index.py`): reverse index “archive → owner
 * of a live remnant”. The archive package is immutable, so an `Owned by … #N (live)` entry in `spec/_done/` is not updated when
 * issue #N is closed; the command finds such entries and asks GitHub which declared owners are already closed.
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
        err.write(`✗ ${flag} requires a value\n`);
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
      err.write(`✗ unknown argument: ${flag}\n`);
      return 2;
    }
  }
  if (repos === '') {
    err.write('✗ --repos is required\n' + USAGE);
    return 2;
  }
  if (useGithub && (which('gh') === null || exec('gh', ['--version']).code !== 0)) {
    err.write('✗ gh (GitHub CLI) is required to check states; use --no-github\n');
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
    err.write('✗ no repositories scanned (--repos empty?)\n');
    return 2;
  }
  if (!quiet) {
    out.write(`archive reverse index: ${index.length} references, repositories scanned: ${scanned}\n`);
  }
  if (index.length === 0) {
    out.write('archive reverse index OK — no references to a live owner found\n');
    return 0;
  }
  const seen = new Map();
  for (const item of index) {
    seen.set(`${item.ownerRepo}#${item.number}`, { ownerRepo: item.ownerRepo, number: item.number });
  }
  const owners = [...seen.values()].sort((a, b) => (a.ownerRepo === b.ownerRepo ? (a.number < b.number ? -1 : a.number > b.number ? 1 : 0) : a.ownerRepo < b.ownerRepo ? -1 : 1));
  const refsOf = (o) => index.filter((i) => i.ownerRepo === o.ownerRepo && i.number === o.number);
  if (!quiet) {
    out.write(`unique declared owners: ${owners.length}\n`);
  }
  if (!useGithub) {
    if (!quiet) {
      for (const o of owners) {
        out.write(`  ${o.ownerRepo}#${o.number}  state=unknown(--no-github)  refs=${refsOf(o).length}\n`);
      }
    }
    out.write('reverse index built (--no-github): owner states were not checked\n');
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
      violations.push(`${s.ownerRepo}#${s.number} CLOSED, archive references: ${refs.length}`);
      refs.forEach((r) => violations.push(`    ${r.label}/${r.where}`));
      violatingRefs += refs.length;
    } else if (!quiet) {
      out.write(`  ${s.ownerRepo}#${s.number}  state=${s.state}  refs=${refs.length}\n`);
    }
  }
  if (violations.length > 0) {
    err.write(`✗ archive remnants under CLOSED owners (${violatingRefs} references):\n${violations.join('\n')}\n`);
    err.write(
      '\nARCHIVE OWNER INDEX FAILED — a closed issue is declared as the live owner of a remnant.\n' +
        'The archive is immutable: editing spec/_done/ is forbidden. For each reference, decide:\n' +
        '  remnant live  → route to an open owner or a new issue (outside the archive);\n' +
        '  delivered     → record the delivering package in the checking package report;\n' +
        '  remnant dead  → record the rationale there as well.\n'
    );
    return 1;
  }
  out.write(`archive reverse index OK — all ${owners.length} declared owners are open (${index.length} references)\n`);
  return 0;
}

module.exports = { run };
