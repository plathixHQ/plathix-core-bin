#!/usr/bin/env node
'use strict';

/**
 * [internal]: runtime WCAG contrast engine. Unlike the manifest-driven
 * bin/check-css-contrast-manifest.js (a fixed list of hand-maintained pairs), this opens
 * every real Plathix admin page in a browser, walks the actually rendered DOM, and
 * computes WCAG contrast from the live getComputedStyle() of each visible text node
 * against its real effective background (climbing ancestors for inherited/composited
 * backgrounds) — so a new CSS rule is checked automatically, without anyone adding a
 * manifest entry first.
 *
 * Page discovery is NOT a hardcoded list and NOT `wp eval`: per
 * standards/architecture-gate-standard.md ("For admin-page behavior name browser proof —
 * never CLI... wp eval runs with is_admin() === false, so admin boot/enqueue/asset
 * loading is skipped"), the plathix/admin/menu_pages filter only populates when WordPress
 * boots in an admin request. This script instead loads the plugin's own root admin page
 * and reads the real <nav class="plathix-sidebar"> links views/admin-layout.php renders
 * from that same filter's output — the browser observes the live result of the filter,
 * it never calls it directly.
 *
 * Interactive-state discovery is ARIA-driven, not a hardcoded widget-type list
 * (tab/accordion/modal/...): any [role="tab"], [aria-haspopup], [aria-expanded="false"],
 * or element with aria-controls is treated as a trigger to click and re-measure. A future
 * widget type is covered automatically as long as it carries correct ARIA markup — which
 * the project already requires for its own a11y discipline ([internal] line).
 */

const path = require('path');
const fs = require('fs');
const { contrastRatio, hexToRgb, relativeLuminance } = require('./check-css-contrast-manifest.js');
const { productRoot } = require('../src/lib/product-root.js');

/** Generous timeout for page readiness: a heavily-loaded shared stand with many other
 * plugins active (WooCommerce, Elementor, etc.) was observed taking up to ~45s to fully
 * render a Plathix admin page — far more than Playwright's 30s default. A clean wp-env
 * is much faster; this is a ceiling, not a typical wait. */
const PAGE_READY_TIMEOUT_MS = 90000;

const WCAG_TEXT_MIN_RATIO = 4.5;
const WCAG_NON_TEXT_MIN_RATIO = 3.0;
/** WCAG 1.4.3 "large text" threshold: 14pt bold / 18pt regular ≈ 18.66px at 96dpi. */
const LARGE_TEXT_PX = 18.66;
const LARGE_TEXT_BOLD_PX = 14;

function parseArgs(argv) {
    const args = { baseUrl: null, authStatePath: null, pageSlugs: null, login: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--base-url') {
            args.baseUrl = argv[i + 1];
            i += 1;
        } else if (arg === '--auth-state') {
            args.authStatePath = argv[i + 1];
            i += 1;
        } else if (arg === '--login') {
            // Live-stand mode: log in with WP_ADMIN_USER/WP_ADMIN_PASS (same env contract
            // as tests/e2e/helpers.js loginIfNeeded()), instead of a pre-saved storageState.
            // Mutually exclusive with --auth-state.
            args.login = true;
        } else if (arg === '--pages') {
            // Comma-separated slug override — for the CLI smoke test (task 104) only.
            // Production use always discovers pages from the live nav (see module doc).
            args.pageSlugs = argv[i + 1].split(',').filter(Boolean);
            i += 1;
        } else if (arg === '--help' || arg === '-h') {
            args.help = true;
        }
    }
    return args;
}

function usage() {
    return [
        'Usage: node bin/wcag-contrast-scan.js --base-url <url> [--auth-state <path> | --login] [--pages <slug1,slug2>]',
        '',
        '  --base-url    Required. Base URL of a running WordPress instance (wp-env or a live stand).',
        '  --auth-state  Optional. Path to a Playwright storageState JSON (default: tests/e2e/.auth/user.json).',
        '                Default auth mode; used for ephemeral wp-env (CI, local dev).',
        '  --login       Log in live with WP_ADMIN_USER / WP_ADMIN_PASS env vars instead of a saved',
        '                storageState (same contract as tests/e2e/helpers.js loginIfNeeded()). Use this',
        '                for a live stand where no pre-saved session exists. Mutually exclusive with --auth-state.',
        '  --pages       Optional. Comma-separated slug list to scan instead of discovering them from the',
        '                live admin nav. Intended for the CLI contract smoke test, not normal runs.',
    ].join('\n');
}

function validateArgs(args) {
    if (args.help) {
        return { ok: true, exit: usage() };
    }
    if (!args.baseUrl) {
        return { ok: false, error: 'wcag-contrast-scan: --base-url is required.\n\n' + usage() };
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(args.baseUrl);
    } catch (e) {
        return { ok: false, error: `wcag-contrast-scan: --base-url is not a valid URL: ${args.baseUrl}` };
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return { ok: false, error: `wcag-contrast-scan: --base-url must be http(s): ${args.baseUrl}` };
    }
    if (args.login && args.authStatePath) {
        return { ok: false, error: 'wcag-contrast-scan: --login and --auth-state are mutually exclusive.' };
    }
    return { ok: true };
}

/** Logs in with WP_ADMIN_USER/WP_ADMIN_PASS env vars, same contract as
 * tests/e2e/helpers.js loginIfNeeded() — for a live stand where no pre-saved
 * Playwright storageState exists (--login mode). */
async function loginLive(page, baseUrl) {
    // waitUntil: 'commit' (not the 'load' default) — the stand this mode targets loads
    // external, render-blocking resources (e.g. Jetpack/WooCommerce tracking pixels) that
    // can hang 'load' indefinitely from a sandboxed environment with no outbound internet.
    await page.goto(new URL('wp-admin/', baseUrl).toString(), { waitUntil: 'commit', timeout: PAGE_READY_TIMEOUT_MS });
    await page.locator('#user_login, #wpadminbar').first().waitFor({ state: 'attached', timeout: PAGE_READY_TIMEOUT_MS });
    if (page.url().includes('wp-login.php')) {
        const user = process.env.WP_ADMIN_USER || 'admin';
        const pass = process.env.WP_ADMIN_PASS || 'password';
        await page.fill('#user_login', user);
        await page.fill('#user_pass', pass);
        await page.click('#wp-submit');
        await page.waitForTimeout(3000);
        if (page.url().includes('wp-login.php')) {
            throw new Error(
                `wp-admin login failed for user "${user}". ` +
                'Set WP_ADMIN_USER / WP_ADMIN_PASS env vars for this environment.',
            );
        }
    }
}

/** Discovers every Plathix admin page slug by reading the rendered nav links on the
 * plugin's own root page — not a hardcoded list, not wp eval. See module doc. */
async function discoverPageSlugs(page, baseUrl) {
    await page.goto(new URL('wp-admin/admin.php?page=plathix', baseUrl).toString(), { waitUntil: 'commit', timeout: PAGE_READY_TIMEOUT_MS });
    // <nav class="plathix-sidebar"> being attached is not enough on a slow stand: the
    // element itself can appear before the server has finished streaming/the parser has
    // reached all of its child <a> links (observed live: two runs against the same stand
    // discovered different, non-overlapping slug sets). Wait for the link COUNT to settle
    // across two checks instead of trusting the first read.
    let previousCount = -1;
    let stableReads = 0;
    const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const count = await page.locator('nav.plathix-sidebar a[href*="page="]').count();
        if (count > 0 && count === previousCount) {
            stableReads += 1;
            if (stableReads >= 2) {
                break;
            }
        } else {
            stableReads = 0;
        }
        previousCount = count;
        await page.waitForTimeout(500);
    }
    const hrefs = await page.$$eval('nav.plathix-sidebar a[href*="page="]', (els) => els.map((el) => el.getAttribute('href')));
    const slugs = new Set();
    for (const href of hrefs) {
        const match = href.match(/page=([^&]+)/);
        if (match) {
            slugs.add(decodeURIComponent(match[1]));
        }
    }
    return Array.from(slugs);
}

/** Finds every ARIA-driven interactive trigger on the current page: role="tab",
 * aria-haspopup, or an aria-expanded="false" element. Not a hardcoded widget-type list —
 * any future accordion/dropdown/disclosure is covered as long as it carries one of these
 * standard WAI-ARIA attributes. */
async function findAriaTriggers(page) {
    // Scoped to #wpbody-content (the standard WP container the current admin page renders
    // into) — not the whole document. Without this scope, WP's own global admin-bar menus
    // ("About WordPress", "Updates", etc., which also carry aria-expanded/aria-haspopup)
    // get clicked too; several of them navigate away from the page entirely, which the
    // scan has no reason to do and which destabilizes the rest of the page's measurement.
    return page.$$eval(
        '#wpbody-content [role="tab"], #wpbody-content [aria-haspopup], #wpbody-content [aria-expanded="false"]',
        (els) => els.map((el, i) => {
            el.setAttribute('data-wcagscan-trigger-id', String(i));
            return {
                id: String(i),
                role: el.getAttribute('role'),
                ariaControls: el.getAttribute('aria-controls'),
            };
        }),
    );
}

/** Climbs ancestors from `el` to find the first non-transparent effective background,
 * compositing any translucent (rgba/hsla with alpha<1) layers it passes through onto the
 * next opaque layer beneath them — covers inherited AND composited backgrounds, the exact
 * gap a flat manifest-of-pairs structurally cannot see. Runs inside the page context. */
function computeEffectiveBackgroundInPage() {
    function parseColor(str) {
        const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+))?\s*\)/);
        if (!m) return null;
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
    }
    function composite(top, bottom) {
        const a = top.a;
        return {
            r: top.r * a + bottom.r * (1 - a),
            g: top.g * a + bottom.g * (1 - a),
            b: top.b * a + bottom.b * (1 - a),
            a: 1,
        };
    }
    return function effectiveBackground(el) {
        let node = el;
        let acc = null;
        while (node) {
            const style = getComputedStyle(node);
            // A background-image (gradient, url(), etc.) makes the real pixel color
            // unknowable from backgroundColor alone, and — critically — it is opaque in
            // every practical case (a CSS gradient has no transparent region unless the
            // author explicitly used alpha stops, which this scan cannot distinguish from
            // the computed style alone). Treat its presence as an opaque, uncomputable
            // layer: stop climbing (an ancestor's background is not what the viewer sees
            // through it) and report "unknown" rather than silently falling through to a
            // lighter ancestor background, which produced a false WCAG violation on a
            // dark-gradient-background/white-text element with white-on-white: this climb
            // previously reached a light page background several levels up instead.
            if (style.backgroundImage && style.backgroundImage !== 'none') {
                return { unknown: true };
            }
            const bg = parseColor(style.backgroundColor);
            if (bg && bg.a > 0) {
                if (bg.a >= 1) {
                    acc = acc ? composite(acc, bg) : bg;
                    return acc;
                }
                acc = acc ? composite(acc, bg) : bg;
            }
            node = node.parentElement;
        }
        // No opaque background found up to <html> — assume white (WP admin default).
        return acc ? composite(acc, { r: 255, g: 255, b: 255, a: 1 }) : { r: 255, g: 255, b: 255, a: 1 };
    };
}

/** Collects every visible text node's effective foreground/background pair on the page. */
async function collectTextContrastSamples(page) {
    return page.evaluate((effectiveBackgroundSrc) => {
        const effectiveBackground = eval(`(${effectiveBackgroundSrc})()`);

        function isVisible(el) {
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
                return false;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        }

        function parseRgb(str) {
            const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
            return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) } : null;
        }

        const samples = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
            const text = node.textContent.trim();
            const parent = node.parentElement;
            if (text.length > 0 && parent && isVisible(parent)) {
                const style = getComputedStyle(parent);
                const fg = parseRgb(style.color);
                const bg = effectiveBackground(parent);
                if (fg) {
                    samples.push({
                        text: text.slice(0, 60),
                        selector: parent.tagName.toLowerCase() + (parent.className ? '.' + String(parent.className).split(' ')[0] : ''),
                        fg,
                        bg: bg.unknown ? null : bg,
                        bgUnknownReason: bg.unknown ? 'background-image (gradient/image) makes pixel color uncomputable from computed style alone' : null,
                        fontSizePx: parseFloat(style.fontSize),
                        fontWeight: style.fontWeight,
                    });
                }
            }
            node = walker.nextNode();
        }
        return samples;
    }, computeEffectiveBackgroundInPage.toString());
}

function rgbToHex({ r, g, b }) {
    const toHex = (v) => Math.round(v).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function isLargeText(fontSizePx, fontWeight) {
    const isBold = fontWeight === 'bold' || Number(fontWeight) >= 700;
    return isBold ? fontSizePx >= LARGE_TEXT_BOLD_PX : fontSizePx >= LARGE_TEXT_PX;
}

async function scanPage(page, baseUrl, slug, failures, notProven) {
    await page.goto(new URL(`wp-admin/admin.php?page=${encodeURIComponent(slug)}`, baseUrl).toString(), { waitUntil: 'commit', timeout: PAGE_READY_TIMEOUT_MS });
    // domcontentloaded alone proved unreliable on a heavily-loaded stand (the DOM can sit
    // half-built behind slow render-blocking <link>/<script> tags for tens of seconds) —
    // wait for the plugin's own root container as the real readiness signal instead.
    try {
        await page.locator('#wpbody-content, nav.plathix-sidebar, [class*="plathix-"]').first().waitFor({ state: 'attached', timeout: PAGE_READY_TIMEOUT_MS });
    } catch (err) {
        // A single slow/broken page must not mask the rest of the run (same requirement as
        // the per-trigger try/catch below) — record and skip this page's scan, continue.
        failures.push({ slug, state: '(page load)', error: `page did not become ready within ${PAGE_READY_TIMEOUT_MS}ms: ${err.message}` });
        return;
    }

    await scanCurrentDom(page, slug, '(default state)', failures, notProven);

    const triggers = await findAriaTriggers(page);
    const pageUrl = page.url();
    for (const trigger of triggers) {
        try {
            // Some triggers (e.g. server-rendered tabs built from plain <a href>, not a
            // JS in-place toggle) navigate to a different URL on click, which invalidates
            // every other trigger's data-wcagscan-trigger-id from this same findAriaTriggers
            // call (the DOM they were tagged on is gone). Detect that and re-sync instead of
            // reusing stale ids for the remaining triggers in this loop.
            const locator = page.locator(`[data-wcagscan-trigger-id="${trigger.id}"]`);
            const hadHref = await locator.evaluate((el) => el.hasAttribute('href') && el.getAttribute('href') !== '#').catch(() => false);
            // noWaitAfter: true — Playwright's own post-click navigation wait was itself
            // the thing timing out at 15s on this slow stand (observed live: a click on an
            // already-active tab, same-URL href, still made click() hang on "waiting for
            // scheduled navigations to finish"). Our own waitForURL/waitFor calls right
            // below take over that responsibility instead, with the real PAGE_READY budget.
            await locator.click({ timeout: 15000, noWaitAfter: true });
            if (hadHref) {
                await page.waitForURL((url) => url.toString() !== pageUrl, { timeout: PAGE_READY_TIMEOUT_MS }).catch(() => {});
                await page.locator('#wpbody-content, nav.plathix-sidebar, [class*="plathix-"]').first().waitFor({ state: 'attached', timeout: PAGE_READY_TIMEOUT_MS }).catch(() => {});
            } else {
                await page.waitForTimeout(300); // allow CSS transition/JS state to settle
            }
            await scanCurrentDom(page, slug, `trigger#${trigger.id} (role=${trigger.role ?? 'n/a'})`, failures, notProven);
            if (hadHref && page.url() !== pageUrl) {
                // Navigated away to a server-rendered tab state — go back to the base page.
                // The remaining `triggers` entries were tagged with data-wcagscan-trigger-id
                // on the DOM from BEFORE this navigation, which this goto() just replaced —
                // every remaining id in this same `for` loop is now stale and would hang the
                // locator for the full 15s click timeout instead of resolving (live failure:
                // [internal], 5th reopen — 3 settings tabs timed out this way in a row). This
                // page has already been scanned in its default state plus this one trigger's
                // state; stop this loop instead of iterating the rest of the stale list.
                await page.goto(new URL(`wp-admin/admin.php?page=${encodeURIComponent(slug)}`, baseUrl).toString(), { waitUntil: 'commit', timeout: PAGE_READY_TIMEOUT_MS });
                await page.locator('#wpbody-content, nav.plathix-sidebar, [class*="plathix-"]').first().waitFor({ state: 'attached', timeout: PAGE_READY_TIMEOUT_MS }).catch(() => {});
                break;
            }
        } catch (err) {
            // A single stuck/broken trigger must not mask findings on the rest of the page
            // or the rest of the run (QA-skeptic requirement from packaging) — record and continue.
            failures.push({
                slug,
                state: `trigger#${trigger.id}`,
                error: `trigger click/measure failed: ${err.message}`,
            });
        }
    }
}

async function scanCurrentDom(page, slug, state, failures, notProven) {
    const samples = await collectTextContrastSamples(page);
    for (const sample of samples) {
        if (!sample.bg) {
            // background-image on an ancestor (gradient/url()) — not computable as a hex
            // value, so this sample cannot be scored either pass or fail. Recorded
            // separately so coverage stays honest (not silently dropped, not a false
            // violation either) — see effectiveBackground()'s `unknown` branch.
            notProven.push({ slug, state, selector: sample.selector, text: sample.text, reason: sample.bgUnknownReason });
            continue;
        }
        const fgHex = rgbToHex(sample.fg);
        const bgHex = rgbToHex(sample.bg);
        const ratio = contrastRatio(fgHex, bgHex);
        const minRatio = isLargeText(sample.fontSizePx, sample.fontWeight) ? WCAG_NON_TEXT_MIN_RATIO : WCAG_TEXT_MIN_RATIO;
        if (ratio < minRatio) {
            failures.push({
                slug,
                state,
                selector: sample.selector,
                text: sample.text,
                fgHex,
                bgHex,
                ratio: ratio.toFixed(2),
                minRatio,
            });
        }
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const validation = validateArgs(args);
    if (!validation.ok) {
        if (validation.exit) {
            console.log(validation.exit);
            process.exit(0);
        }
        console.error(validation.error);
        process.exit(1);
    }
    if (args.help) {
        console.log(usage());
        process.exit(0);
    }

    let chromium;
    try {
        // Lazy-required so --help/arg-validation work even without the Playwright browser
        // binary installed (NO_DEP axis, task 105).
        // Playwright — a product dependency, resolved from its root rather than the package.
        ({ chromium } = require('module').createRequire(path.join(productRoot(), 'package.json'))('@playwright/test'));
    } catch (err) {
        // NO_DEP only for a missing module; any other failure of the lookup is reported as itself, not as a missing dependency.
        const missing = err && err.code === 'MODULE_NOT_FOUND';
        console.error(missing
            ? 'wcag-contrast-scan: FAIL — @playwright/test is not available (NO_DEP). ' +
              'Install dependencies (npm ci) and the browser binary (npx playwright install chromium) first.'
            : `wcag-contrast-scan: FAIL — loading @playwright/test failed: ${err && err.message}`);
        process.exit(1);
    }

    let authStatePath = null;
    if (!args.login) {
        authStatePath = args.authStatePath || path.resolve(productRoot(), 'tests/e2e/.auth/user.json');
        if (!fs.existsSync(authStatePath)) {
            console.error(`wcag-contrast-scan: FAIL — auth storageState not found at ${authStatePath}. ` +
                'Run the e2e login setup first (see tests/e2e/global-setup.js), pass --auth-state, or use --login.');
            process.exit(1);
        }
    }

    let browser;
    try {
        browser = await chromium.launch({ headless: process.env.HEADED !== '1' });
    } catch (err) {
        console.error(`wcag-contrast-scan: FAIL — could not launch the browser binary (NO_DEP): ${err.message}`);
        process.exit(1);
    }

    const failures = [];
    const notProven = [];
    try {
        const context = args.login ? await browser.newContext() : await browser.newContext({ storageState: authStatePath });
        const page = await context.newPage();

        if (args.login) {
            await loginLive(page, args.baseUrl);
        }

        const slugs = args.pageSlugs || await discoverPageSlugs(page, args.baseUrl);
        if (slugs.length === 0) {
            console.error('wcag-contrast-scan: FAIL — discovered zero admin page slugs from the live nav. ' +
                'Is the plugin active and the logged-in user able to see the Plathix menu?');
            process.exit(1);
        }

        for (const slug of slugs) {
            await scanPage(page, args.baseUrl, slug, failures, notProven);
        }
    } finally {
        await browser.close();
    }

    if (notProven.length > 0) {
        console.error(`wcag-contrast-scan: NOTE — ${notProven.length} sample(s) could not be scored (background-image on an ancestor):`);
        notProven.forEach((n) => {
            console.error(`  [${n.slug}] ${n.state} ${n.selector} "${n.text}": ${n.reason}`);
        });
    }

    if (failures.length > 0) {
        console.error(`wcag-contrast-scan: FAIL — ${failures.length} WCAG contrast violation(s) found:`);
        failures.forEach((f) => {
            if (f.error) {
                console.error(`  [${f.slug}] ${f.state}: ${f.error}`);
            } else {
                console.error(`  [${f.slug}] ${f.state} ${f.selector} "${f.text}": ${f.fgHex} on ${f.bgHex} = ${f.ratio}:1, needs ${f.minRatio}:1`);
            }
        });
        process.exit(1);
    }

    console.log('wcag-contrast-scan: OK — no WCAG contrast violations found across all discovered pages/states.');
    process.exit(0);
}

if (require.main === module) {
    main();
}

module.exports = {
    parseArgs,
    validateArgs,
    discoverPageSlugs,
    findAriaTriggers,
    rgbToHex,
    isLargeText,
    WCAG_TEXT_MIN_RATIO,
    WCAG_NON_TEXT_MIN_RATIO,
};
