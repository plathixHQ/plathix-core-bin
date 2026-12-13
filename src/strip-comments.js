'use strict';

const { devToolsAutoload } = require('./lib/dev-tools');

/** The JS lexer's autoloader of the product's tool installation, or a path that does not exist (the caller reports it). */
function devToolsAutoloadOrNone(root) {
  try {
    return devToolsAutoload(root);
  } catch {
    return path.join(root, 'tests', 'dev-tools.php');
  }
}

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PHP_DIR = path.join(__dirname, '..', 'php');

/** Comment type by file extension; empty means the file is not processed. */
function commentKind(file) {
  if (/\.php$/.test(file)) {
    return 'php';
  }
  if (/\.(js|mjs|cjs|jsx)$/.test(file)) {
    return 'js';
  }
  if (/\.(ts|tsx|mts|cts)$/.test(file)) {
    return 'ts';
  }
  if (/\.css$/.test(file)) {
    return 'css';
  }
  if (/\.sh$/.test(file)) {
    return 'sh';
  }
  if (/\.neon$/.test(file)) {
    return 'neon';
  }
  if (/\.xml(\.dist)?$/.test(file)) {
    return 'xml';
  }
  return '';
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(file, out);
    } else if (entry.isFile()) {
      out.push(file);
    }
  }
  return out;
}

const skipped = (file) => /\/(vendor|node_modules)\//.test(file);

/** Owners of the tree's WP-CLI commands (JSON): class → list of methods or `*`; empty without PHP. */
function scanOwners(tree) {
  const r = spawnSync('php', [path.join(PHP_DIR, 'wp-cli-owners.php'), tree], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : '{}';
}

/**
 * Passes text through the PHP comment-stripping program: the only inputs are the type, text (stdin), the autoloader path
 * for the JS lexer (Peast), and WP-CLI command owners. Returns { code, out, err }.
 */
function runProgram(kind, text, { autoload, owners }) {
  const r = spawnSync('php', ['-d', 'memory_limit=1G', path.join(PHP_DIR, 'comment-strip.php')], {
    input: text,
    env: { ...process.env, _BZC_KIND: kind, _BZC_JS_AUTOLOAD: autoload, _BZC_WP_CLI_OWNERS: owners },
    maxBuffer: 256 * 1024 * 1024,
  });
  return { code: r.status === null ? 1 : r.status, out: r.stdout, err: r.stderr ? r.stderr.toString() : '' };
}

/** Directory → strip comments from every file of a known kind (except vendor and node_modules). */
function stripTree(target, { autoload }) {
  const owners = scanOwners(target);
  for (const file of walk(target).filter((f) => !skipped(f))) {
    const kind = commentKind(file);
    if (!kind) {
      continue;
    }
    if (kind === 'js' && !fs.existsSync(autoload)) {
      throw new Error(`BUILD BLOCKED: comment strip: the JS lexer (Peast) is not installed — expected ${autoload}.`);
    }
    const r = runProgram(kind, fs.readFileSync(file), { autoload, owners });
    const rel = path.relative(target, file);
    if (r.code !== 0) {
      throw new Error(`BUILD BLOCKED: comment strip failed on ${rel} (rc=${r.code}).`);
    }
    if (kind === 'sh') {
      const check = spawnSync('bash', ['-n'], { input: r.out });
      if (check.status !== 0) {
        throw new Error(`BUILD BLOCKED: comment strip broke shell syntax in ${rel}.`);
      }
    }
    const mode = fs.statSync(file).mode & 0o7777;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, r.out);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  }
}

/**
 * `strip-comments <directory> [--autoload=<vendor/autoload.php>]` or `strip-comments --string <file path> [--autoload=…]
 * [--owners=<json>]` (text from standard input, result on standard output). Strips comments except
 * special forms; the program itself is the PHP file `php/comment-strip.php` (the PHP tokenizer requires PHP).
 * Exit codes: 0 — success; 1 — file failure; 2 — arguments.
 */
function run(argv, out, err) {
  const opts = argv.filter((a) => a.startsWith('--'));
  const pos = argv.filter((a) => !a.startsWith('--'));
  const opt = (name) => (opts.find((o) => o.startsWith(`--${name}=`)) || '').slice(name.length + 3);
  const autoload = opt('autoload') || devToolsAutoloadOrNone(process.cwd());
  try {
    if (opts.includes('--string')) {
      const kind = commentKind(pos[0] || '');
      const text = fs.readFileSync(0);
      if (!kind) {
        out.write(text);
        return 0;
      }
      const r = runProgram(kind, text, { autoload, owners: opt('owners') || '{}' });
      out.write(r.out);
      return r.code;
    }
    if (pos.length !== 1) {
      err.write('Usage: strip-comments <dir> [--autoload=<file>]  |  strip-comments --string <path> [--autoload=<file>] [--owners=<json>]\n');
      return 2;
    }
    stripTree(path.resolve(pos[0]), { autoload });
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

module.exports = { run, commentKind };
