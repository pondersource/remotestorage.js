/* global RemoteStorage */
// Runs in the browser. Everything the scenarios do goes through this small
// wrapper around the public rs.js API, so a scenario reads the same on every
// backend. Bodies cross the Playwright boundary as { text } or { base64 }.
(() => {
  const options = window.storageTestOptions || {};
  const rs = window.rs = new RemoteStorage({ changeEvents: { local: true, window: true, remote: true, conflict: true }, ...options.config });
  if (options.apiKeys) { rs.setApiKeys(options.apiKeys); }
  rs.access.claim('stress', 'rw');
  rs.caching.enable('/stress/');
  rs.caching.enable('/public/stress/');
  rs.setSyncInterval(2000);

  const client = rs.scope('/stress/');
  const publicClient = rs.scope('/public/stress/');
  const events = { errors: [], changes: [], conflicts: [] };

  function log(message) {
    const element = document.getElementById('log');
    element.textContent += message + '\n';
    element.scrollTop = element.scrollHeight;
  }
  function encode(data) {
    if (data === undefined || data === null || typeof data === 'boolean') { return undefined; }
    if (typeof data === 'string') { return { text: data }; }
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) { binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); }
      return { base64: btoa(binary) };
    }
    return { json: data };
  }
  function decode(body) {
    if ('text' in body) { return body.text; }
    return Uint8Array.from(atob(body.base64), character => character.charCodeAt(0)).buffer;
  }
  const failure = error => String(error?.message || error?.error?.message || error);
  const scoped = path => path.startsWith('/public/stress/')
    ? [publicClient, path.slice('/public/stress/'.length)] : [client, path];

  rs.on('error', error => { events.errors.push(failure(error)); log('error: ' + failure(error)); });
  rs.on('connected', () => { document.getElementById('state').textContent = 'connected to ' + rs.backend; });
  rs.on('disconnected', () => { document.getElementById('state').textContent = 'not connected'; });
  rs.on('not-connected', () => { document.getElementById('state').textContent = 'not connected'; });
  rs.on('ready', () => { window.driverReady = true; });
  client.on('change', event => {
    const entry = { origin: event.origin, path: event.relativePath, newValue: encode(event.newValue),
      oldValue: encode(event.oldValue), lastCommonValue: encode(event.lastCommonValue) };
    events.changes.push(entry);
    if (event.origin === 'conflict') {
      events.conflicts.push(entry);
      // What an app gets when it reads the file as soon as it hears of the conflict.
      client.getFile(event.relativePath, false).then(file => { entry.read = encode(file.data); });
    }
    log(event.origin + ' change: ' + event.relativePath);
  });

  window.driver = {
    events,
    async store(path, body, contentType = 'text/plain') {
      const [scope, name] = scoped(path);
      await scope.storeFile(contentType, name, decode(body));
    },
    async read(path, maxAge = false) {
      const [scope, name] = scoped(path);
      // 'default' leaves the choice between cache and storage to rs.js.
      const file = await scope.getFile(name, maxAge === 'default' ? undefined : maxAge);
      return { body: encode(file.data), contentType: file.contentType };
    },
    async list(path = '', maxAge = false) { return Object.keys(await client.getListing(path, maxAge) || {}).sort(); },
    async remove(path) { const [scope, name] = scoped(path); await scope.remove(name); },
    url(path) { const [scope, name] = scoped(path); return scope.getItemURL(name); },
    /** Documents that still have a local change, an unfinished upload or an unprocessed remote version. */
    async unsettled() {
      const paths = [];
      await rs.local.forAllNodes(node => {
        if (!node.path.endsWith('/') && (node.local || node.push || node.remote)) { paths.push(node.path); }
      });
      return paths;
    },
    async sync() { await rs.startSync(); },
    pause() { rs.stopSync(); },

    /** Uploads that rs.js holds back until the app chooses 'local' or 'remote', see docs/interrupted-writes.md. */
    async heldBack() { return (await rs.sync.listInterruptedWrites()).map(node => node.path.slice('/stress/'.length)); },
    async choose(path, choice) {
      const node = (await rs.sync.listInterruptedWrites()).find(item => item.path === '/stress/' + path);
      await rs.sync.resolveInterruptedWrite(node.path, node.push.operation.id, choice);
    },
    /** Straight to the storage, past the cache and the sync engine. */
    async remote(method, path, ...args) {
      const values = method === 'put' ? [decode(args[0]), ...args.slice(1)] : args;
      const response = await rs.remote[method]('/stress/' + path, ...values);
      return { statusCode: response.statusCode, revision: response.revision, contentType: response.contentType,
        body: path === '' || path.endsWith('/') ? Object.keys(response.body || {}).sort() : encode(response.body) };
    },
    disconnect() {
      return new Promise(resolve => { rs.on('disconnected', resolve); rs.disconnect(); });
    },
    setCaching(path, strategy) { rs.caching.set('/stress/' + path, strategy); }
  };
})();
