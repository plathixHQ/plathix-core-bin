#!/usr/bin/env node
'use strict';

require('../src/ci-wp-env-start').run(process.argv.slice(2), process.stdout, process.stderr).then((code) => {
  process.exitCode = code;
});
