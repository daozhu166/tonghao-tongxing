'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
fs.cpSync(path.join(root, 'web'), dist, { recursive: true });
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
fs.cpSync(path.join(root, 'miniprogram/assets'), path.join(dist, 'assets'), { recursive: true });
const core = fs.readFileSync(path.join(root, 'core/pilot.cjs'), 'utf8');
fs.writeFileSync(path.join(dist, 'core.js'), "(() => { const module = {}; \n" + core + "\nwindow.Pilot = module.exports;\n})();\n");
fs.writeFileSync(path.join(dist, 'runtime.js'), "window.TH_MODE = 'browser';\n");
fs.writeFileSync(path.join(dist, '.nojekyll'), '');
