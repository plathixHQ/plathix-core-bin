'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { matches } = require('./fnmatch');

/** Test files that are not shipped: `__tests__`, `__mocks__` directories and `*.test.*`, `*.spec.*` files. */
const TEST_FILE_GLOBS = ['*/__tests__/*', '*/__mocks__/*', '*.test.*', '*.spec.*'];

/** Module directories where resources are stored as source files and are not shipped. */
const DEFAULT_SOURCE_ONLY_GLOBS = ['*/src/Modules/*/assets/*'];

/**
 * List of tracked git files (`git ls-files -z`) in the `srcDir` root. Without git or without files, the build is impossible:
 * otherwise an unintended file could silently make it into the shipment.
 */
function trackedFiles(srcDir) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: srcDir, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0 || r.stdout.length === 0) {
    throw new Error('BUILD BLOCKED: could not obtain the list of version-controlled files (git ls-files).');
  }
  return r.stdout.toString('utf8').split('\0').filter(Boolean);
}

/** A path is excluded if the pattern matches the first part, the file name, or the full path (like `fnmatch` in the original). */
function isExcluded(file, patterns) {
  const head = file.split('/', 1)[0];
  const name = file.slice(file.lastIndexOf('/') + 1);
  return patterns.some((p) => matches(p, head) || matches(p, name) || matches(p, file));
}

function copyEntry(src, dest) {
  const stat = fs.lstatSync(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    return;
  }
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, stat.mode & 0o7777);
  fs.utimesSync(dest, stat.atime, stat.mtime);
}

function listAll(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAll(file, base));
    } else {
      out.push(path.relative(base, file));
    }
  }
  return out;
}

/**
 * Copies tracked files from `srcDir` to `destDir`, excluding the excluded ones. In `delete` mode, everything not in the list
 * is removed from `destDir` (mirror). Returns the copied paths.
 */
function stageTrackedTree(srcDir, destDir, { deleteMode = false, excludes = [] } = {}) {
  const kept = trackedFiles(srcDir).filter((f) => !isExcluded(f, excludes));
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of kept) {
    copyEntry(path.join(srcDir, file), path.join(destDir, file));
  }
  if (deleteMode) {
    const keep = new Set(kept);
    for (const file of listAll(destDir)) {
      if (!keep.has(file)) {
        fs.rmSync(path.join(destDir, file), { force: true });
      }
    }
    pruneEmptyDirs(destDir);
  }
  return kept;
}

function pruneEmptyDirs(dir, isRoot = true) {
  let empty = true;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (!pruneEmptyDirs(file, false)) {
        empty = false;
      }
    } else {
      empty = false;
    }
  }
  if (empty && !isRoot) {
    fs.rmdirSync(dir);
  }
  return empty;
}

const fullPath = (target, rel) => `${target}/${rel}`;

/** Removes files matching `-path`/`-name` patterns; empty directories from `dirNames` are removed. Any remainder is an error. */
function removeFiles(target, { pathGlobs, nameGlobs, dirNames, label }) {
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`BUILD BLOCKED: ${label}: ${target} is not a directory.`);
  }
  const hit = (rel) => pathGlobs.some((g) => matches(g, fullPath(target, rel)))
    || nameGlobs.some((g) => matches(g, rel.slice(rel.lastIndexOf('/') + 1)));
  for (const rel of listAll(target)) {
    if (hit(rel)) {
      fs.rmSync(path.join(target, rel), { force: true });
    }
  }
  const prune = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const sub = path.join(dir, entry.name);
        prune(sub);
        if (dirNames(path.relative(target, sub), fullPath(target, path.relative(target, sub))) && fs.readdirSync(sub).length === 0) {
          fs.rmdirSync(sub);
        }
      }
    }
  };
  prune(target);
  const left = listAll(target).find(hit);
  if (left !== undefined) {
    throw new Error(`BUILD BLOCKED: ${label} left ${left} in the staged tree.`);
  }
}

function removeTestFiles(target) {
  const pathGlobs = TEST_FILE_GLOBS.filter((g) => g.includes('/'));
  const nameGlobs = TEST_FILE_GLOBS.filter((g) => !g.includes('/'));
  removeFiles(target, {
    pathGlobs,
    nameGlobs,
    dirNames: (rel) => ['__tests__', '__mocks__'].includes(rel.slice(rel.lastIndexOf('/') + 1)),
    label: 'test-file removal',
  });
}

function removeSourceOnlyFiles(target, globs = DEFAULT_SOURCE_ONLY_GLOBS) {
  removeFiles(target, {
    pathGlobs: globs,
    nameGlobs: [],
    dirNames: (rel, full) => matches('*/src/Modules/*/assets', full),
    label: 'source-only removal',
  });
}

module.exports = { stageTrackedTree, removeTestFiles, removeSourceOnlyFiles, isExcluded, TEST_FILE_GLOBS, DEFAULT_SOURCE_ONLY_GLOBS };
