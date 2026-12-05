#!/usr/bin/env node

/**
 * @internal-ref(PLX-CSSZONE) The CSS lint zone is computed from the code, not from a
 * list of paths.
 *
 * Why this file exists: `lint:css` was pinned to the `resources/css` directory, while CSS
 * ownership in this project is modular (`module-frontend-standard.md`, the placement rule).
 * On 12 and 17 July the stylesheets moved to their modules; on 11 August a linter was added
 * and pointed at the old location — 8 files with 1226 violations were never checked. A list
 * of paths would go stale on the next move in exactly the same way, so the zone is derived
 * from two sources, both of which live in the code:
 *
 *   1. the webpack import graph from the entry points — a stylesheet reaches the bundle
 *      only through `import '....css'`; the mechanism is borrowed from
 *      `bin/check-js-coverage.js`, where the same question ("is all the code covered by
 *      the check") is answered for JS;
 *   2. `wp_enqueue_style( ..., PLATHIX_ASSETS_URL . 'css/<name>.css' )` — standalone
 *      stylesheets with no JS owner (`plathix.css`, `attachment-fields.css`) that never
 *      enter the graph.
 *
 * One module for two consumers — the `StyleZoneCoverageTest` test and the
 * `bin/lint-css.js` wrapper: two copies of this logic would drift apart, and the test would
 * start proving something other than what the linter checks.
 */

const fs = require('fs');
const path = require('path');

// Product root — the working directory (the command is invoked from the root: `pnpm exec style-zone`) or PLATHIX_PRODUCT_ROOT.
const ROOT_DIR = process.env.PLATHIX_PRODUCT_ROOT ? path.resolve(process.env.PLATHIX_PRODUCT_ROOT) : process.cwd();
const SOURCE_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];

/** Directories holding the stylesheet sources. `assets/` is build output, not a source. */
const SOURCE_ROOTS = ['resources', 'src'];

function normalizeEntries(entryConfig) {
    return Object.values(entryConfig)
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .map((value) => path.resolve(ROOT_DIR, value));
}

/**
 * Relative paths only. External packages (`photoswipe/style.css`) are filtered out right
 * here: they are not ours, must not be linted, and need no separate exclusion list.
 */
function resolveImport(fromFile, request) {
    if (!request.startsWith('.')) {
        return null;
    }

    const basePath = path.resolve(path.dirname(fromFile), request);
    const candidates = [
        basePath,
        ...SOURCE_EXTENSIONS.map((ext) => `${basePath}${ext}`),
        ...SOURCE_EXTENSIONS.map((ext) => path.join(basePath, `index${ext}`)),
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }

    return null;
}

/** Three notations, taken from `bin/check-js-coverage.js` — already proven on this tree. */
function extractImports(source) {
    const requests = new Set();
    const patterns = [
        /import\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]/g,
        /export\s+[^'"]+?\s+from\s+['"]([^'"]+)['"]/g,
        /import\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];

    for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(source)) !== null) {
            requests.add(match[1]);
        }
    }

    return [...requests];
}

/** Source 1: walk the import graph from the webpack entries, collecting `.css` on the way. */
function collectFromImportGraph() {
    const webpackConfig = require(path.join(ROOT_DIR, 'webpack.config.js'));
    const styles = new Set();
    const visited = new Set();
    const queue = normalizeEntries(webpackConfig.entry);

    while (queue.length > 0) {
        const currentFile = queue.shift();
        if (visited.has(currentFile) || !fs.existsSync(currentFile)) {
            continue;
        }
        visited.add(currentFile);

        for (const request of extractImports(fs.readFileSync(currentFile, 'utf8'))) {
            if (request.endsWith('.css')) {
                if (!request.startsWith('.')) {
                    continue; // an external package, not our stylesheet
                }
                const stylePath = path.resolve(path.dirname(currentFile), request);
                if (fs.existsSync(stylePath)) {
                    styles.add(path.relative(ROOT_DIR, stylePath));
                }
                continue;
            }

            const next = resolveImport(currentFile, request);
            if (next) {
                queue.push(next);
            }
        }
    }

    return styles;
}

function listPhpFiles(dirPath) {
    const results = [];
    if (!fs.existsSync(dirPath)) {
        return results;
    }

    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            results.push(...listPhpFiles(fullPath));
        } else if (entry.isFile() && fullPath.endsWith('.php')) {
            results.push(fullPath);
        }
    }

    return results;
}

/**
 * Source 2: `wp_enqueue_style`/`wp_register_style` (or the WordPress-layer wrapper
 * `WpAssets::enqueueStyle`/`WpAssets::registerStyle`, issue #989) with a build URL.
 *
 * PHP enqueues the built file (`PLATHIX_ASSETS_URL . 'css/plathix.css'`) while the source
 * is what must be linted — the mapping `assets/css/<name>.css` -> `resources/css/<name>.css`
 * is verified by the file existing, not assumed.
 */
function collectFromPhpEnqueue() {
    const styles = new Set();
    // Both path forms: this repository enqueues `PLATHIX_ASSETS_URL . 'css/x.css'` (the
    // constant already contains `assets/`), the sibling one uses a URL constant without it
    // (`<URL> . 'assets/css/x.css'`). A
    // pattern matching only one form would lose half the neighbouring repository's
    // stylesheets when a module moves.
    //
    // `.*?` (not `[^)]*?`, PLX-STYLEZONETERNARY-1376 fix, issue #1376): a
    // `defined('X') ? X . '...' : ''` ternary around the URL argument — the real shape
    // every enqueueAssets() in this codebase uses — has its own `(...)` inside the call,
    // which `[^)]` stops at before ever reaching the css path string. Confirmed live: a
    // sibling-repository file (license.css) registered only through that exact call shape was
    // silently missing from the lint-zone coverage before this fix.
    //
    // `WpAssets::enqueueStyle`/`WpAssets::registerStyle` (issue #989, "WordPress only
    // through the layer"): the direct `wp_enqueue_style`/`wp_register_style` call sites this
    // pattern already matched are being replaced by calls to this wrapper (imported with a
    // short `use` alias in every call site seen so far) as that migration lands; the
    // optional leading `\` also covers a call written with a leading-backslash class
    // reference. The bare WP function names stay in the pattern — code outside the layer
    // still calls them directly.
    const pattern = /(?:wp_enqueue_style|wp_register_style|\\?WpAssets::enqueueStyle|\\?WpAssets::registerStyle)\s*\(.*?['"](?:assets\/)?css\/([a-z0-9-]+\.css)['"]/gs;

    for (const phpFile of listPhpFiles(path.join(ROOT_DIR, 'src'))) {
        const source = fs.readFileSync(phpFile, 'utf8');
        let match;
        while ((match = pattern.exec(source)) !== null) {
            const candidate = path.join(ROOT_DIR, 'resources', 'css', match[1]);
            if (fs.existsSync(candidate)) {
                styles.add(path.relative(ROOT_DIR, candidate));
            }
        }
    }

    return styles;
}

/** Every `.css` in the source directories — for the reverse check "in the zone but
 * enqueued by nobody". */
function listAllSourceStyles() {
    const results = [];

    function walk(dirPath) {
        if (!fs.existsSync(dirPath)) {
            return;
        }
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
            const fullPath = path.join(dirPath, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules' || entry.name === 'SRC') {
                    continue; // SRC holds design mockups, which are not built into the plugin
                }
                walk(fullPath);
            } else if (entry.isFile() && fullPath.endsWith('.css')) {
                results.push(path.relative(ROOT_DIR, fullPath));
            }
        }
    }

    SOURCE_ROOTS.forEach((root) => walk(path.join(ROOT_DIR, root)));
    return results.sort();
}

/** The lint zone: the union of both sources, sorted for stable output. */
function styleZone() {
    return [...new Set([...collectFromImportGraph(), ...collectFromPhpEnqueue()])].sort();
}

module.exports = { styleZone, listAllSourceStyles, ROOT_DIR };

// CLI: `style-zone` — lint zone by line per file; `style-zone --all` — all source styles in the product.
if (require.main === module) {
    (process.argv.includes('--all') ? listAllSourceStyles() : styleZone()).forEach((file) => console.log(file));
}
