'use strict';

/**
 * The single place that decides what the outcome of a mutation run is. The mutator, CI and the canary read the exit code
 * this function computed; there is no second place where "success" is counted again.
 *
 * Codes: 0 — every mutant caught; 1 — survivors or unchecked mutants (INVALID); 2 — the run proved nothing (no report, a
 * broken report, a tool failure, jest died on a mutant, an empty set, counts that do not add up). Code 2 is red in every mode
 * and never passes for "survived": a tool failure cannot be taken for a success or for a caught mutant.
 */

const COUNTS = ['total', 'caught', 'survived', 'invalid', 'crashed'];

/**
 * @param {*} report { total, caught, survived, invalid, crashed, toolError }; caught includes mutants killed by timeout
 * @param {{expectNonEmpty?: boolean}} [options] expectNonEmpty: an empty set is not a success (explicit files or `--all`)
 * @returns {{exitCode: 0|1|2, reason: string}}
 */
function verdict(report, { expectNonEmpty = true } = {}) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return { exitCode: 2, reason: 'no report' };
  }
  if (typeof report.toolError === 'string' && report.toolError !== '') {
    return { exitCode: 2, reason: `tool failure: ${report.toolError}` };
  }
  if (report.toolError !== null && report.toolError !== undefined) {
    return { exitCode: 2, reason: 'tool failure: the toolError field is not a string' };
  }
  for (const key of COUNTS) {
    if (!Number.isInteger(report[key]) || report[key] < 0) {
      return { exitCode: 2, reason: `the report cannot be read: field ${key}` };
    }
  }
  if (report.total !== report.caught + report.survived + report.invalid + report.crashed) {
    return { exitCode: 2, reason: 'counts do not add up: total ≠ caught + survived + invalid + crashed' };
  }
  if (report.crashed > 0) {
    // jest died on a mutant (a signal, no result): "the mutant killed the process" cannot be told from "the environment
    // failed", so such a mutant is not counted as caught.
    return { exitCode: 2, reason: `jest died on ${report.crashed} mutants: they are not counted as caught` };
  }
  if (expectNonEmpty && report.total === 0) {
    return { exitCode: 2, reason: 'nothing was checked: there is not a single mutant' };
  }
  if (report.survived > 0 || report.invalid > 0) {
    return { exitCode: 1, reason: `survived ${report.survived}, unchecked ${report.invalid}` };
  }
  return { exitCode: 0, reason: 'every mutant was caught' };
}

module.exports = { verdict };
