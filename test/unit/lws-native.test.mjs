import { expect } from 'chai';
import { createRequire } from 'node:module';
import LWS from '../../build/lws.js';

const require = createRequire(import.meta.url);

describe('LWS native connection', () => {
  let server, realFetch, inMemory;

  beforeEach(async () => {
    inMemory = process.env.LWS_IN_MEMORY;
    process.env.LWS_IN_MEMORY = '1';
    server = await require('../lws-server.cjs').createServer();
    realFetch = globalThis.fetch;
    globalThis.fetch = server.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (inMemory === undefined) { delete process.env.LWS_IN_MEMORY; } else { process.env.LWS_IN_MEMORY = inMemory; }
  });

  const failure = promise => promise.then(() => undefined, error => error.message);

  it('gives data modules the container and a scoped fetch until the user disconnects', async () => {
    const lws = new LWS({ remote: { connected: false }, local: {}, _emit() {}, setBackend() {}, _fireReady() {} });
    expect(await failure(lws.getNativeConnection())).to.match(/not connected/);
    lws.setStorageURL(server.base + '/storage');
    await lws.connect();

    const native = await lws.getNativeConnection();
    expect(native.backend).to.equal('lws');
    expect(native.root).to.equal(lws.href);
    const created = await native.fetch(native.root, { method: 'POST', body: '<#it> a <https://schema.org/Event> .',
      headers: { 'Content-Type': 'text/turtle' } });
    expect(created.status).to.equal(201);
    const address = new URL(created.headers.get('Location'), native.root);
    expect(await (await native.fetch(address)).text()).to.contain('schema.org/Event');
    expect(await failure(native.fetch('https://elsewhere.example/'))).to.match(/another origin/);

    lws.configure({ token: null });
    expect(await failure(native.fetch(address))).to.match(/was closed/);
  });
});
