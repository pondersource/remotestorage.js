const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');

// A wallet asks for new events every 50 ms. One that was silent for this long is offline.
const OFFLINE_AFTER = 500;

/**
 * A fake NextGraph wallet and broker. The wallet page is nextgraph-wallet.html,
 * the broker keeps an ordered list of events per account and shares it between browsers.
 *
 * Imitated from the NextGraph source (engine/verifier): a change is applied in the
 * browser first, a connected engine waits for the broker, and a change made offline
 * goes to an outbox. The app is never told that delivery failed. The broker passes an
 * event on to connected devices before it answers the sender (PublishEvent in engine/net).
 *
 * Not covered: encryption, wallet login and consent, permissions, RDF, the real broker
 * protocol, and Automerge itself. rs.js only adds new keys to the document, and never
 * changes one, so a plain map gives the same result. The outbox of this fake lives in the
 * page and is lost on reload, but unlike the real one it also keeps events whose delivery
 * failed halfway.
 */
async function startFake(port) {
  const accounts = new Map();
  const server = http.createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const json = value => { response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };
    if (pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(await readFile(join(__dirname, 'nextgraph-wallet.html')));
      return;
    }
    const account = accounts.get(pathname.slice('/broker/'.length));
    if (!account) { response.writeHead(404).end(); return; }
    const { events, wallets } = account;
    if (request.method === 'GET') {
      const after = Number(searchParams.get('after'));
      wallets.set(searchParams.get('tab'), { received: after, seen: Date.now() });
      json({ events: events.slice(after), next: events.length });
      return;
    }
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    const event = JSON.parse(Buffer.concat(chunks).toString());
    // The wallet sends an event again when it did not get the answer.
    if (!events.some(({ tab, number }) => tab === event.tab && number === event.number)) { events.push(event); }
    const target = events.length;
    const waiting = () => [...wallets].some(([tab, { received, seen }]) =>
      tab !== event.tab && received < target && Date.now() - seen < OFFLINE_AFTER);
    while (waiting()) { await new Promise(done => setTimeout(done, 10)); }
    json({});
  });
  await new Promise((done, failed) => { server.once('error', failed); server.listen(port, '127.0.0.1', done); });
  return {
    origin: 'http://127.0.0.1:' + port,
    addAccount: name => accounts.set(name, { events: [], wallets: new Map() }),
    stop: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startFake };
