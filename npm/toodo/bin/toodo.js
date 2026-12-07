#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const { ensureBinary, REINSTALL } = require('../lib/platform');

ensureBinary().then(
  (bin) => {
    const result = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' });
    if (result.error) {
      console.error(`toodo: could not run ${bin}: ${result.error.message}. Reinstall with: ${REINSTALL}`);
      process.exit(1);
    }
    if (result.signal) process.kill(process.pid, result.signal);
    else process.exit(result.status === null ? 1 : result.status);
  },
  (error) => {
    console.error(`toodo: ${error.message}`);
    process.exit(1);
  },
);
