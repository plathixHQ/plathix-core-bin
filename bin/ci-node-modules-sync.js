#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/ci-node-modules-sync').run(process.argv.slice(2), process.stdout, process.stderr);
