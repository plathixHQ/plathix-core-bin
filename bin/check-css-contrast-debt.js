#!/usr/bin/env node
'use strict';

/**
 * PLX-WCRGAP-104 (issue #1376 reopen): anti-drift gate for WCAG-contrast regressions.
 * The same bug class (hardcoded text color below 4.5:1) shipped four times in a row
 * (#1154 -> #1176 -> #1376 x3) because nothing catches a new literal hex text color at
 * commit time. A full CSS-cascade resolver to compute the real background is out of
 * scope for a lightweight gate — instead this enforces a documentation discipline
 * already used by hand in every prior WCAG fix in this codebase: a literal `color: #hex`
 * must carry a WCAG ratio comment (`N.NN:1`) inside the SAME CSS rule block (its own
 * comment lines plus its own declaration lines, bounded by the rule's own `{`/`}`), or it
 * counts as undocumented debt. An absolute ban was tried first and rejected (see
 * wcrgap-task-breakdown-v1.md, PLX-WCRGAP-104): 65 pre-existing literal colors (mostly
 * non-text/WP-core admin colors) are not annotated and are not all WCAG violations —
 * baseline+no-growth (same pattern as bin/check-e2e-skipped-count.js) lets existing debt
 * stay while blocking any INCREASE.
 *
 * Rule-block scoping (not a fixed +/-N line window): a fixed line window was tried first
 * and rejected — it let a new undocumented color hide next to an unrelated neighboring
 * rule's WCAG comment (confirmed live: appending a new rule right after
 * `.plathix-folder-column__empty { color: #727272; /* 4.81:1 *\/ }` was silently
 * swallowed by a +/-3-line window). Scoping to the enclosing rule's own brace pair closes
 * that gap: a comment belongs to a color only if it sits inside the same `{ ... }` as
 * that color's declaration (or immediately before the rule's opening `{` as its leading
 * doc-comment, same convention already used by every existing annotation in this codebase).
 */

const fs = require('fs');
const path = require('path');
const { styleZone, ROOT_DIR } = require('./style-zone.js');

const COLOR_LINE_PATTERN = /color:\s*#[0-9a-fA-F]{3,8}\s*[;}]/;
const WCAG_RATIO_PATTERN = /\d\.\d{1,2}:1/;

/**
 * Returns, for each line index, the line index of the opening `{` of the rule block that
 * line is inside (or -1 if at top level) — a simple brace-depth walk, not a real CSS
 * parser. Good enough to bound "same rule" without resolving selectors/cascade.
 */
function computeRuleStarts(lines) {
    const starts = new Array(lines.length).fill(-1);
    const stack = [];
    lines.forEach((line, idx) => {
        starts[idx] = stack.length > 0 ? stack[stack.length - 1] : -1;
        for (const ch of line) {
            if (ch === '{') {
                stack.push(idx);
            } else if (ch === '}') {
                stack.pop();
            }
        }
    });
    return starts;
}

function findUndocumentedColors(filePath) {
    const source = fs.readFileSync(filePath, 'utf8');
    const lines = source.split('\n');
    const ruleStarts = computeRuleStarts(lines);
    const hits = [];

    lines.forEach((line, idx) => {
        if (!COLOR_LINE_PATTERN.test(line)) {
            return;
        }

        const ruleStart = ruleStarts[idx];
        // Scope: from the rule's own opening-brace line (or, if at top level, from this
        // line itself) back to one line before it (the rule's leading doc-comment sits
        // immediately above the selector/opening brace), through to this declaration's
        // own line. Comments INSIDE the rule (between ruleStart and idx) and a leading
        // doc-comment immediately above the rule's opening brace are both in-scope;
        // a sibling rule's comment outside this brace pair is not.
        const scopeFrom = Math.max(0, (ruleStart >= 0 ? ruleStart : idx) - 1);
        const context = lines.slice(scopeFrom, idx + 1).join('\n');

        if (!WCAG_RATIO_PATTERN.test(context)) {
            hits.push({ file: path.relative(ROOT_DIR, filePath), line: idx + 1, text: line.trim() });
        }
    });

    return hits;
}

function main(argv) {
    const baselineFlagIndex = argv.indexOf('--baseline');
    const baseline = baselineFlagIndex >= 0 ? Number(argv[baselineFlagIndex + 1]) : NaN;

    if (Number.isNaN(baseline)) {
        console.error('usage: check-css-contrast-debt.js --baseline <N>');
        process.exit(1);
    }

    const files = styleZone().map((relPath) => path.join(ROOT_DIR, relPath));
    if (files.length === 0) {
        console.error('check-css-contrast-debt: the style zone is empty — bin/style-zone.js is probably broken.');
        process.exit(1);
    }

    const allHits = [];
    for (const file of files) {
        allHits.push(...findUndocumentedColors(file));
    }

    const current = allHits.length;

    if (current > baseline) {
        console.error(
            `check-css-contrast-debt: FAIL — ${current} undocumented literal colors found, `
            + `baseline is ${baseline} (growth of ${current - baseline}). `
            + `Add a WCAG ratio comment ("N.NN:1") inside the same rule block as each new `
            + `"color: #hex" declaration, or confirm it is a non-text usage and document why.`
        );
        allHits.forEach((hit) => console.error(`  ${hit.file}:${hit.line}\t${hit.text}`));
        process.exit(1);
    }

    console.log(`check-css-contrast-debt: OK — ${current} undocumented literal colors (baseline ${baseline}, no growth).`);
    process.exit(0);
}

if (require.main === module) {
    main(process.argv.slice(2));
}

module.exports = { findUndocumentedColors, computeRuleStarts };
