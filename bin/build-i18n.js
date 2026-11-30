#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/build-i18n').run(process.argv.slice(2), process.stdout, process.stderr);
