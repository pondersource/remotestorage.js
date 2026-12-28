const http = require('node:http');
const { createReadStream, existsSync } = require('node:fs');
const { extname, join, normalize, resolve } = require('node:path');

const bundle = resolve(process.env.RS_BUNDLE || join(__dirname, '.build/remotestorage-all.js'));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };

/**
 * Serve the test app on its own localhost origin.
 * `assets` maps a URL prefix to a directory, for backends that need extra files.
 */
async function startApp({ assets = {}, port = 0 } = {}) {
  if (!existsSync(bundle)) { throw new Error('Build rs.js first with `npm run test:storage:build`. Missing: ' + bundle); }
  const files = { '/': join(__dirname, 'app.html'), '/driver.js': join(__dirname, 'driver.js'), '/rs.js': bundle };
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    let file = files[pathname];
    for (const [prefix, directory] of Object.entries(assets)) {
      if (pathname.startsWith(prefix)) {
        const candidate = normalize(join(directory, pathname.slice(prefix.length)));
        if (candidate.startsWith(resolve(directory))) { file = candidate; }
      }
    }
    if (!file || !existsSync(file)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(response);
  });
  await new Promise(done => server.listen(port, 'localhost', done));
  return {
    origin: 'http://localhost:' + server.address().port,
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startApp };
