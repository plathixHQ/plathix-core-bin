'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run: exec } = require('./lib/run');

/**
 * `ci-wp-core-snapshot --ref <owner/repository[#tag]> --dest <directory>`: shared read-only WordPress core snapshot
 * between CI runners on the same machine. If a snapshot exists, copies it (without accessing git); otherwise clones,
 * publishes by atomic rename, and copies it. If another runner published the snapshot first, uses its snapshot and
 * deletes its own build. Base directory: `CI_WP_CORE_SNAPSHOT_BASE_DIR` (`/opt/wp-env-core-cache`).
 * Exit: 0 — ready; 1 — clone/fetch/checkout failed; 2 — invalid arguments.
 */
function run(argv, out, err) {
  let ref = '';
  let dest = '';
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--ref') {
      ref = argv[i + 1] || '';
    } else if (argv[i] === '--dest') {
      dest = argv[i + 1] || '';
    } else {
      err.write(`ci-wp-core-snapshot: unknown argument '${argv[i]}'\n`);
      return 2;
    }
  }
  if (ref === '' || dest === '') {
    err.write('usage: ci-wp-core-snapshot --ref <core-ref> --dest <path>\n');
    return 2;
  }
  const base = process.env.CI_WP_CORE_SNAPSHOT_BASE_DIR || '/opt/wp-env-core-cache';
  const slug = ref.replace(/[/#]/g, '-');
  const snapshot = path.join(base, slug);
  fs.mkdirSync(dest, { recursive: true });

  if (fs.existsSync(snapshot)) {
    out.write(`ci-wp-core-snapshot: snapshot found for '${ref}' (${slug}), copying into ${dest}\n`);
    fs.cpSync(snapshot, dest, { recursive: true });
    out.write('ci-wp-core-snapshot: done (snapshot)\n');
    return 0;
  }

  out.write(`ci-wp-core-snapshot: no snapshot yet for '${ref}' (${slug}), publishing\n`);
  fs.mkdirSync(base, { recursive: true });
  const build = path.join(base, `.building-${slug}-${process.pid}`);
  try {
    const hash = ref.indexOf('#');
    const ownerRepo = hash === -1 ? ref : ref.slice(0, hash);
    const tag = hash === -1 ? '' : ref.slice(hash + 1);
    const url = `https://github.com/${ownerRepo}.git`;
    if (exec('git', ['clone', '--depth', '1', '--filter=blob:none', '--no-single-branch', url, build]).code !== 0) {
      err.write(`ci-wp-core-snapshot: git clone of '${url}' failed\n`);
      return 1;
    }
    if (tag !== '') {
      if (exec('git', ['-C', build, 'fetch', 'origin', tag, '--tags']).code !== 0) {
        err.write(`ci-wp-core-snapshot: git fetch of tag '${tag}' failed\n`);
        return 1;
      }
      if (exec('git', ['-C', build, 'checkout', tag]).code !== 0) {
        err.write(`ci-wp-core-snapshot: git checkout of '${tag}' failed\n`);
        return 1;
      }
    }
    try {
      fs.renameSync(build, snapshot);
      out.write(`ci-wp-core-snapshot: published snapshot for '${ref}' (${slug})\n`);
    } catch (e) {
      if (!fs.existsSync(snapshot)) {
        throw e;
      }
      out.write(`ci-wp-core-snapshot: another runner published '${ref}' first, using its snapshot\n`);
    }
    fs.cpSync(snapshot, dest, { recursive: true });
    out.write('ci-wp-core-snapshot: done (published + copied)\n');
    return 0;
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }
}

module.exports = { run };
