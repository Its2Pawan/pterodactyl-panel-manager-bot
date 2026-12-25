'use strict';

/**
 * Syntax-checks every JavaScript file under src/ (plus deploy-commands.js)
 * with `node --check`. Exits non-zero if any file fails.
 *
 * Usage: npm run check   (or: node scripts/check.js)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rootDir = path.join(__dirname, '..');

function collectJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }
  return files;
}

function main() {
  const srcDir = path.join(rootDir, 'src');
  const files = fs.existsSync(srcDir) ? collectJsFiles(srcDir) : [];

  const deployFile = path.join(rootDir, 'deploy-commands.js');
  if (fs.existsSync(deployFile)) files.push(deployFile);

  files.sort();

  if (files.length === 0) {
    console.error('[check] No JavaScript files found under src/.');
    process.exit(1);
  }

  let failures = 0;

  for (const file of files) {
    const relative = path.relative(rootDir, file);
    const result = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf8',
    });

    if (result.status === 0) {
      console.log(`[check] OK    ${relative}`);
    } else {
      failures += 1;
      console.error(`[check] FAIL  ${relative}`);
      if (result.stderr) console.error(result.stderr.trim());
    }
  }

  if (failures > 0) {
    console.error(`[check] ${failures} of ${files.length} file(s) failed syntax check.`);
    process.exit(1);
  }

  console.log(`[check] All ${files.length} file(s) passed syntax check.`);
}

main();
