const { existsSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { startProcess } = require('../servers.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

// Written by servers/atomic-setup.sh: the binary, @tomic/lib and its browser bundle.
const directory = resolve(process.env.ATOMIC_STORAGE_DIR || join(__dirname, '../servers/cache/atomic'));
const binary = process.env.ATOMIC_SERVER_BIN || join(directory, 'atomic-server');
const sdkDirectory = join(directory, 'sdk');

const parkedCreate = 'A new file whose first upload failed is never uploaded: src/atomic.ts says that Atomic cannot create ' +
  'atomically, so rs.js holds the file back, and choosing the local version is refused too.';

const twoHeads = 'The first upload and its retry both arrive, as two competing revisions. ' +
  'From then on every read and write of the file gets a 409, and nothing can merge them.';

module.exports = {
  server: 'AtomicServer 0.42.6, the real server',
  unavailable: () => existsSync(binary) && existsSync(join(sdkDirectory, 'index.mjs')) ? undefined
    : 'AtomicServer is not installed. Run `test/storage/servers/atomic-setup.sh`.',

  async start({ workerIndex }) {
    const port = 18500 + workerIndex;
    const origin = 'http://localhost:' + port;
    const data = await mkdtemp(join(tmpdir(), 'rs-atomic-'));
    const sdk = createRequire(join(directory, 'package.json'))('@tomic/lib');
    await sdk.LoroLoader.initializeLoro();
    // Not every machine has IPv6, which is what the server listens on by default.
    const stop = await startProcess(binary, ['--port', String(port), '--data-dir', join(data, 'data'),
      '--config-dir', join(data, 'config'), '--cache-dir', join(data, 'cache')],
    { url: origin, env: { ...process.env, ATOMIC_IP: '0.0.0.0', RUST_LOG: 'warn' } });
    const handle = { stop, data, origin, sdk, assets: { '/atomic-sdk/': sdkDirectory } };
    const { status } = await fetch(origin);
    if (status !== 200) { await module.exports.stop(handle); throw new Error('AtomicServer answers ' + status); }
    return handle;
  },
  async stop({ stop, data }) {
    await stop();
    await rm(data, { recursive: true, force: true });
  },

  /** A new person with one private drive. */
  async createAccount({ sdk, origin }) {
    const { core, server } = sdk;
    const keys = await sdk.Agent.generateKeyPair();
    const { subject } = sdk.agentSubjectFromPublicKey(keys.publicKey);
    const store = new sdk.Store({ agent: new sdk.Agent(new sdk.JSCryptoProvider(keys.privateKey), subject), requireOnlineWrites: true,
      commitTransport: commit => new sdk.Client().postCommit(commit, origin + '/commit') });
    const drive = await store.newResource({ isA: server.classes.drive, noParent: true, propVals: {
      [core.properties.name]: 'Storage test', [core.properties.read]: [subject], [core.properties.write]: [subject] } });
    // Set only now: a store that knows a server looks up every property on atomicdata.dev first.
    store.setServerUrl(origin, { connect: false });
    await drive.save();
    return { drive };
  },

  async prepare({ page }) {
    // rs.js looks for the SDK loader while RemoteStorage is constructed, so
    // set it at the moment the bundle assigns window.RemoteStorage.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'RemoteStorage', { configurable: true, set(value) {
        Object.defineProperty(window, 'RemoteStorage', { value, writable: true });
        value.Atomic.loadSDK = () => import(location.origin + '/atomic-sdk/index.mjs');
      } });
    });
  },

  async connect({ page, handle, account }) {
    const { sdk, origin } = handle;
    const { read, write } = sdk.core.properties;
    const publicKey = await page.evaluate(async ({ server, drive }) => {
      window.atomicRequest = await window.rs.atomic.requestAppKey(server, { drive, signal: new AbortController().signal });
      return window.atomicRequest.publicKey;
    }, { server: origin, drive: account.drive.subject });
    // What the approval page in the Atomic app does when the user allows "Read and edit".
    const { subject } = sdk.agentSubjectFromPublicKey(publicKey);
    for (const right of [read, write]) {
      await account.drive.set(right, [...account.drive.getSubjects(right), subject], false);
    }
    await account.drive.save();
    await page.evaluate(() => window.atomicRequest.waitForGrant());
  },

  isStorage: (url, { origin }) => url.startsWith(origin + '/'),

  // The SDK stops calling a server for 30 seconds after a failed request, unless
  // the browser reports that it is back online. So go offline the way a browser does.
  goOffline: ({ context }) => context.setOffline(true),
  goOnline: async device => {
    await device.setFault(undefined);
    await device.context.setOffline(false);
  },

  known: {
    // The Atomic adapter keeps __proto__ in its listings.
    ...sharedBugsExcept('name with a JavaScript object property',
      'the answer to an upload is lost, and then the other browser changes the file'),
    'name with quotes, backslash and angle brackets': 'src/document-ledger.ts refuses names with a backslash, and rs.js then retries forever.',
    'create, edit and delete while offline': parkedCreate,
    'the storage answers 429 to an upload': parkedCreate,
    'the storage answers 500 to an upload': parkedCreate,
    'the storage answers 503 to an upload': parkedCreate,
    'reload in the middle of an upload': twoHeads,
    'the storage answers 503 to an edit': twoHeads,
    'disconnect clears this browser and connecting again brings the data back':
      'Without a page load in between, rs.js does not start fetching the cached folders again (caching.resetActivationHandler).'
  }
};
