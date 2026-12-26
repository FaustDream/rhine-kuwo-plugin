'use strict';
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const CLI = 'C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/plugin-control-cli.cjs';
const ROOT = __dirname;
const VERSION = '0.4.0';
const PKG = path.join(ROOT, 'kuwo-' + VERSION + '.rhineplugin');
const STAGED = path.join(ROOT, '.validate-staged');
const SCRATCH = path.join(ROOT, '.validate-scratch');
fs.rmSync(STAGED, { recursive: true, force: true });
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

function call(request) {
  const out = execFileSync(process.execPath, [CLI], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 30000,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

const base = { clientVersion: '2.1.0', platform: 'windows' };
const validate = call({
  ...base,
  control: 'plugins.validate',
  kind: 'package',
  path: PKG,
  stagedPath: STAGED,
  expected: { id: 'kuwo', version: VERSION },
});
console.log('VALIDATE', JSON.stringify(validate, null, 2));
if (validate.error) process.exit(1);

const init = call({
  ...base,
  control: 'plugins.initialize',
  path: STAGED,
  requireDeclarations: true,
  scratchPath: SCRATCH,
  expected: { id: 'kuwo', version: VERSION },
});
console.log('INITIALIZE', JSON.stringify(init, null, 2));
