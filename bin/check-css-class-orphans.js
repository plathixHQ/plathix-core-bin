#!/usr/bin/env node

/**
 * PLX-CSSORPHANDEDUP-1508: one shared class-orphan detector core for Free and PRO
 * (issue #1508 — Free used to hold its own verbatim copy of the PRO script, issue
 * #1408/#1490, which guaranteed drift between the copies on any regex/logic edit).
 * Checks every `plathix-*` class used in markup (`class="..."` in PHP/JS,
 * `classList.add/remove/toggle(...)` in JS) against the selectors in the CSS actually
 * loaded (`bin/style-zone.js`) by the current repository.
 *
 * Not a CSS/HTML parser — a deliberately narrow regex heuristic (issue #1408, acceptance
 * item 3: "0 orphans"). False positives are possible on dynamically built class names
 * (`'plathix-' + x`) — such cases are not covered, as documented below.
 *
 * Repo-specific configuration (the PRO dependency on the neighbouring Free repository,
 * KNOWN_NON_VISUAL_MARKERS) lives in the neighbouring `bin/check-css-class-orphans.config.js`
 * — THIS file is in SYNCED_FILES (byte-identical everywhere), the config file is NOT synced
 * (repo-owned, as the whole script copy used to be repo-owned).
 */

const fs = require('fs');
const path = require('path');
const { styleZone, ROOT_DIR } = require('./style-zone.js');

const CONFIG_PATH = path.join(ROOT_DIR, 'bin', 'check-css-class-orphans.config.js');
if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`check-css-class-orphans: config not found: ${CONFIG_PATH} (expected the repo-owned bin/check-css-class-orphans.config.js)`);
}
const { KNOWN_NON_VISUAL_MARKERS, extraCssDirs } = require(CONFIG_PATH);

function listFiles(dirPath, extensions) {
    const results = [];
    if (!fs.existsSync(dirPath)) {
        return results;
    }
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === '__tests__') {
                continue;
            }
            results.push(...listFiles(fullPath, extensions));
        } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
            results.push(fullPath);
        }
    }
    return results;
}

/**
 * Classes from `class="..."` (PHP/JS templates) and `classList.add/remove/toggle('x')`.
 *
 * `class="..."` in PHP templates often breaks off at `<?php` with no space
 * (`class="plathix-tab<?php echo ...`) — then `match[1]` holds PHP code
 * as part of the "attribute". Every whitespace-separated token is additionally cut
 * at the first character outside the class alphabet (`[a-zA-Z0-9_-]`), so that a fragment like
 * `plathix-tab<?php` does not get into the class set.
 */
function extractMarkupClasses(source) {
    const classes = new Set();

    const classAttrPattern = /class="([^"]+)"/g;
    let match;
    while ((match = classAttrPattern.exec(source)) !== null) {
        for (const rawToken of match[1].split(/\s+/)) {
            const token = (rawToken.match(/^[a-zA-Z0-9_-]+/) || [''])[0];
            if (token.startsWith('plathix-')) {
                classes.add(token);
            }
        }
    }

    const classListPattern = /classList\.(?:add|remove|toggle)\(\s*(['"])([^'"]+)\1/g;
    while ((match = classListPattern.exec(source)) !== null) {
        if (match[2].startsWith('plathix-')) {
            classes.add(match[2]);
        }
    }

    return classes;
}

/** Classes from CSS selectors: `.plathix-foo`, including compound `.a.b`, `.a .b`, `.a:hover`. */
function extractCssClasses(source) {
    const classes = new Set();
    const pattern = /\.(plathix-[a-zA-Z0-9_-]+)/g;
    let match;
    while ((match = pattern.exec(source)) !== null) {
        classes.add(`plathix-${match[1].slice('plathix-'.length)}`);
    }
    return classes;
}

function collectMarkupClasses() {
    const classes = new Set();
    const files = [
        ...listFiles(path.join(ROOT_DIR, 'resources', 'js'), ['.js']),
        ...listFiles(path.join(ROOT_DIR, 'src'), ['.php']),
    ];
    for (const file of files) {
        for (const cls of extractMarkupClasses(fs.readFileSync(file, 'utf8'))) {
            classes.add(cls);
        }
    }
    return classes;
}

function collectCssClasses() {
    const classes = new Set();

    for (const relPath of styleZone()) {
        const fullPath = path.join(ROOT_DIR, relPath);
        for (const cls of extractCssClasses(fs.readFileSync(fullPath, 'utf8'))) {
            classes.add(cls);
        }
    }

    for (const extraDir of extraCssDirs()) {
        for (const file of listFiles(extraDir, ['.css'])) {
            for (const cls of extractCssClasses(fs.readFileSync(file, 'utf8'))) {
                classes.add(cls);
            }
        }
    }

    return classes;
}

function main() {
    const markupClasses = collectMarkupClasses();
    const cssClasses = collectCssClasses();

    // Fragments `plathix-foo--`/`plathix-foo__bar--` with no suffix: the class is built
    // dynamically in sprintf()/a template literal (`'plathix-x--%4$s'`,
    // `` `plathix-x--${foo}` ``), the tokenizer cut the placeholder off. Not a static class
    // name — this script cannot check it, so it is not reported as an orphan.
    const markupClassList = [...markupClasses].filter((cls) => !cls.endsWith('-'));

    const orphans = markupClassList
        .filter((cls) => !cssClasses.has(cls))
        .filter((cls) => !Object.hasOwn(KNOWN_NON_VISUAL_MARKERS, cls))
        .sort();

    if (orphans.length === 0) {
        console.log('check-css-class-orphans: 0 orphans.');
        process.exit(0);
    }

    console.error(`check-css-class-orphans: found ${orphans.length} class(es) without a CSS rule:`);
    for (const cls of orphans) {
        console.error(`  - ${cls}`);
    }
    process.exit(1);
}

main();
