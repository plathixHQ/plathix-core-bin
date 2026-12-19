'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { detect } = require('./lib/plugin-context');

const VERSION = '[0-9]+\\.[0-9]+\\.[0-9]+';

const isValidVersion = (version) => new RegExp(`^${VERSION}$`).test(version);

/** Current version — the first `Version: X.Y.Z` in the main file; null if the header is missing. */
function currentVersion(mainFile) {
  const m = new RegExp(`Version:[ \\t]*(${VERSION})`).exec(mainFile);
  return m ? m[1] : null;
}

/** Replacement with validation: if the pattern finds no match, the version would remain unchanged while the script would report "updated". */
function replace(pattern, text, replacement, what) {
  let count = 0;
  const result = text.replace(pattern, (...m) => {
    count += 1;
    return replacement(m);
  });
  if (count === 0) {
    throw new Error(`version replacement target not found: ${what}`);
  }
  return result;
}

const mainFileText = (text, version) =>
  replace(new RegExp(`^(.*\\*[ \\t]*Version:[ \\t]*)${VERSION}`, 'gm'), text, (m) => m[1] + version, '`Version:` header');

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The line of the profile's version place: the template matched literally, `{version}` by a clean version. */
const placeText = (text, place, version) => {
  const [before, after] = place.template.split('{version}');
  return replace(
    new RegExp(`(${escapeRegExp(before)})${VERSION}(${escapeRegExp(after)})`, 'g'),
    text,
    (m) => m[1] + version + m[2],
    `${place.template} in ${place.file}`,
  );
};

const readmeText = (text, version) =>
  replace(new RegExp(`(Stable tag:[ \\t]*)${VERSION}`, 'g'), text, (m) => m[1] + version, '`Stable tag:`');

/**
 * `bump-version <root> X.Y.Z [--profile=<directory>]`. The product profile is taken from the root or the specified directory
 * (this allows the version to be set in a build stage that has no `bin/`). Exit: 0 — the version was changed everywhere; 2 — execution cannot be completed safely
 * (invalid version format, missing file, or no replacement target); if it fails, no files are changed.
 */
function run(args, out, err) {
  const profileArg = args.find((a) => a.startsWith('--profile='));
  const rest = args.filter((a) => a !== profileArg);
  if (rest.length !== 2) {
    err.write('Usage: bump-version <repository root> X.Y.Z [--profile=<profile directory>]\n');
    return 2;
  }
  const [root, version] = rest;
  if (!isValidVersion(version)) {
    err.write(`Error: version must match X.Y.Z (got: ${version})\n`);
    return 2;
  }
  try {
    const ctx = detect(root, profileArg ? profileArg.slice(10) : root);
    const files = [...new Set([ctx.mainFile, ctx.versionPlace.file])];
    if (ctx.hasReadmeStableTag) {
      files.push('readme.txt');
    }
    const old = {};
    for (const rel of files) {
      try {
        old[rel] = fs.readFileSync(path.join(ctx.root, rel), 'utf8');
      } catch {
        throw new Error(`expected file not found: ${path.join(ctx.root, rel)}`);
      }
    }
    const current = currentVersion(old[ctx.mainFile]);
    if (current === null) {
      throw new Error(`could not find current Version in ${path.join(ctx.root, ctx.mainFile)}`);
    }
    const next = { [ctx.mainFile]: mainFileText(old[ctx.mainFile], version) };
    next[ctx.versionPlace.file] = placeText(next[ctx.versionPlace.file] ?? old[ctx.versionPlace.file], ctx.versionPlace, version);
    if (ctx.hasReadmeStableTag) {
      next['readme.txt'] = readmeText(old['readme.txt'], version);
    }
    for (const [rel, text] of Object.entries(next)) {
      fs.writeFileSync(path.join(ctx.root, rel), text);
    }
    out.write(`${ctx.slug} version bumped: ${current} -> ${version}\n`);
    for (const rel of Object.keys(next)) {
      out.write(`  updated: ${rel}\n`);
    }
    return 0;
  } catch (e) {
    err.write(`Error: ${e.message}\n`);
    return 2;
  }
}

module.exports = { run, isValidVersion };
