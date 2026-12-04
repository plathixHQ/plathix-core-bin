#!/usr/bin/env node

// @internal-ref(PLX-JSMARKUPGATE-1185, issue #1185): a Free-specific markup-ownership
// gate. resources/js/admin-ui/**/*.js and src/Modules/*/assets/*.js are enqueued globally
// on every is_ui_page:true screen (AdminUiEnqueueService.php), the add-on's screens included.
// Twice (@internal-ref(issue #1160, PLX-PRO-apikey-move)) that let a JS file in Free reference
// an id or class that physically exists only in the add-on's markup. This script extracts the DOM
// selectors from the JS contour under test and checks every id/class/data attribute against
// Free's real PHP markup (src/, views/) — an orphan selector, found nowhere in Free markup,
// counts as a violation: either dead code, or add-on specifics mistakenly left in the shared
// bundle.
//
// The file's shape (scanning structure and exit contract) deliberately mirrors the
// neighbouring check-js-coverage.js — the same class of tool (a Node script in bin/ that
// reads resources/js/** and calls process.exit(1) with the violations on stderr) — but it
// solves a different problem (markup ownership, not reachability), so the checking logic is
// not reused directly (see the spec's "rejected alternatives").

const fs = require('fs');
const path = require('path');

const ROOT_DIR = process.env.MARKUPGATE_ROOT_DIR
    ? path.resolve(process.env.MARKUPGATE_ROOT_DIR)
    : process.env.PLATHIX_PRODUCT_ROOT ? path.resolve(process.env.PLATHIX_PRODUCT_ROOT) : process.cwd();

const SCAN_DIRS = [
    path.join(ROOT_DIR, 'resources', 'js', 'admin-ui'),
];
// src/Modules/*/assets/*.js is JS co-located with its PHP module
// @internal-ref(PLX-COLOC).
const MODULES_DIR = path.join(ROOT_DIR, 'src', 'Modules');

const MARKUP_DIRS = [
    path.join(ROOT_DIR, 'src'),
    path.join(ROOT_DIR, 'views'),
];

// CSS was not in the issue's Expected section verbatim, but a live run on the real tree
// (@internal-ref(PLX-JSMARKUPGATE-1185) packaging, wp-architecture review verdict:
// conditional pass) showed that state and toggle classes applied through
// classList.add/remove/toggle (is-rail, is-visible, plathix-rail-animate,
// plathix-preset-card--highlight and so on) are architecturally owned by CSS (the .foo{...}
// rule), not by PHP — JS itself creates the fact of the class being applied to an
// already-found node, and no PHP class="..." literal is written for them, nor need be.
// Requiring PHP-only markup for this kind of selector would produce a systematic false
// positive on a legitimate UI pattern of this project (see copy-utils.js:16 — that code's
// own comment already names CSS as the explicit owner of the same pattern). CSS is consulted
// ONLY as a source for `class`-type selectors (see isSelectorPresent) — an id must still
// exist in PHP/views, where the contract differs (querySelector/getElementById look for a
// node that must exist BEFORE the JS runs).
const CSS_MARKUP_DIRS = [
    path.join(ROOT_DIR, 'resources', 'css'),
];

const IGNORE_SEGMENTS = new Set(['__tests__']);
const IGNORE_SUFFIXES = ['.test.js', '.spec.js'];

function shouldIgnoreFile(filePath, baseDir) {
    const relativePath = path.relative(baseDir, filePath);
    const parts = relativePath.split(path.sep);

    if (parts.some((segment) => IGNORE_SEGMENTS.has(segment))) {
        return true;
    }

    return IGNORE_SUFFIXES.some((suffix) => relativePath.endsWith(suffix));
}

function listJsFiles(dirPath, baseDir) {
    const results = [];

    if (!fs.existsSync(dirPath)) {
        return results;
    }

    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
            results.push(...listJsFiles(fullPath, baseDir));
            continue;
        }

        if (!entry.isFile() || !fullPath.endsWith('.js')) {
            continue;
        }

        if (shouldIgnoreFile(fullPath, baseDir)) {
            continue;
        }

        results.push(fullPath);
    }

    return results;
}

function collectAssetsJsFiles() {
    const results = [];

    if (!fs.existsSync(MODULES_DIR)) {
        return results;
    }

    for (const moduleEntry of fs.readdirSync(MODULES_DIR, { withFileTypes: true })) {
        if (!moduleEntry.isDirectory()) {
            continue;
        }

        const assetsDir = path.join(MODULES_DIR, moduleEntry.name, 'assets');
        if (!fs.existsSync(assetsDir)) {
            continue;
        }

        for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
            const fullPath = path.join(assetsDir, entry.name);
            if (!entry.isFile() || !fullPath.endsWith('.js')) {
                continue;
            }
            if (shouldIgnoreFile(fullPath, assetsDir)) {
                continue;
            }
            results.push(fullPath);
        }
    }

    return results;
}

function collectScanFiles() {
    const files = [];
    for (const dir of SCAN_DIRS) {
        files.push(...listJsFiles(dir, dir));
    }
    files.push(...collectAssetsJsFiles());
    return files;
}

// Extracts id/class/data-* selectors from a JS source file.
//
// Composite selectors are split into separate id/class tokens
// (@internal-ref(issue #1185) Expected: "an id or a class"), so `.plathix-foo.is-active`
// yields two candidates: class=plathix-foo and class=is-active — each checked independently
// rather than as one literal compound string.
function extractSelectors(source) {
    const selectors = [];

    const idCallPattern = /getElementById\(\s*['"]([^'"]+)['"]\s*\)/g;
    let match;
    while ((match = idCallPattern.exec(source)) !== null) {
        selectors.push({ kind: 'id', value: match[1] });
    }

    const querySelectorPattern = /querySelector(?:All)?\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = querySelectorPattern.exec(source)) !== null) {
        selectors.push(...tokenizeCssSelector(match[1]));
    }

    const classListPattern = /classList\.(?:add|remove|toggle|contains)\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = classListPattern.exec(source)) !== null) {
        selectors.push({ kind: 'class', value: match[1] });
    }

    return selectors;
}

// Splits an arbitrary CSS selector into id/class/data-attribute tokens. Combinators
// (space, `>`, `+`, `~`) and compound classes (`.a.b`) are separated into individual
// candidates.
function tokenizeCssSelector(selector) {
    const tokens = [];
    const idPattern = /#([A-Za-z0-9_-]+)/g;
    const classPattern = /\.([A-Za-z0-9_-]+)/g;
    const dataAttrPattern = /\[\s*(data-[A-Za-z0-9_-]+)/g;

    let match;
    while ((match = idPattern.exec(selector)) !== null) {
        tokens.push({ kind: 'id', value: match[1] });
    }
    while ((match = classPattern.exec(selector)) !== null) {
        tokens.push({ kind: 'class', value: match[1] });
    }
    while ((match = dataAttrPattern.exec(selector)) !== null) {
        tokens.push({ kind: 'data-attr', value: match[1] });
    }

    return tokens;
}

function walkByExtension(dirPath, extension, files) {
    if (!fs.existsSync(dirPath)) {
        return;
    }
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            walkByExtension(fullPath, extension, files);
            continue;
        }
        if (entry.isFile() && fullPath.endsWith(extension)) {
            files.push(fullPath);
        }
    }
}

function collectMarkupFiles() {
    const files = [];
    for (const dir of MARKUP_DIRS) {
        walkByExtension(dir, '.php', files);
    }
    return files;
}

// The CSS corpus is collected separately from PHP: it is used only for `class`-type
// selectors (see isSelectorPresent), not for `id` or `data-attr`.
function collectCssMarkupFiles() {
    const files = [];
    for (const dir of CSS_MARKUP_DIRS) {
        walkByExtension(dir, '.css', files);
    }
    // CSS co-located with its PHP module @internal-ref(PLX-COLOC), the same pattern as
    // co-located JS.
    if (fs.existsSync(MODULES_DIR)) {
        for (const moduleEntry of fs.readdirSync(MODULES_DIR, { withFileTypes: true })) {
            if (!moduleEntry.isDirectory()) {
                continue;
            }
            const assetsDir = path.join(MODULES_DIR, moduleEntry.name, 'assets');
            walkByExtension(assetsDir, '.css', files);
        }
    }
    return files;
}

function buildCorpus(files) {
    return files.map((filePath) => fs.readFileSync(filePath, 'utf8')).join('\n');
}

function escapeRegExp(literal) {
    return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// `extraClassCorpus` is the CSS corpus (a class-only markup source, see CSS_MARKUP_DIRS
// above) plus the source text of the scanned JS file itself (JS can create markup through a
// template string, for example `'<div class="plathix-spark-tip-date">'` in dashboard.js —
// in which case the file is its own markup owner for the class or id it creates and then
// finds through querySelector).
function isSelectorPresent(selector, markupCorpus, extraClassCorpus) {
    const escaped = escapeRegExp(selector.value);

    if (selector.kind === 'id') {
        if (new RegExp(`id\\s*=\\s*["']${escaped}["']`).test(markupCorpus)) {
            return true;
        }
        // self-created markup fallback: the JS itself writes id="..." in a template string.
        return new RegExp(`id\\s*=\\s*["']${escaped}["']`).test(extraClassCorpus);
    }

    if (selector.kind === 'class') {
        // class="... plathix-foo ..." — the token must appear as a separate word inside a
        // class attribute, not as an arbitrary substring anywhere in the file.
        const attrPattern = new RegExp(`class\\s*=\\s*["'][^"']*\\b${escaped}\\b[^"']*["']`);
        if (attrPattern.test(markupCorpus)) {
            return true;
        }
        // A CSS rule `.plathix-foo { ... }` OR self-created markup (see the docstring above).
        const cssRulePattern = new RegExp(`\\.${escaped}(?=[\\s.,:#{[]|$)`);
        return cssRulePattern.test(extraClassCorpus) || attrPattern.test(extraClassCorpus);
    }

    // data-attr: the attribute's presence anywhere in the markup (the issue's Expected does
    // not require checking the attribute's value, only that PHP emits this markup).
    return new RegExp(`\\b${escaped}\\b`).test(markupCorpus) || new RegExp(`\\b${escaped}\\b`).test(extraClassCorpus);
}

function main() {
    const scanFiles = collectScanFiles();
    const markupFiles = collectMarkupFiles();
    const markupCorpus = buildCorpus(markupFiles);
    const cssMarkupFiles = collectCssMarkupFiles();
    const cssCorpus = buildCorpus(cssMarkupFiles);

    const violations = [];

    for (const filePath of scanFiles) {
        const source = fs.readFileSync(filePath, 'utf8');
        const selectors = extractSelectors(source);
        const relativeFilePath = path.relative(ROOT_DIR, filePath);
        // The self-created markup fallback (see the isSelectorPresent docstring) is limited
        // to the CURRENT file — file A cannot "justify" file B's orphan selector with its own
        // contents.
        const extraClassCorpus = cssCorpus + '\n' + source;

        const seen = new Set();
        for (const selector of selectors) {
            const dedupeKey = `${selector.kind}:${selector.value}`;
            if (seen.has(dedupeKey)) {
                continue;
            }
            seen.add(dedupeKey);

            if (!isSelectorPresent(selector, markupCorpus, extraClassCorpus)) {
                violations.push({
                    file: relativeFilePath,
                    selector: `${selector.kind}=${selector.value}`,
                });
            }
        }
    }

    if (violations.length > 0) {
        console.error('Admin-ui markup ownership violations (JS references markup not found in Free src/, views/):');
        for (const violation of violations) {
            console.error(`- ${violation.file}: ${violation.selector}`);
        }
        console.error('');
        console.error('Every orphan selector is either dead code (delete it) or PRO specifics');
        console.error('mistakenly left in the shared Free bundle (move it to PRO together with the markup it serves).');
        process.exit(1);
    }

    console.log(`Admin-ui markup ownership OK: ${scanFiles.length} files scanned, all selectors resolved against Free markup.`);
}

main();
