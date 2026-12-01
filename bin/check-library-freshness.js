#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/check-library-freshness').run(process.argv.slice(2), process.stdout, process.stderr);
