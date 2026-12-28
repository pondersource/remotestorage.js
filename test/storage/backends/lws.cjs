const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { startProcess } = require('../servers.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

// The same checkout, patches and build as test/fixtures/lws-server/README.md describes.
const checkout = resolve(process.env.LWS_SERVER_DIR || join(__dirname, '../../../.lws-server'));
const jar = join(checkout, 'target/lws-server.jar');
const javaHome = process.env.LWS_JAVA_HOME || process.env.JAVA_HOME;
const java = javaHome ? join(javaHome, 'bin/java') : 'java';

function unavailable() {
  if (!existsSync(jar)) {
    return 'The LWS server is not built. Follow test/fixtures/lws-server/README.md (add -DskipTests to skip its own tests) ' +
      'and set LWS_SERVER_DIR to the checkout. Missing: ' + jar;
  }
  const result = spawnSync(java, ['-version'], { encoding: 'utf8' });
  const version = /version "(\d+)/.exec(result.stderr || '')?.[1];
  return Number(version) >= 25 ? undefined
    : 'The LWS server needs Java 25 or newer, found ' + (version || 'none') + '. Set LWS_JAVA_HOME to a JDK 25 directory.';
}

/** The URLs of everything in the storage root. */
async function rootItems(origin) {
  const response = await fetch(origin + '/', { headers: { Accept: 'application/lws+json' } });
  if (!response.ok) { throw new Error('Cannot list the LWS storage: ' + response.status); }
  return (await response.json()).items.map(item => new URL(item.id, origin).href);
}

const refusedName = 'The LWS part of rs.js refuses names with ?, #, \\ or a % that is not a valid escape. ' +
  'The file stays on the device, and the only error is "Network request failed".';

const backend = module.exports = {
  server: 'ebremer/lws-server at 97e8ace5 with our two patches, a real LWS server, without a login',
  unavailable,

  async start({ workerIndex }) {
    const port = 18300 + workerIndex;
    const origin = 'http://localhost:' + port;
    // Without a login the server refuses to allow every origin (CORS), so the app needs a known address.
    backend.appPort = 18350 + workerIndex;
    const data = await mkdtemp(join(tmpdir(), 'rs-lws-'));
    const stop = await startProcess(java, ['-Dserver.address=127.0.0.1', '-Dlws.base-uri=' + origin + '/',
      '-Dlws.listen-port=' + port, '-Dlws.data-dir=' + data, '-Dlws.dev.open=true', '-Dlws.public-read=true',
      '-Dlws.oauth.enabled=false', '-Dlws.oauth.trusted-issuers=',
      '-Dlws.cors.allowed-origins=http://localhost:' + backend.appPort, '-jar', jar], { url: origin, timeout: 150000 });
    return { stop, data, origin };
  },
  async stop({ stop, data }) {
    await stop();
    await rm(data, { recursive: true, force: true });
  },

  /**
   * One server holds one storage, and starting Java for every test is slow. A worker runs
   * one test at a time, so a new account is the same storage after deleting everything.
   */
  async createAccount({ origin }) {
    for (let attempt = 0; attempt < 5; attempt++) {
      // All pages of the listing disappear in turn. rs.js puts every file directly in the root.
      const items = await rootItems(origin);
      if (!items.length) { return {}; }
      for (const item of items) {
        const etag = (await fetch(item, { method: 'HEAD' })).headers.get('etag');
        const response = await fetch(item, { method: 'DELETE', headers: etag ? { 'If-Match': etag } : {} });
        if (!response.ok && response.status !== 404) { throw new Error('Cannot empty the LWS storage: ' + response.status + ' ' + item); }
      }
    }
    throw new Error('The LWS storage is not empty after deleting its files.');
  },

  async connect({ page, handle }) {
    await page.evaluate(async address => {
      window.rs.lws.setStorageURL(address);
      await window.rs.lws.connect();
    }, handle.origin + '/');
  },
  // rs.js saves the address only. The app has to call connect() after a reload.
  keepsLogin: false,

  isStorage: (url, { origin }) => url.startsWith(origin + '/'),

  known: {
    // The LWS listing is an object without a prototype, so it keeps __proto__.
    ...sharedBugsExcept('name with a JavaScript object property'),
    'name with URL characters': refusedName,
    'name with text that looks percent-encoded': refusedName,
    'name with quotes, backslash and angle brackets': refusedName,
    'folder with an awkward name': refusedName,
    'content type with parameters': 'This server reads JSON-LD as RDF and returns it as Turtle, so the original bytes and type are gone.',
    'two tabs of one browser write at the same moment': 'The first writes of two tabs or browsers can each create an index file. ' +
      'After that rs.js refuses to sync this storage.',
    'disconnect clears this browser and connecting again brings the data back':
      'After a disconnect, rs.js downloads nothing until the page is reloaded or the app calls caching.enable() again.'
  }
};
