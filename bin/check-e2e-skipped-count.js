#!/usr/bin/env node
'use strict';

// PLX-E2ESTRICT-1556 (issue #1556, acceptance item 5): CI-гейт на рост числа skipped
// в e2e-отчёте — ловит класс "новый silent test.skip() молча проехал" целиком, не
// требует Docker/стенда, не зависит от барьера #166. Структура JSON-отчёта (stats.skipped,
// suites[].specs[].tests[].status) подтверждена живым прогоном Playwright 1.62.1 во время
// паковки этого пакета, не взята из документации по памяти.

const fs = require('fs');

function collectSkippedTitles(suites, prefix = []) {
    const titles = [];
    for (const suite of suites || []) {
        const path = [...prefix, suite.title].filter(Boolean);
        for (const spec of suite.specs || []) {
            const isSkipped = (spec.tests || []).some((t) => t.status === 'skipped');
            if (isSkipped) {
                titles.push([...path, spec.title].join(' › '));
            }
        }
        titles.push(...collectSkippedTitles(suite.suites, path));
    }
    return titles;
}

function main(argv) {
    const reportPath = argv[0];
    const baselineFlagIndex = argv.indexOf('--baseline');
    const baseline = baselineFlagIndex >= 0 ? Number(argv[baselineFlagIndex + 1]) : 0;

    if (!reportPath) {
        console.error('usage: check-e2e-skipped-count.js <report.json> --baseline <N>');
        process.exit(1);
    }

    if (Number.isNaN(baseline)) {
        console.error(`check-e2e-skipped-count: --baseline value is not a number`);
        process.exit(1);
    }

    let raw;
    try {
        raw = fs.readFileSync(reportPath, 'utf8');
    } catch (err) {
        console.error(`check-e2e-skipped-count: cannot read report at ${reportPath}: ${err.message}`);
        process.exit(1);
        return;
    }

    let report;
    try {
        report = JSON.parse(raw);
    } catch (err) {
        console.error(`check-e2e-skipped-count: report at ${reportPath} is not valid JSON: ${err.message}`);
        process.exit(1);
        return;
    }

    const skippedCount = report?.stats?.skipped;
    if (typeof skippedCount !== 'number') {
        console.error('check-e2e-skipped-count: report has no numeric stats.skipped field — unexpected report shape');
        process.exit(1);
        return;
    }

    if (skippedCount > baseline) {
        const titles = collectSkippedTitles(report.suites);
        console.error(
            `check-e2e-skipped-count: ${skippedCount} skipped tests, baseline is ${baseline}. ` +
            `New silent skip(s) may be masking a regression. Skipped tests:\n` +
            titles.map((t) => `  - ${t}`).join('\n')
        );
        process.exit(1);
        return;
    }

    console.log(`check-e2e-skipped-count: ${skippedCount} skipped (baseline ${baseline}) — OK`);
    process.exit(0);
}

main(process.argv.slice(2));
