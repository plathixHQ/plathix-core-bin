#!/usr/bin/env node
'use strict';

process.exitCode = require('../src/stand-cli-token-smoke').run(process.argv.slice(2), process.stdout, process.stderr);
