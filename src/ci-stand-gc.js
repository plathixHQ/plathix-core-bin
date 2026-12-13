'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { which } = require('./lib/run');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.tar\.gz)?$/;

/** Reads a non-negative integer from the environment; anything else means the default. */
function envInt(env, name, fallback) {
  const raw = env[name] || '';
  return /^\d+$/.test(raw) ? parseInt(raw, 10) : fallback;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Docker timestamps ("2026-08-27 17:52:46 +0000 UTC", "2026-11-06T10:11:12.123456789Z") to epoch seconds;
 * `null` when the text cannot be parsed. A timestamp without an offset is read as UTC.
 */
function parseTime(text) {
  let value = String(text).trim();
  if (value.endsWith(' UTC')) {
    value = value.slice(0, -4);
  }
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (m === null) {
    return null;
  }
  const fraction = m[3] ? `.${m[3].slice(1, 4).padEnd(3, '0')}` : '';
  let zone = 'Z';
  if (m[4] && m[4] !== 'Z') {
    zone = m[4].includes(':') ? m[4] : `${m[4].slice(0, 3)}:${m[4].slice(3)}`;
  }
  const ms = Date.parse(`${m[1]}T${m[2]}${fraction}${zone}`);
  return Number.isNaN(ms) ? null : ms / 1000;
}

function isDir(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function lines(text) {
  return text.split(/\r?\n/).filter((line) => line !== '');
}

/** One cleanup run. `env` and `now` are injected so a run is reproducible; every destructive call goes through `runDestructive` or `removePath`. */
class Gc {
  constructor(env, out, now = Date.now() / 1000) {
    const slug = env.PLUGIN_SLUG_FOR_GC || '';
    this.out = out;
    this.slug = slug;
    this.now = now;
    this.dryRun = env.DRY_RUN === '1';
    this.buildsDir = env.BUILDS_DIR || 'builds';
    this.keepN = envInt(env, 'KEEP_N', 10);
    this.aliases = slug === 'plathix' ? ['latest-release.zip', 'latest-test.zip'] : [`${slug}-latest.zip`, `${slug}-latest-test.zip`];
    this.workspaceRoot = env.WORKSPACE_ROOT || '';
    this.runnerHome = env.RUNNER_HOME || '/home/gh-runner';
    this.diagDays = envInt(env, 'DIAG_RETENTION_DAYS', 7);
    this.staleUpHours = envInt(env, 'STALE_UP_HOURS', 6);
    this.buildOrphanHours = envInt(env, 'BUILD_ORPHAN_HOURS', 1);
    this.cachePruneHours = envInt(env, 'BUILDER_CACHE_PRUNE_HOURS', 2);
    this.imagePruneHours = envInt(env, 'IMAGE_PRUNE_HOURS', 168);
    this.runsDir = env.WP_ENV_RUNS_DIR || path.join(this.runnerHome, '.wp-env-runs');
    this.snapshotDir = env.CI_WP_CORE_SNAPSHOT_BASE_DIR || '/opt/wp-env-core-cache';
    this.knownRefs = (env.WP_CORE_SNAPSHOT_KNOWN_REFS || '').split(/\s+/).filter((ref) => ref !== '');
    this.dockerSocket = env.DOCKER_SOCKET || '/var/run/docker.sock';
    // An anchored expression, not a substring search: Free and PRO share a host, and `wp-env-plathix-` must not touch `wp-env-plathix-pro-`.
    // `(release-)?` covers release-lane containers, which carry `release` between the slug and the hex. The slugs are NOT merged into one
    // alternation: `^wp-env-plathix(-pro)?-` would match every PRO name, and the Free pass would remove live PRO objects.
    this.anchor = new RegExp(`^wp-env-${escapeRegExp(slug)}-(release-)?[0-9a-f]+-`);
  }

  log(message) {
    const d = new Date();
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    this.out.write(`[${stamp}] [ci-stand-gc] ${message}\n`);
  }

  /** The single control point of destructive commands: in dry-run mode only a "would run" line is logged and the code is 0. */
  runDestructive(...command) {
    if (this.dryRun) {
      this.log(`[dry-run] would run: ${command.join(' ')}`);
      return 0;
    }
    const r = spawnSync(command[0], command.slice(1), { stdio: 'ignore' });
    return r.status === null ? 1 : r.status;
  }

  /** Reads docker state: `{ code, stdout }`. A daemon failure does not abort the cleanup. */
  docker(...args) {
    const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '' };
  }

  names(...args) {
    return lines(this.docker(...args).stdout);
  }

  removePath(target) {
    if (this.dryRun) {
      this.log(`[dry-run] would run: rm -rf -- ${target}`);
      return;
    }
    try {
      if (isDir(target) && !isLink(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      } else {
        fs.unlinkSync(target);
      }
    } catch {
      /* already gone or not removable: the rest of the cleanup goes on */
    }
  }

  // ── builds/ ────────────────────────────────────────────────────────────────────────────────
  gcBuilds() {
    if (!isDir(this.buildsDir)) {
      this.log(`no ${this.buildsDir} dir, skip`);
      return;
    }
    const zips = listDir(this.buildsDir)
      .filter((name) => name.endsWith('.zip') && isFile(path.join(this.buildsDir, name)))
      .map((name) => path.join(this.buildsDir, name))
      .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }));
    zips.sort((a, b) => b.mtime - a.mtime);
    const candidates = zips.map((z) => z.file).filter((file) => !this.aliases.includes(path.basename(file)));
    if (candidates.length <= this.keepN) {
      this.log(`builds/: ${candidates.length} zip(s) (excluding aliases), <= KEEP_N=${this.keepN}, nothing to remove`);
      return;
    }
    const remove = candidates.slice(this.keepN);
    this.log(`builds/: ${candidates.length} zip(s), keeping ${this.keepN} newest, removing ${remove.length}`);
    for (const file of remove) {
      this.log(`removing ${file}`);
      this.removePath(file);
    }
  }

  // ── docker ─────────────────────────────────────────────────────────────────────────────────
  async gcDocker() {
    if (which('docker') === null) {
      this.log('docker not found, skip docker gc');
      return;
    }
    this.removeStopped();
    this.removeStaleUp();
    this.removeBuildOrphans();
    this.pruneImages();
    await this.pruneBuildCache();
    this.removeOrphanedTaggedImages();
  }

  removeStopped() {
    const stopped = this.names('ps', '-a', '--filter', 'status=exited', '--format', '{{.Names}}').filter((name) => this.anchor.test(name));
    if (stopped.length === 0) {
      this.log('no stopped wp-env-* containers');
      return;
    }
    this.log('removing stopped wp-env-* containers:');
    for (const name of stopped) {
      this.log(`  ${name}`);
      this.runDestructive('docker', 'rm', name);
    }
  }

  /**
   * Hanging "Up" orphans: the job was cancelled or failed before `wp-env stop`. Age alone is an unreliable sign (a full e2e run lasts up to
   * about 2 hours), hence the STALE_UP_HOURS = 6 threshold: 3x the margin over the longest known legitimate run.
   */
  removeStaleUp() {
    const limit = this.staleUpHours * 3600;
    const stale = [];
    for (const line of this.names('ps', '--filter', 'status=running', '--format', '{{.Names}}\t{{.CreatedAt}}')) {
      const tab = line.indexOf('\t');
      const name = tab === -1 ? line : line.slice(0, tab);
      const created = tab === -1 ? '' : line.slice(tab + 1);
      if (!this.anchor.test(name)) {
        continue;
      }
      const createdAt = parseTime(created);
      if (createdAt !== null && this.now - createdAt > limit) {
        stale.push(name);
      }
    }
    if (stale.length === 0) {
      this.log('no stale Up wp-env-* containers');
      return;
    }
    this.log(`removing stale Up wp-env-* containers (running longer than ${this.staleUpHours}h, likely orphaned):`);
    for (const name of stale) {
      this.log(`  ${name} (graceful stop, then remove)`);
      // `rm -f` is SIGKILL on a possibly still live process: `stop --time=30` gives a grace period to flush InnoDB/volume state.
      this.runDestructive('docker', 'stop', '--time=30', name);
      this.runDestructive('docker', 'rm', '-f', name);
    }
  }

  /**
   * Orphaned intermediate containers of wp-env image builds. Their names are random, so the selection is by STRUCTURE:
   * status=exited AND Path == /bin/sh AND empty Entrypoint AND Mounts == 1 AND FinishedAt older than the threshold. `Mounts == 1` anchors
   * on the owning mechanism: the official `wordpress` image carries VOLUME /var/www/html, hence one mount on every orphan; hand-built CI
   * image steps (Mounts=0) are not caught. `labels == 0` is deliberately not in the predicate (one more channel of a silent refusal).
   * status=created is not included: it is created by the `compose up --force-recreate` phase. If wp-env leaves the `wordpress` image the
   * rule simply finds nothing (fail-open). The step runs BEFORE the image prune: an orphan container holds its image.
   */
  removeBuildOrphans() {
    const limit = this.buildOrphanHours * 3600;
    const found = [];
    for (const name of this.names('ps', '-a', '--filter', 'status=exited', '--format', '{{.Names}}')) {
      const r = this.docker('inspect', '--format', '{{.Path}}|{{len .Config.Entrypoint}}|{{len .Mounts}}|{{.State.FinishedAt}}', name);
      if (r.code !== 0) {
        continue;
      }
      const parts = r.stdout.trim().split('|');
      if (parts.length !== 4 || parts[0] !== '/bin/sh' || parts[1] !== '0' || parts[2] !== '1') {
        continue;
      }
      const finished = parseTime(parts[3]);
      if (finished === null || !(this.now - finished > limit)) {
        continue;
      }
      found.push({ name, hours: Math.floor((this.now - finished) / 3600) });
    }
    if (found.length === 0) {
      this.log('no orphaned wp-env build-step containers');
      return;
    }
    this.log(`removing ${found.length} orphaned wp-env build-step container(s) (exited, finished longer than ${this.buildOrphanHours}h ago):`);
    for (const { name, hours } of found) {
      // The name alone explains nothing: the age and the selection signature are printed too.
      this.log(`  ${name} (finished ${hours}h ago, build-step signature: Path=/bin/sh, no entrypoint, 1 mount)`);
      this.runDestructive('docker', 'rm', name);
    }
  }

  pruneImages() {
    const listing = this.names('images', '--filter', 'dangling=true', '--filter', 'until=1h', '--format', '{{.ID}} {{.Repository}}');
    const eligible = listing.filter((line) => /wp-env|<none>/.test(line)).map((line) => line.split(' ')[0]);
    if (eligible.length > 0) {
      this.log('pruning dangling images older than 1h (wp-env-related or untagged):');
      for (const image of eligible) {
        this.log(`  ${image}`);
        this.runDestructive('docker', 'rmi', image);
      }
    } else {
      this.log('no eligible dangling images');
    }
    // Rebuilding a CI image under the same tag turns the previous layer into an untagged one regardless of wp-env and age;
    // `prune -f` without `-a` touches only images with neither a tag nor a consumer container, so a live tagged CI image is safe.
    this.log('pruning all dangling (untagged) image layers, including CI-image-rebuild residue:');
    this.runDestructive('docker', 'image', 'prune', '-f');
    // Every image older than IMAGE_PRUNE_HOURS (7 days) that no container uses; CI images are not lost: the registry keeps them.
    this.runDestructive('docker', 'image', 'prune', '-af', '--filter', `until=${this.imagePruneHours}h`);
  }

  /**
   * BuildKit build cache is a separate docker object. It goes through the daemon API (POST /build/prune over the unix socket), not
   * `docker builder prune`: on daemon 29.1.3 the CLI reads an empty legacy store and reports "0B" with gigabytes in `system df`.
   * `all=1` is the analog of `-af`; the 2h age was measured (24h and 12h did not stop the growth).
   */
  async pruneBuildCache() {
    this.log(`pruning ALL build cache older than ${this.cachePruneHours}h:`);
    const query = new URLSearchParams({ all: '1', filters: JSON.stringify({ until: [`${this.cachePruneHours}h`] }) }).toString();
    if (this.dryRun) {
      this.log(`[dry-run] would run: POST /build/prune?${query}`);
      return;
    }
    if (!fs.existsSync(this.dockerSocket)) {
      this.log(`docker socket ${this.dockerSocket} not found, skip build cache prune`);
      return;
    }
    await new Promise((resolve) => {
      // A cache failure must not abort the rest of the cleanup: every outcome resolves.
      const req = http.request({ socketPath: this.dockerSocket, path: `/build/prune?${query}`, method: 'POST' }, (res) => {
        res.resume();
        res.on('end', resolve);
        res.on('error', resolve);
      });
      req.on('error', resolve);
      req.end();
    });
  }

  /**
   * A tagged wp-env-<hash>-* image does not become dangling after its container is removed, and @wordpress/env issues a new hash
   * on every run, so such images only pile up. No age threshold: an image without a single container has already lived its one use case.
   * Comparison is by ID, not repo:tag.
   */
  removeOrphanedTaggedImages() {
    const tagged = new Set();
    for (const line of this.names('images', '--format', '{{.Repository}} {{.ID}}')) {
      const space = line.indexOf(' ');
      const repository = space === -1 ? line : line.slice(0, space);
      const id = space === -1 ? '' : line.slice(space + 1).trim();
      if (this.anchor.test(repository) && id !== '') {
        tagged.add(id.split(/\s+/)[0]);
      }
    }
    if (tagged.size === 0) {
      this.log('no tagged wp-env-* images found');
      return;
    }
    const inUse = new Set();
    for (const image of this.names('ps', '-a', '--format', '{{.Image}}')) {
      const r = this.docker('image', 'inspect', '--format', '{{.Id}}', image);
      if (r.code === 0) {
        for (const line of r.stdout.split(/\r?\n/)) {
          inUse.add(line.trim().replace(/^sha256:/, '').slice(0, 12));
        }
      }
    }
    const orphaned = [...tagged].filter((image) => !inUse.has(image)).sort();
    if (orphaned.length === 0) {
      this.log('no orphaned tagged wp-env-* images');
      return;
    }
    this.log(`removing ${orphaned.length} orphaned tagged wp-env-* image(s) with no attached container:`);
    for (const image of orphaned) {
      this.log(`  ${image}`);
      this.runDestructive('docker', 'rmi', image);
    }
  }

  // ── runner directories ─────────────────────────────────────────────────────────────────────
  discoverWorkspaceRoots() {
    if (this.workspaceRoot !== '') {
      return [this.workspaceRoot];
    }
    return listDir(this.runnerHome)
      .sort()
      .filter((name) => name.startsWith('actions-runner-') && isDir(path.join(this.runnerHome, name)))
      .map((name) => path.join(this.runnerHome, name, '_work'));
  }

  /** Every entry of depth 1..maxDepth (like `find -mindepth 1 -maxdepth N`); symlinks are not followed. */
  findEntries(root, maxDepth) {
    const entries = [];
    const walk = (dir, depth) => {
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        const full = path.join(dir, item.name);
        entries.push(full);
        if (item.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1);
        }
      }
    };
    walk(root, 1);
    return entries;
  }

  /** `find -mmin +N`: the age in whole minutes is strictly greater than N. */
  olderThanMinutes(target, minutes) {
    try {
      return Math.trunc((this.now - fs.lstatSync(target).mtimeMs / 1000) / 60) > minutes;
    } catch {
      return false;
    }
  }

  /**
   * actions/checkout unpacks the archive into a temporary UUID subfolder (and a paired <UUID>.tar.gz); cancel-in-progress in the middle of
   * unpacking leaves a remnant. The next checkout of the same branch erases it, so the sweep matters only after a long pause. The anchored
   * UUID expression does not match meaningful names (plathix-pro, plathix, _temp, _actions, _tool).
   */
  gcWorkspaceTemp(root) {
    if (!isDir(root)) {
      this.log(`no ${root} dir, skip workspace temp gc`);
      return;
    }
    const found = this.findEntries(root, 4).filter((file) => UUID_RE.test(path.basename(file)) && this.olderThanMinutes(file, 60));
    if (found.length === 0) {
      this.log(`no orphaned checkout temp artifacts found in ${root}`);
      return;
    }
    this.log(`removing ${found.length} orphaned checkout temp artifact(s) in ${root} (older than 1h):`);
    for (const file of found) {
      this.log(`  ${file}`);
      this.removePath(file);
    }
  }

  /** _diag/ holds the diagnostic logs of the runner process itself, the directory next to _work/. */
  gcDiagLogs(root) {
    const diag = `${root.endsWith('/_work') ? root.slice(0, -'/_work'.length) : root}/_diag`;
    if (!isDir(diag)) {
      return;
    }
    const old = listDir(diag)
      .sort()
      .map((name) => path.join(diag, name))
      .filter((file) => file.endsWith('.log') && isFile(file) && Math.trunc((this.now - fs.statSync(file).mtimeMs / 1000) / 86400) > this.diagDays);
    if (old.length === 0) {
      this.log(`no stale _diag logs in ${diag}`);
      return;
    }
    this.log(`removing ${old.length} stale _diag log(s) in ${diag} (older than ${this.diagDays}d):`);
    for (const file of old) {
      this.log(`  ${file}`);
      this.removePath(file);
    }
  }

  /**
   * Per-run wp-env cache directories: one directory per run means unbounded growth without cleanup. The threshold is the same
   * STALE_UP_HOURS (needed exactly while the run lives). By mtime, not by name: the run id cannot tell whether a run is alive (the GitHub
   * API is unavailable from cron), while mtime is refreshed as long as wp-env writes. Strictly its own level, never deeper into a live run.
   */
  gcWpEnvRuns() {
    if (!isDir(this.runsDir)) {
      this.log(`no ${this.runsDir} dir, skip per-run wp-env cache gc`);
      return;
    }
    const minutes = this.staleUpHours * 60;
    const stale = listDir(this.runsDir)
      .sort()
      .map((name) => path.join(this.runsDir, name))
      .filter((file) => isDir(file) && !isLink(file) && this.olderThanMinutes(file, minutes));
    if (stale.length === 0) {
      this.log(`no stale per-run wp-env cache dirs in ${this.runsDir}`);
      return;
    }
    this.log(`removing ${stale.length} stale per-run wp-env cache dir(s) in ${this.runsDir} (untouched longer than ${this.staleUpHours}h):`);
    for (const file of stale) {
      this.log(`  ${file}`);
      this.removePath(file);
    }
  }

  /**
   * Shared git-core snapshots in <base>/<ref-slug>/. NOT per-run: a snapshot is valid while .wp-env.json references it (weeks), so an
   * mtime check would be an ERROR. The script works outside a checkout and does not read .wp-env.json, so the list of known ref slugs is an
   * explicit WP_CORE_SNAPSHOT_KNOWN_REFS (a manual contract of the owner, like PLUGIN_SLUG_FOR_GC).
   */
  gcWpCoreSnapshots() {
    if (!isDir(this.snapshotDir)) {
      this.log(`no ${this.snapshotDir} dir, skip wp-core-snapshot gc`);
      return;
    }
    if (this.knownRefs.length === 0) {
      this.log('WP_CORE_SNAPSHOT_KNOWN_REFS not set — skip wp-core-snapshot gc (fail-closed: cannot tell a stale snapshot from the current pinned one without this list)');
      return;
    }
    let removed = 0;
    for (const name of listDir(this.snapshotDir).sort()) {
      const file = path.join(this.snapshotDir, name);
      // `.building-<slug>-<pid>` is the intermediate publication directory of ci-wp-core-snapshot: not a finished snapshot, no race with its cleanup.
      if (name.startsWith('.') || !isDir(file)) {
        continue;
      }
      if (!this.knownRefs.includes(name)) {
        this.log(`removing stale wp-core snapshot: ${file}/ (ref-slug '${name}' not in WP_CORE_SNAPSHOT_KNOWN_REFS)`);
        this.removePath(file);
        removed += 1;
      }
    }
    if (removed === 0) {
      this.log(`no stale wp-core snapshots in ${this.snapshotDir}`);
    }
  }
}

/** Revision of this file (first 12 hex of md5): tells "the rule ran and found nothing" from "an old copy is installed on the host". Diagnostic only. */
function scriptRevision() {
  try {
    return crypto.createHash('md5').update(fs.readFileSync(__filename)).digest('hex').slice(0, 12);
  } catch {
    return 'unknown';
  }
}

/**
 * `ci-stand-gc`: retention and cleanup of a self-hosted CI runner host (old builds, stopped and orphaned wp-env containers, images, build
 * cache, per-run caches, stale core snapshots, checkout leftovers, runner diagnostic logs). It runs on the host from cron or a systemd timer,
 * never from a CI job. `PLUGIN_SLUG_FOR_GC` ('plathix' or 'plathix-pro') is required and never guessed. `DRY_RUN=1` or `--dry-run` turns
 * every destructive call into a log line. Exit: 0 — done; 1 — no slug.
 */
async function run(argv, out, err, env = process.env) {
  if (!env.PLUGIN_SLUG_FOR_GC) {
    err.write("ci-stand-gc: PLUGIN_SLUG_FOR_GC must be set explicitly (e.g. 'plathix' or 'plathix-pro') — this script runs outside a repo checkout and cannot auto-detect it.\n");
    return 1;
  }
  const effective = argv.includes('--dry-run') ? { ...env, DRY_RUN: '1' } : env;
  const gc = new Gc(effective, out);
  gc.log(`starting gc run (rev=${scriptRevision()}, KEEP_N=${gc.keepN}, BUILDS_DIR=${gc.buildsDir}, DRY_RUN=${effective.DRY_RUN || '0'})`);
  gc.gcBuilds();
  await gc.gcDocker();
  gc.gcWpEnvRuns();
  gc.gcWpCoreSnapshots();
  for (const root of gc.discoverWorkspaceRoots()) {
    gc.gcWorkspaceTemp(root);
    gc.gcDiagLogs(root);
  }
  gc.log('gc run complete');
  return 0;
}

module.exports = { run, parseTime };
