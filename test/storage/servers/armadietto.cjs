// Usage: node armadietto.cjs <server directory> <port> <data directory>
const { createRequire } = require('node:module');
const { join } = require('node:path');
const [directory, port, path] = process.argv.slice(2);
const Armadietto = createRequire(join(directory, 'package.json'))('armadietto');
new Armadietto({
  store: new Armadietto.FileTree({ path }),
  http: { host: '127.0.0.1', port: Number(port) }, https: {}, allow: { signup: true },
  logging: { stdout: ['error'], log_files: [] }
}).boot();
