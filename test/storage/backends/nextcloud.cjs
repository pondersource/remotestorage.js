const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { cp, mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { startProcess } = require('../servers.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

const directory = process.env.NEXTCLOUD_DIR || '';
const server = join(directory, 'server');
const password = 'storage-test-password';

// PHP does not stop its worker processes when the main one is stopped, so run
// them all in one process group and let the shell stop the whole group.
const runGroup = 'trap "trap : TERM; kill -TERM 0; wait; exit" TERM; "$@" & wait';

const changedType = 'Nextcloud answers text/plain;charset=UTF-8 for a file stored as text/plain, so after an unanswered ' +
  'upload rs.js does not recognise its own version or the unchanged old one, and reports a conflict.';

const known = {
  ...sharedBugsExcept('name with a JavaScript object property'),
  'name with quotes, backslash and angle brackets': 'Nextcloud refuses a backslash in a file name.',
  'create, edit and delete while offline': changedType,
  'offline edits survive a reload': changedType,
  'reload in the middle of an upload': changedType,
  'the answer to an upload is lost: new file': changedType,
  'the answer to an upload is lost: edit': changedType,
  'the storage answers 503 to an edit': changedType,
  'both make the same edit: no lasting difference': changedType
};

module.exports = {
  server: 'Nextcloud 34 with the remoteStorage app 0.3.2, both real, on PHP\'s built-in web server and SQLite',
  unavailable: () => directory && existsSync(join(directory, 'ready')) ? undefined
    : 'Run `test/storage/servers/nextcloud-setup.sh <directory>` and set NEXTCLOUD_DIR to that directory.',

  async start({ workerIndex }) {
    const host = 'localhost:' + (18400 + workerIndex);
    const origin = 'http://' + host;
    const data = await mkdtemp(join(tmpdir(), 'rs-nextcloud-'));
    await cp(join(directory, 'template'), data, { recursive: true });
    await mkdir(join(data, 'sessions'));
    const env = { ...process.env, NEXTCLOUD_CONFIG_DIR: join(data, 'config'), PHP_CLI_SERVER_WORKERS: '6' };
    const stop = await startProcess('sh', ['-c', runGroup, 'sh', 'php',
      '-d', 'memory_limit=512M', '-d', 'session.save_path=' + join(data, 'sessions'),
      '-S', host, '-t', server, join(__dirname, '../servers/nextcloud-router.php')],
    { url: origin + '/status.php', env, detached: true });
    return { stop, data, env, host, origin };
  },
  async stop({ stop, data }) {
    await stop();
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  },

  async createAccount({ env }) {
    const name = 'u' + randomUUID().slice(0, 8);
    await promisify(execFile)('php', [join(server, 'occ'), 'user:add', '--password-from-env', name],
      { env: { ...env, OC_PASS: password } });
    return { name };
  },

  async connect({ page, handle, account }) {
    await page.evaluate(address => window.rs.connect(address), account.name + '@' + handle.host);
    await page.waitForURL(url => url.origin === handle.origin);
    // After a disconnect the browser is still logged in to Nextcloud itself.
    const user = page.locator('#user');
    const allow = page.locator('#remotestorage-allow');
    await user.or(allow).first().waitFor();
    if (await user.isVisible()) {
      await user.fill(account.name);
      await page.locator('#password').fill(password);
      await page.locator('button[type=submit]').first().click();
    }
    await allow.click();
    await page.waitForURL(url => url.origin !== handle.origin);
    await page.waitForFunction(() => window.driverReady && window.rs.remote.connected);
  },

  isStorage: (url, { origin }) => url.startsWith(origin + '/remote.php/dav/files/'),

  known
};
