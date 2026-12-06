'use strict';

/**
 * A jest reporter for the mutator: `onRunComplete` is called synchronously BEFORE the process exits, red `--bail` runs
 * included, so the outcome is always written. `--json`/`--outputFile` and a results processor are lost together with the
 * process on a red run — without this reporter "the tests went red" could not be told from "jest crashed". The mutator passes
 * the file path in `JS_MUTATE_RESULT`.
 */

const fs = require('node:fs');

module.exports = class JsMutateResultReporter {
  onRunComplete(_contexts, results) {
    const file = process.env.JS_MUTATE_RESULT;
    if (file) {
      fs.writeFileSync(file, JSON.stringify({
        numFailedTests: results.numFailedTests,
        numFailedTestSuites: results.numFailedTestSuites,
        numRuntimeErrorTestSuites: results.numRuntimeErrorTestSuites,
        numTotalTests: results.numTotalTests,
      }));
    }
  }
};
