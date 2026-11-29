'use strict';

// postinstall: fetches the binary now, so an install that cannot reach the release fails
// with npm's error instead of on first use. With --ignore-scripts the launcher fetches it.

const { ensureBinary } = require('./lib/platform');

ensureBinary().catch((error) => {
  console.error(`@dubusoft/toodo: ${error.message}`);
  process.exit(1);
});
