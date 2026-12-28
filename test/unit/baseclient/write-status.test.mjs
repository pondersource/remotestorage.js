import 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import { BaseClient } from '../../../build/baseclient.js';

function clientAnswering(response) {
  return new BaseClient({
    put: sinon.stub().resolves(response),
    onChange() {},
    caching: {},
    access: { checkPathPermission: () => true }
  }, '/foo/');
}

const writes = {
  storeFile: client => client.storeFile('text/plain', 'bar', 'abc'),
  storeObject: client => {
    client.declareType('test', {});
    return client.storeObject('test', 'bar', { test: 1 });
  }
};

describe('BaseClient write responses', () => {
  for (const [name, write] of Object.entries(writes)) {
    // 204 is what LWS servers answer when an existing file is overwritten
    for (const statusCode of [200, 201, 204]) {
      it(`${name} resolves with the revision on ${statusCode}`, async () => {
        expect(await write(clientAnswering({ statusCode, revision: 'rev1' }))).to.equal('rev1');
      });
    }

    it(`${name} rejects on an error status`, async () => {
      const error = await write(clientAnswering({ statusCode: 403 })).then(() => undefined, e => e);
      expect(error).to.contain('failed with status: 403');
    });
  }
});
