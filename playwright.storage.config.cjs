const { readdirSync } = require('node:fs');
const { join, parse } = require('node:path');

// One Playwright project per file in test/storage/backends.
const backends = readdirSync(join(__dirname, 'test/storage/backends')).filter(file => file.endsWith('.cjs')).map(file => parse(file).name);

module.exports = {
  testDir: './test/storage',
  testMatch: '*.playwright.cjs',
  outputDir: './test/storage/.results',
  timeout: 90000,
  // Tests of one backend share its server but never an account.
  fullyParallel: true,
  workers: Number(process.env.STORAGE_TEST_WORKERS || 3),
  reporter: 'list',
  use: { headless: true, trace: 'off' },
  // The SAI test server has a self-signed certificate.
  projects: backends.map(name => ({ name, use: { backendName: name, ignoreHTTPSErrors: name === 'sai' } }))
};
