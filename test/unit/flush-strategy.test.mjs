import 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import InMemoryStorage from '../../build/inmemorystorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Sync } from '../../build/sync.js';
import config from '../../build/config.js';

describe('FLUSH caching strategy', function() {
  beforeEach(function(done) {
    this.originalCache = config.cache;
    this.rs = new RemoteStorage({ cache: true });
    this.rs.on('features-loaded', () => {
      this.rs.local = new InMemoryStorage();
      this.rs.syncStopped = true;
      this.rs.sync = new Sync(this.rs);
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.access.claim('foo', 'rw');
      this.rs.caching.disable('/foo/');
      this.client = this.rs.scope('/foo/');
      this.remoteGet = body => sinon.stub(this.rs.remote, 'get').callsFake(async path => path.endsWith('/') ?
        { statusCode: 200, body: { doc: { ETag: 'one' } }, contentType: 'application/ld+json', revision: 'folder' } :
        { statusCode: 200, body, contentType: 'text/plain', revision: 'one' });
      done();
    });
  });

  afterEach(function() {
    sinon.restore();
    Sync._rs_cleanup(this.rs);
    config.cache = this.originalCache;
  });

  it('returns a document that is not kept in the cache', async function() {
    this.remoteGet('hello');
    expect(await this.client.getFile('doc')).to.include({ data: 'hello', contentType: 'text/plain' });
    expect((await this.rs.local.getNodes(['/foo/doc']))['/foo/doc']).to.equal(undefined);
  });

  it('returns a listing that is not kept in the cache', async function() {
    this.remoteGet('hello');
    expect(await this.client.getListing('')).to.deep.equal({ doc: true });
  });

  it('returns nothing for a missing document', async function() {
    sinon.stub(this.rs.remote, 'get').resolves({ statusCode: 404 });
    expect((await this.client.getFile('doc')).data).to.equal(undefined);
  });

  for (const [action, change] of [['put', client => client.storeFile('text/plain', 'doc', 'changed')], ['delete', client => client.remove('doc')]]) {
    it('bases a ' + action + ' on the version that the app read', async function() {
      this.remoteGet('hello');
      const request = sinon.stub(this.rs.remote, action).resolves({ statusCode: 200, revision: 'two' });
      await this.client.getFile('doc');
      await change(this.client);
      await this.rs.sync.doTask('/foo/doc');
      expect(request.calledOnce).to.equal(true);
      expect(request.firstCall.args.at(-1)).to.deep.equal({ ifMatch: 'one' });
    });
  }

  it('creates a document again after it was found to be gone', async function() {
    const get = this.remoteGet('hello');
    const put = sinon.stub(this.rs.remote, 'put').resolves({ statusCode: 201, revision: 'two' });
    await this.client.getFile('doc');
    get.callsFake(async () => ({ statusCode: 404 }));
    await this.client.getFile('doc');
    await this.client.storeFile('text/plain', 'doc', 'again');
    await this.rs.sync.doTask('/foo/doc');
    expect(put.firstCall.args.at(-1)).to.deep.equal({ ifNoneMatch: '*' });
  });

  it('deletes a document that it has not read', async function() {
    const remove = sinon.stub(this.rs.remote, 'delete').resolves({ statusCode: 200 });
    await this.client.remove('doc');
    expect(remove.calledOnceWith('/foo/doc')).to.equal(true);
  });
});
