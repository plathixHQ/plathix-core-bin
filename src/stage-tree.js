'use strict';

const { stageTrackedTree, removeTestFiles, removeSourceOnlyFiles, DEFAULT_SOURCE_ONLY_GLOBS } = require('./lib/stage-tree');

/**
 * `stage-tree <source> <destination> [--delete] [--exclude=PATTERN]... [--strip-tests] [--strip-source-only[=PATTERN]...]`:
 * copies tracked git files from source to destination (stage), except excluded ones (the first path component, name, or
 * entire path matches a shell pattern); `--strip-tests` removes test files, `--strip-source-only` — source resources
 * from modules. Exit: 0 — done; 1 — git is unavailable or something remains after deletion; 2 — invalid arguments.
 */
function run(argv, out, err) {
  const positional = [];
  const excludes = [];
  const sourceOnly = [];
  let deleteMode = false;
  let stripTests = false;
  let stripSource = false;
  for (const arg of argv) {
    if (arg === '--delete') {
      deleteMode = true;
    } else if (arg.startsWith('--exclude=')) {
      excludes.push(arg.slice(10));
    } else if (arg === '--strip-tests') {
      stripTests = true;
    } else if (arg === '--strip-source-only') {
      stripSource = true;
    } else if (arg.startsWith('--strip-source-only=')) {
      stripSource = true;
      sourceOnly.push(arg.slice(20));
    } else if (arg.startsWith('--')) {
      err.write(`stage-tree: unknown option ${arg}\n`);
      return 2;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    err.write('Usage: stage-tree <source> <dest> [--delete] [--exclude=PATTERN]... [--strip-tests] [--strip-source-only[=GLOB]]\n');
    return 2;
  }
  try {
    const kept = stageTrackedTree(positional[0], positional[1], { deleteMode, excludes });
    if (stripTests) {
      removeTestFiles(positional[1]);
    }
    if (stripSource) {
      removeSourceOnlyFiles(positional[1], sourceOnly.length > 0 ? sourceOnly : DEFAULT_SOURCE_ONLY_GLOBS);
    }
    out.write(`stage-tree: staged ${kept.length} tracked files into ${positional[1]}\n`);
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

module.exports = { run };
