#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/check-archive-owner-index').run(process.argv.slice(2), process.stdout, process.stderr);
