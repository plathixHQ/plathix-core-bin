#!/usr/bin/env node
'use strict';

/**
 * PLX-WCRGAP-1376 (issue #1376 reopen, scope expanded by owner): manifest-driven WCAG
 * contrast verification. Unlike bin/check-css-contrast-debt.js (a text-comment heuristic,
 * now superseded by this), this reads the REAL hex value of each declared CSS custom
 * property and computes WCAG relative-luminance contrast mathematically. A new feature
 * cannot silently ship a below-threshold pair: it must either reuse an already-verified
 * pair, or add a manifest entry that this script will check on every commit/CI run.
 *
 * Source of pairs: bin/css-contrast-manifest.json. Each entry names an owner CSS file
 * (where the foreground token is declared — resolution searches that file plus the shared
 * dictionary, resources/css/plathix.css, since co-located module files read var() from it)
 * and a foreground/background token pair (or a literal hex for one side, e.g. "#fff").
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = process.env.PLATHIX_PRODUCT_ROOT ? path.resolve(process.env.PLATHIX_PRODUCT_ROOT) : process.cwd();
const MANIFEST_PATH = path.join(ROOT_DIR, 'bin', 'css-contrast-manifest.json');
// Token dictionary — manifest data (`dictionary`, path from the product root); defaults to resources/css/plathix.css.
const manifestDictionary = (() => { try { return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')).dictionary; } catch { return undefined; } })();
const SHARED_DICTIONARY = path.join(ROOT_DIR, manifestDictionary || path.join('resources', 'css', 'plathix.css'));

function hexToRgb(hex) {
    const clean = hex.replace('#', '');
    const full = clean.length === 3
        ? clean.split('').map((c) => c + c).join('')
        : clean;
    const num = parseInt(full, 16);
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function relativeLuminance({ r, g, b }) {
    const chan = (c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    const [rl, gl, bl] = [chan(r), chan(g), chan(b)];
    return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatio(hex1, hex2) {
    const l1 = relativeLuminance(hexToRgb(hex1));
    const l2 = relativeLuminance(hexToRgb(hex2));
    const [lighter, darker] = l1 > l2 ? [l1, l2] : [l2, l1];
    return (lighter + 0.05) / (darker + 0.05);
}

/** Resolves a token reference (a CSS custom property name like "--plathix-text-1", or a
 * literal hex like "#fff") to its hex value by reading it from the owner file, falling
 * back to the shared dictionary. */
function resolveToken(ref, ownerFile) {
    if (ref.startsWith('#')) {
        return ref;
    }
    const sources = ownerFile === SHARED_DICTIONARY ? [ownerFile] : [ownerFile, SHARED_DICTIONARY];
    for (const file of sources) {
        if (!fs.existsSync(file)) {
            continue;
        }
        const source = fs.readFileSync(file, 'utf8');
        const pattern = new RegExp(`${ref.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}:\\s*(#[0-9a-fA-F]{3,8})`);
        const match = source.match(pattern);
        if (match) {
            return match[1];
        }
    }
    return null;
}

function main() {
    if (!fs.existsSync(MANIFEST_PATH)) {
        console.error(`check-css-contrast-manifest: manifest not found at ${MANIFEST_PATH}`);
        process.exit(1);
    }

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const failures = [];
    const unresolved = [];

    for (const pair of manifest.pairs) {
        const ownerFile = path.join(ROOT_DIR, pair.owner);
        const fgHex = resolveToken(pair.foreground, ownerFile);
        const bgHex = resolveToken(pair.background, ownerFile);

        if (!fgHex || !bgHex) {
            unresolved.push({ ...pair, fgHex, bgHex });
            continue;
        }

        const ratio = contrastRatio(fgHex, bgHex);
        if (ratio < pair.minRatio) {
            failures.push({ ...pair, fgHex, bgHex, ratio: ratio.toFixed(2) });
        }
    }

    if (unresolved.length > 0) {
        console.error('check-css-contrast-manifest: FAIL — could not resolve token value(s) for:');
        unresolved.forEach((u) => {
            console.error(`  ${u.owner}: ${u.foreground} (${u.fgHex ?? 'NOT FOUND'}) on ${u.background} (${u.bgHex ?? 'NOT FOUND'})`);
        });
        process.exit(1);
    }

    if (failures.length > 0) {
        console.error(`check-css-contrast-manifest: FAIL — ${failures.length} pair(s) below WCAG threshold:`);
        failures.forEach((f) => {
            console.error(`  ${f.owner}: ${f.foreground} (${f.fgHex}) on ${f.background} (${f.bgHex}) = ${f.ratio}:1, needs ${f.minRatio}:1 — ${f.note}`);
        });
        process.exit(1);
    }

    console.log(`check-css-contrast-manifest: OK — ${manifest.pairs.length} pair(s) verified against WCAG thresholds.`);
    process.exit(0);
}

if (require.main === module) {
    main();
}

module.exports = { contrastRatio, resolveToken, hexToRgb, relativeLuminance };
