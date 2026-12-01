#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/wp-cli-local').run(process.argv.slice(2), process.stdout, process.stderr);
