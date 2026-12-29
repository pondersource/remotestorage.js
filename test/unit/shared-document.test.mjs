import 'mocha';
import { createServer } from 'node:http';
import * as chai from 'chai';
import { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import '../helpers/memoryStorage.mjs';
import { BaseClient } from '../../build/baseclient.js';
import WireClient from '../../build/wireclient.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Solid } from '../../build/solid.js';
import { SharedDocument } from '../../build/shared-document.js';

chai.use(chaiAsPromised);

const ADDRESS = 'https://alice.example/public/chess/games/42';

function reply (body, { status = 200, type = 'application/json', etag, url = ADDRESS } = {}) {
  const headers = { 'Content-Type': type };
  if (etag) { headers.ETag = etag; }
  const response = new Response(body, { status, headers });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

describe('SharedDocument', function () {
  let fetchStub;

  beforeEach(() => { fetchStub = sinon.stub(globalThis, 'fetch'); });
  afterEach(() => { sinon.restore(); });

  describe('addresses', () => {
    for (const address of ['http://alice.example/public/a', 'javascript:alert(1)', 'file:///etc/passwd', 'not a url',
      'https://user:pass@alice.example/public/a', 'https://alice.example/public/folder/', 'https://alice.example/public/a#k=1']) {
      it('refuses ' + address, () => {
        expect(() => RemoteStorage.openShared(address)).to.throw('shared address');
        expect(fetchStub.called).to.equal(false);
      });
    }

    it('allows http on localhost, for development', () => {
      expect(RemoteStorage.openShared('http://localhost:8000/a').address).to.equal('http://localhost:8000/a');
    });
  });

  describe('get', () => {
    it('reads text without sending credentials, a referrer or custom headers', async () => {
      fetchStub.resolves(reply('{"moves":["e4"]}', { etag: '"rev-1"' }));
      const file = await RemoteStorage.openShared(ADDRESS).get();
      expect(file).to.deep.equal({ data: '{"moves":["e4"]}', contentType: 'application/json', revision: 'rev-1' });
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.equal(ADDRESS);
      expect(options).to.include({ credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-cache' });
      expect(options.headers).to.equal(undefined);
    });

    it('preserves binary content', async () => {
      const bytes = [0, 255, 128, 65];
      fetchStub.resolves(reply(new Uint8Array(bytes), { type: 'image/png' }));
      const { data } = await new SharedDocument(ADDRESS).get();
      expect([...new Uint8Array(data)]).to.deep.equal(bytes);
    });

    it('decodes the charset the server names, and survives an unknown one', async () => {
      fetchStub.onFirstCall().resolves(reply(new Uint8Array([233]), { type: 'text/plain; charset=iso-8859-1' }));
      fetchStub.onSecondCall().resolves(reply('é', { type: 'text/plain; charset=nonsense' }));
      const doc = new SharedDocument(ADDRESS);
      expect((await doc.get()).data).to.equal('é');
      expect((await doc.get()).data).to.equal('é');
    });

    it('returns undefined when there is no document', async () => {
      fetchStub.resolves(reply('', { status: 404 }));
      expect(await new SharedDocument(ADDRESS).get()).to.equal(undefined);
    });

    it('rejects on other failures', async () => {
      fetchStub.resolves(reply('', { status: 403 }));
      await expect(new SharedDocument(ADDRESS).get()).to.be.rejectedWith('HTTP 403');
    });

    it('stops reading a document that is too large', async () => {
      const cancel = sinon.spy();
      const endless = new ReadableStream({ pull: c => c.enqueue(new Uint8Array(1000)), cancel });
      fetchStub.resolves(reply(endless));
      await expect(new SharedDocument(ADDRESS, { maxSize: 5000 }).get()).to.be.rejectedWith('larger than 5000 bytes');
      expect(cancel.calledOnce).to.equal(true);
    });

    it('refuses content that was redirected to an insecure URL', async () => {
      fetchStub.resolves(reply('x', { url: 'http://elsewhere.example/a' }));
      await expect(new SharedDocument(ADDRESS).get()).to.be.rejectedWith('insecure');
    });
  });

  describe('onChange', () => {
    let clock, originalDocument;
    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Other suites leave a partial document behind
      originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
      delete globalThis.document;
    });
    afterEach(() => {
      clock.restore();
      delete globalThis.document;
      if (originalDocument) { Object.defineProperty(globalThis, 'document', originalDocument); }
    });

    it('reports each new version once, and the removal', async () => {
      let current = () => reply('one');
      fetchStub.callsFake(async () => current());
      const seen = [];
      const doc = new SharedDocument(ADDRESS);
      await doc.get();
      const stop = doc.onChange(file => seen.push(file?.data), { interval: 5000 });
      await clock.tickAsync(5000);
      expect(seen).to.deep.equal([]); // already read with get()
      current = () => reply('two');
      await clock.tickAsync(10000);
      expect(seen).to.deep.equal(['two']);
      current = () => reply('', { status: 404 });
      await clock.tickAsync(5000);
      expect(seen).to.deep.equal(['two', undefined]);
      stop();
      const calls = fetchStub.callCount;
      await clock.tickAsync(60000);
      expect(fetchStub.callCount).to.equal(calls);
    });

    it('finds a document that is uploaded later', async () => {
      fetchStub.onFirstCall().resolves(reply('', { status: 404 }));
      fetchStub.onSecondCall().resolves(reply('one'));
      const callback = sinon.spy();
      const stop = new SharedDocument(ADDRESS).onChange(callback, { interval: 2000 });
      await clock.tickAsync(2000);
      stop();
      expect(callback.calledOnce).to.equal(true);
      expect(callback.firstCall.args[0].data).to.equal('one');
    });

    it('does not report a read that finishes after stopping', async () => {
      let finish;
      fetchStub.returns(new Promise(resolve => { finish = resolve; }));
      const callback = sinon.spy();
      const stop = new SharedDocument(ADDRESS).onChange(callback);
      await clock.tickAsync(0);
      stop();
      finish(reply('one'));
      await clock.tickAsync(20000);
      expect(callback.called).to.equal(false);
      expect(fetchStub.calledOnce).to.equal(true);
    });

    it('slows down while checks fail, then recovers', async () => {
      fetchStub.rejects(new Error('offline'));
      const callback = sinon.spy(), onError = sinon.spy();
      const stop = new SharedDocument(ADDRESS).onChange(callback, { interval: 2000, onError });
      await clock.tickAsync(0);
      expect(fetchStub.callCount).to.equal(1);
      await clock.tickAsync(3999);
      expect(fetchStub.callCount).to.equal(1);
      await clock.tickAsync(1);
      expect(fetchStub.callCount).to.equal(2);
      expect(onError.callCount).to.equal(2);
      fetchStub.callsFake(async () => reply('back'));
      await clock.tickAsync(8000);
      expect(callback.calledOnce).to.equal(true);
      await clock.tickAsync(2000);
      expect(fetchStub.callCount).to.equal(4);
      stop();
    });

    it('reports that checks succeed again when nothing changed', async () => {
      fetchStub.callsFake(async () => reply('same'));
      const events = [];
      const stop = new SharedDocument(ADDRESS).onChange(() => events.push('change'), {
        interval: 2000,
        onError: () => events.push('error'),
        onSuccess: () => events.push('success')
      });
      await clock.tickAsync(0);
      fetchStub.onSecondCall().rejects(new Error('offline'));
      await clock.tickAsync(2000);
      await clock.tickAsync(4000);
      stop();
      expect(events).to.deep.equal(['success', 'change', 'error', 'success']);
    });

    it('keeps checking when a handler throws', async () => {
      const log = sinon.stub(console, 'error');
      let n = 0;
      fetchStub.callsFake(async () => reply('v' + n++));
      const callback = sinon.stub().throws(new Error('bug in the app'));
      const stop = new SharedDocument(ADDRESS).onChange(callback, { interval: 2000 });
      await clock.tickAsync(4000);
      stop();
      expect(callback.callCount).to.equal(3);
      expect(log.callCount).to.equal(3);
    });

    it('pauses while the page is hidden and checks when it is shown', async () => {
      const page = globalThis.document = Object.assign(new EventTarget(), { hidden: true });
      fetchStub.callsFake(async () => reply('one'));
      const callback = sinon.spy();
      const stop = new SharedDocument(ADDRESS).onChange(callback, { interval: 2000 });
      await clock.tickAsync(10000);
      expect(fetchStub.called).to.equal(false);
      page.hidden = false;
      page.dispatchEvent(new Event('visibilitychange'));
      await clock.tickAsync(0);
      expect(callback.calledOnce).to.equal(true);
      stop();
    });

    it('refuses intervals under two seconds', () => {
      const doc = new SharedDocument(ADDRESS);
      for (const interval of [0, 1999, NaN]) {
        expect(() => doc.onChange(() => undefined, { interval })).to.throw('at least 2000');
      }
    });
  });
});

describe('sharing from a connected storage', function () {
  function storage (backend, remote) {
    const rs = { backend, remote: { connected: true, ...remote }, onChange () {},
      canShare: RemoteStorage.prototype.canShare };
    Object.defineProperty(rs, 'connected', { get () { return this.remote.connected; } });
    return rs;
  }

  it('says no before a storage is connected', () => {
    expect(storage('remotestorage', { connected: false, sharesPublicDocuments: true }).canShare())
      .to.deep.equal({ ok: false, reason: 'No storage is connected.' });
  });

  for (const backend of ['dropbox', 'googledrive', 'onedrive', 'lws', 'nextgraph', 'atomic', 'sai']) {
    it('explains why ' + backend + ' cannot share, and does not touch the storage', async () => {
      const getItemURL = sinon.spy();
      const rs = storage(backend, { getItemURL });
      const { ok, reason } = rs.canShare();
      expect(ok).to.equal(false);
      expect(reason).to.not.include('The connected storage');
      await expect(new BaseClient(rs, '/public/chess/').share('a')).to.be.rejectedWith(reason);
      expect(getItemURL.called).to.equal(false);
    });
  }

  it('refuses private documents and folders', async () => {
    const rs = storage('remotestorage', { sharesPublicDocuments: true, href: 'https://alice.example' });
    await expect(new BaseClient(rs, '/chess/').share('a')).to.be.rejectedWith('/public folder');
    await expect(new BaseClient(rs, '/publicity/').share('a')).to.be.rejectedWith('/public folder');
    await expect(new BaseClient(rs, '/public/chess/').share('games/')).to.be.rejectedWith('Not a document');
  });

  it('grants public read access on Solid', async () => {
    const solid = Object.create(Solid.prototype);
    Object.assign(solid, { connected: true, sharesPublicDocuments: true, selectedPodURL: 'https://pod.example/' });
    const grant = sinon.stub(solid, 'setPublicAccess').resolves({ read: true });
    const rs = storage('solid');
    rs.remote = solid;
    expect(await new BaseClient(rs, '/public/chess/').share('games/a b')).to.equal('https://pod.example/public/chess/games/a%20b');
    expect(grant.calledOnce).to.equal(true);
  });
});

describe('two people on different storages', function () {
  const servers = [];

  // The parts of a remoteStorage server that sharing depends on
  async function serve (token) {
    const documents = new Map();
    const requests = [];
    const server = createServer(async (req, res) => {
      const authorized = req.headers.authorization === 'Bearer ' + token;
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (!authorized && !(req.method === 'GET' && req.url.startsWith('/public/'))) { res.writeHead(401).end(); return; }
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const chunk of req) { chunks.push(chunk); }
        const etag = '"' + requests.length + '"';
        documents.set(req.url, { body: Buffer.concat(chunks), type: req.headers['content-type'], etag });
        res.writeHead(201, { ETag: etag }).end();
        return;
      }
      const doc = documents.get(req.url);
      if (!doc) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': doc.type, ETag: doc.etag }).end(doc.body);
    });
    await new Promise(resolve => server.listen(0, 'localhost', resolve));
    servers.push(server);
    return { href: 'http://localhost:' + server.address().port, requests };
  }

  function player (href, token) {
    const rs = { backend: 'remotestorage', _emit () {}, onChange () {}, canShare: RemoteStorage.prototype.canShare };
    rs.remote = new WireClient(rs);
    rs.remote.configure({ userAddress: 'player@localhost', href, token, storageApi: 'draft-dejong-remotestorage-22' });
    rs.connected = true;
    rs.access = { checkPathPermission: () => true };
    rs.put = rs.remote.put.bind(rs.remote);
    return new BaseClient(rs, '/public/chess/');
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('each writes to their own storage and reads the other one\'s moves', async () => {
    const aliceServer = await serve('alice-token'), bobServer = await serve('bob-token');
    const alice = player(aliceServer.href, 'alice-token'), bob = player(bobServer.href, 'bob-token');

    const aliceAddress = await alice.share('games/42'), bobAddress = await bob.share('games/42');
    const aliceSeenByBob = RemoteStorage.openShared(aliceAddress), bobSeenByAlice = RemoteStorage.openShared(bobAddress);
    expect(await aliceSeenByBob.get()).to.equal(undefined);

    await alice.storeFile('application/json', 'games/42', '["e4"]');
    expect((await aliceSeenByBob.get()).data).to.equal('["e4"]');
    await bob.storeFile('application/json', 'games/42', '["e5"]');
    expect((await bobSeenByAlice.get()).data).to.equal('["e5"]');

    await alice.storeFile('application/json', 'games/42', '["e4","Nf3"]');
    expect(await alice.share('games/42')).to.equal(aliceAddress);
    expect((await aliceSeenByBob.get()).data).to.equal('["e4","Nf3"]');

    for (const { requests } of [aliceServer, bobServer]) {
      expect(requests.filter(r => r.method === 'GET').every(r => r.authorization === undefined)).to.equal(true);
    }
  });
});
