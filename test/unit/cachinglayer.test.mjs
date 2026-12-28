import 'mocha';
import { expect } from 'chai';
import fetchMock from 'fetch-mock';

import InMemoryStorage from '../../build/inmemorystorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Sync } from '../../build/sync.js';
import FakeAccess from '../helpers/fake-access.mjs';

describe("CachingLayer", function() {
  beforeEach(function(done) {
    this.original = {};
    this.rs = new RemoteStorage();
    Object.defineProperty(this.rs, 'access', {
      value: new FakeAccess(),
      writable: true,
      configurable: true
    });

    this.rs.on('features-loaded', () => {
      this.rs._handlers['connected'] = [];
      this.rs.syncStopped = true;
      this.rs.sync = new Sync(this.rs);
      done();
    });
  });

  afterEach(function() {
    if (this.rs.sync) { Sync._rs_cleanup(this.rs); }
    this.rs = undefined;
  });

  describe('folders without documents', function() {
    const folder = (path, itemsMap, extra) => ({ path, common: { itemsMap, timestamp: 1, revision: 'r' }, ...extra });

    beforeEach(async function() {
      const names = ['empty/', 'nested/', 'deep/', 'local/', 'deleted/', 'unfetched/', 'unknown/', 'changed/', '__proto__'];
      const nodes = [
        folder('/foo/', Object.fromEntries(names.map(name => [name, true]))),
        folder('/foo/empty/', {}),
        folder('/foo/nested/', { 'a/': true }), folder('/foo/nested/a/', {}),
        folder('/foo/deep/', { 'a/': true, 'b/': true }), folder('/foo/deep/a/', {}), folder('/foo/deep/b/', { 'doc': true }),
        folder('/foo/local/', {}, { local: { itemsMap: { 'new': true } } }),
        folder('/foo/deleted/', { 'old': true }, { local: { itemsMap: { 'old': false } } }),
        { path: '/foo/unfetched/', common: {}, remote: { revision: 'r', timestamp: 1 } },
        folder('/foo/changed/', {}, { remote: { revision: 'r2', timestamp: 2 } })
      ];
      await this.rs.local.setNodes(Object.fromEntries(nodes.map(node => [node.path, node])));
    });

    it('are left out where the storage keeps them, unless they may hold something', async function() {
      this.rs.remote.keepsEmptyFolders = true;
      const { body } = await this.rs.get('/foo/', false);
      expect(Object.keys(body)).to.deep.equal(['deep/', 'local/', 'unfetched/', 'unknown/', 'changed/', '__proto__']);
      // Only the answer leaves them out. They stay cached, so that new documents are noticed.
      const nodes = await this.rs.local.getNodes(['/foo/', '/foo/empty/']);
      expect(nodes['/foo/'].common.itemsMap['empty/']).to.equal(true);
      expect(nodes['/foo/empty/']).to.be.an('object');
    });

    it('do not change listings of other storages', async function() {
      const { body } = await this.rs.get('/foo/', false);
      expect(Object.keys(body)).to.have.length(9);
    });
  });

  describe("#get", function() {
    beforeEach(async function() {
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.caching.enable("/foo/");

      fetchMock.mock(
        { url: "end:/foo/"},
        { status: 200, body: {}, headers: { 'Content-Type': 'application/ld+json', 'ETag': '"new-and-fresh"' } }
      );
      fetchMock.mock(
        { url: "end:/foo/one"},
        { status: 200, body: 'body', headers: { 'Content-Type': 'text/plain', 'ETag': '"brandnew-and-fresh"' } }
      );
      fetchMock.mock(
        { url: "end:/foo/two"},
        { status: 200, body: 'ohai', headers: { 'Content-Type': 'text/plain', 'ETag': '"brandnew-and-even-fresher"' } }
      );

      await this.rs.local.setNodes({
        '/foo/': {
          path: '/foo/',
          common: {
            itemsMap: {},
            contentType: 'application/ld+json',
            timestamp: new Date().getTime() - 60000,
            revision: 'oldie-but-goodie'
          }
        },
        '/foo/one': {
          path: '/foo/one',
          common: {
            body: 'old data',
            contentType: 'text/plain',
            timestamp: new Date().getTime() - 60000,
            revision: 'oldie-but-goodie'
          }
        },
        '/foo/binary': {
          path: '/foo/binary',
          common: {
            body: 'binary data',
            contentType: 'image/png; charset=binary',
            timestamp: new Date().getTime(),
            revision: 'legacy'
          }
        },
        '/foo/html': {
          path: '/foo/html',
          common: {
            body: '<p>hello</p>',
            contentType: 'text/html; charset=UTF-8',
            timestamp: new Date().getTime(),
            revision: 'html'
          }
        }
      });
    });

    afterEach(() => {
      fetchMock.reset();
    });

    it("resolves with the local data when younger than maxAge", async function() {
      const res = await this.rs.local.get('/foo/one', 120000, this.rs.sync.queueGetRequest.bind(this.rs.sync));
      expect(res).to.deep.equal({
        statusCode: 200, body: 'old data', contentType: 'text/plain'
      });
    });

    it("resolves with updated data when cache older than maxAge", async function() {
      const res = await this.rs.local.get('/foo/one', 5, this.rs.sync.queueGetRequest.bind(this.rs.sync));
      expect(res).to.deep.equal({
        statusCode: 200, body: 'body', contentType: 'text/plain'
      });
    });

    it("resolves with data from remote when no local data cached", async function() {
      const res = await this.rs.local.get('/foo/two', 5, this.rs.sync.queueGetRequest.bind(this.rs.sync));
      expect(res).to.deep.equal({
        statusCode: 200, body: 'ohai', contentType: 'text/plain'
      });
    });

    for (const state of ['missing', 'placeholder', 'stale']) {
      it(`fetches a ${state} child even when the adapter returns a fresh parent first`, async function() {
        const getNodes = this.rs.local.getNodes.bind(this.rs.local);
        await this.rs.local.setNodes({
          '/foo/': { path: '/foo/', common: { itemsMap: { two: true }, timestamp: Date.now() } },
          '/foo/two': state === 'missing' ? undefined : {
            path: '/foo/two',
            common: state === 'stale'
              ? { body: 'old', contentType: 'text/plain', timestamp: 1 }
              : {},
            ...(state !== 'missing' ? { remote: { revision: 'remote-version' } } : {})
          }
        });
        // IndexedDB merges pending writes into its DB result, so property
        // insertion order need not match the requested paths' order.
        this.rs.local.getNodes = async paths => {
          const nodes = await getNodes(paths);
          return Object.fromEntries(Object.entries(nodes).sort(([a], [b]) => Number(b === '/foo/') - Number(a === '/foo/')));
        };
        const result = await this.rs.local.get('/foo/two', 1000, this.rs.sync.queueGetRequest.bind(this.rs.sync));
        expect(result).to.deep.equal({ statusCode: 200, body: 'ohai', contentType: 'text/plain' });
      });
    }

    it("strips legacy charset=binary from cached contentType", async function() {
      const res = await this.rs.local.get('/foo/binary', 120000, this.rs.sync.queueGetRequest.bind(this.rs.sync));
      expect(res).to.deep.equal({
        statusCode: 200, body: 'binary data', contentType: 'image/png'
      });
    });

    it("preserves legitimate charset parameters in cached contentType", async function() {
      const res = await this.rs.local.get('/foo/html', 120000, this.rs.sync.queueGetRequest.bind(this.rs.sync));
      expect(res).to.deep.equal({
        statusCode: 200, body: '<p>hello</p>', contentType: 'text/html; charset=UTF-8'
      });
    });
  });

  describe("folder listings with item names of Object.prototype properties", function() {
    it("lists local items named __proto__ and constructor", async function() {
      await this.rs.local.put('/bar/__proto__', 'one', 'text/plain');
      await this.rs.local.put('/bar/constructor', 'two', 'text/plain');
      await this.rs.local.put('/bar/baz/__proto__', 'three', 'text/plain');

      const res = await this.rs.local.get('/bar/', false);
      expect(res.statusCode).to.equal(200);
      expect(Object.keys(res.body).sort()).to.deep.equal(['__proto__', 'baz/', 'constructor']);
      expect(res.body).to.have.own.property('__proto__', true);
      expect(res.body).to.have.own.property('constructor', true);

      const subRes = await this.rs.local.get('/bar/baz/', false);
      expect(Object.keys(subRes.body)).to.deep.equal(['__proto__']);
    });

    it("lists a local item named hasOwnProperty", async function() {
      await this.rs.local.put('/qux/hasOwnProperty', 'one', 'text/plain');
      await this.rs.local.put('/qux/baz', 'two', 'text/plain');

      const res = await this.rs.local.get('/qux/', false);
      expect(res.statusCode).to.equal(200);
      expect(Object.keys(res.body).sort()).to.deep.equal(['baz', 'hasOwnProperty']);
    });
  });

  describe("#delete", function() {
    describe("when connected", function() {
      beforeEach(async function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = true;
        this.rs.caching.enable("/foo/");

        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: {
                "one": true,
                "two": true
              },
              contentType: "application/ld+json",
              timestamp: new Date().getTime(),
              revision: "oldie-but-goodie"
            }
          },
          "/foo/one": {
            path: "/foo/one",
            common: {
              body: "some data",
              contentType: "text/plain",
              timestamp: new Date().getTime(),
              revision: "123456"
            }
          },
          "/foo/two": {
            path: "/foo/two",
            common: {
              body: "some other data",
              contentType: "text/plain",
              timestamp: new Date().getTime(),
              revision: "abcdef"
            }
          }
        });

        await this.rs.local.delete('/foo/one', this.rs.remote.connected);
        // Sync marks the push. Run its task directly, since the scheduled one
        // waits behind the folder sync started by caching.enable(), and
        // register it so the scheduler does not start a second one.
        const sync = this.rs.sync;
        sync._running['/foo/one'] = sync.doTask('/foo/one');
        await sync._running['/foo/one'];
      });

      it("marks the node for deletion", async function() {
        const nodes = await this.rs.local.getNodes(["/foo/", "/foo/one"]);
        const folder = nodes["/foo/"];
        const node = nodes["/foo/one"];

        expect(Object.keys(folder.common.itemsMap)).to.deep.equal(["one", "two"]);
        expect(Object.keys(folder.local.itemsMap)).to.deep.equal(["two"]);
        expect(node.local.body).to.be.false;
        expect(node.push.body).to.be.false;
      });
    });

    describe("when disconnected", function() {
      beforeEach(async function() {
        this.rs.remote.connected = false;
        this.rs.remote.online = false;
        this.rs.caching.enable("/foo/");

        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            local: {
              itemsMap: {
                "one": true,
                "two": true
              },
              contentType: "application/ld+json",
              timestamp: new Date().getTime(),
              revision: "oldie-but-goodie"
            }
          },
          "/foo/one": {
            path: "/foo/one",
            local: {
              body: "some data",
              contentType: "text/plain",
              timestamp: new Date().getTime(),
              revision: "123456"
            }
          },
          "/foo/two": {
            path: "/foo/two",
            local: {
              body: "some other data",
              contentType: "text/plain",
              timestamp: new Date().getTime(),
              revision: "abcdef"
            }
          }
        });

        await this.rs.local.delete('/foo/one', this.rs.remote.connected);
      });

      it("deletes the node immediately", async function() {
        const nodes = await this.rs.local.getNodes(["/foo/", "/foo/one", "/foo/two"]);
        const folder = nodes["/foo/"];

        expect(folder.common).to.be.undefined;
        expect(Object.keys(folder.local.itemsMap)).to.deep.equal(["two"]);
        expect(nodes["/foo/one"]).to.be.undefined;
        expect(nodes["/foo/two"].local.revision).to.equal("abcdef");
      });
    });
  });

  describe("#_emitChangeEvents", function() {
    it("broadcasts the change to other browser tabs", function(done) {
      this.rs.local.broadcastChannel = {
        postMessage: (change) => {
          expect(change.newValue).to.equal("bar");
          done();
        }
      };

      this.rs.local._emitChangeEvents([
        {
          path: "/foo/bar",
          origin: 'window',
          oldValue: "foo",
          newValue: "bar",
          oldContentType: "text/plain",
          newContentType: "text/plain"
        }
      ]);
    });
  });

  describe("#withLocalUpdate", function() {
    // Collect what the runtime reports as unhandled rejections, giving it a
    // couple of turns to report a rejected promise nobody observed.
    async function unhandledRejections(run) {
      const reasons = [];
      const onUnhandled = (reason) => { reasons.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        run();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      return reasons;
    }

    it("reports an unobserved rejection of a direct caller", async function() {
      const local = new InMemoryStorage();
      const error = new Error("update failed");

      const reasons = await unhandledRejections(() => {
        local.withLocalUpdate(() => Promise.reject(error));
      });

      expect(reasons).to.include(error);
    });

    it("reports an unobserved rejection of flush()", async function() {
      const local = new InMemoryStorage();

      // An uncached folder has no node to list its items from.
      const reasons = await unhandledRejections(() => {
        local.flush("/uncached/");
      });

      expect(reasons).to.not.be.empty;
      expect(reasons[0]).to.be.an.instanceof(TypeError);
    });

    it("rejects an observed caller and still runs later updates", async function() {
      const local = new InMemoryStorage();
      const error = new Error("update failed");

      const failed = local.withLocalUpdate(() => Promise.reject(error));
      const next = local.withLocalUpdate(() => Promise.resolve("next"));

      let caught;
      try { await failed; } catch (e) { caught = e; }
      expect(caught).to.equal(error);
      expect(await next).to.equal("next");
    });
  });
});
