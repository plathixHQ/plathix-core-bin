#!/usr/bin/env node
'use strict';

// The mutator runs deliberately broken code, so it never starts without the memory limit (see src/js-mutate/limit.js).
if (require('../src/js-mutate/limit.js').ensureLimited()) {
  require('../src/js-mutate/js-mutate.js').main();
}
