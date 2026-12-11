'use strict';
process.env.PILOT_MODE = 'demo';
require('./build.cjs');
require('node:child_process').spawn(process.execPath, ['server/server.cjs'], { stdio: 'inherit', env: process.env });
