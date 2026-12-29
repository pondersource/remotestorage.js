// Serves static files over HTTPS, with the certificate of the sai-js test setup.
// Usage: node static.mjs <folder> [<file for unknown paths>] [<folder that goes first>]
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { extname, join, normalize } from 'node:path';

const [root, fallback, first] = process.argv.slice(2);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jsonld': 'application/ld+json',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const certificates = '/sai/environments/css/certs/';

createServer({ key: await readFile(certificates + 'key.pem'), cert: await readFile(certificates + 'cert.pem') }, async (request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, 'https://localhost').pathname));
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Headers', '*');
  for (const file of [first && join(first, path), join(root, path), fallback && join(root, fallback)].filter(Boolean)) {
    try {
      const body = await readFile(file);
      response.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
      response.end(body);
      return;
    } catch { /* try the next */ }
  }
  response.writeHead(404).end();
}).listen(443, '0.0.0.0');
