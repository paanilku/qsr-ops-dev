'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testDirs = ['tests/unit', 'tests/integration', 'tests/security'];
const testFiles = [];

for (const dir of testDirs) {
  const fullDir = path.resolve(process.cwd(), dir);
  if (!fs.existsSync(fullDir)) {
    console.error(`ERROR: Required test directory missing: ${dir}`);
    process.exit(1);
  }
  const entries = fs
    .readdirSync(fullDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => path.join(dir, f));
  testFiles.push(...entries);
}

if (testFiles.length === 0) {
  console.error('ERROR: No test files discovered. Failing instead of silently passing.');
  process.exit(1);
}

console.log(`Discovered ${testFiles.length} test files.`);
const result = spawnSync(process.execPath, ['--test', ...testFiles], {
  stdio: 'inherit',
  env: process.env,
});

process.exit(result.status === null ? 1 : result.status);
