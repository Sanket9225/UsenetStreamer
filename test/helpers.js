// Shared by the tests. Points every on-disk setting at a throwaway folder
// before any app module loads, so tests never touch a real configuration.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usenetstreamer-test-'));
process.env.CONFIG_DIR = dir;
process.env.NZB_CACHE_DIR = path.join(dir, 'nzb');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// Runs fn with these environment values, then restores the old ones.
async function withEnv(values, fn) {
  const previous = {};
  Object.keys(values).forEach((key) => {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  });
  try {
    return await fn();
  } finally {
    Object.keys(previous).forEach((key) => {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
}

module.exports = { withEnv, testDir: dir };
