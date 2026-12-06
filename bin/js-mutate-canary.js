#!/usr/bin/env node
'use strict';

// The canary starts the mutator many times; it runs under the same memory limit (see src/js-mutate/limit.js).
if (require('../src/js-mutate/limit.js').ensureLimited()) {
  require('../src/js-mutate/canary.js').main();
}
