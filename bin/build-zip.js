#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/build-zip').run(process.argv.slice(2), process.stdout, process.stderr);
