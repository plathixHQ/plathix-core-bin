#!/usr/bin/env node
'use strict';

require('../src/ci-node-modules-slice')
  .run(process.argv.slice(2), process.stdout, process.stderr)
  .then((code) => {
    process.exitCode = code;
  });
