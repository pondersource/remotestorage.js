// Usage: node armadietto-perkeep.cjs <Armadietto checkout> <port> <data directory> <Perkeep address>
// The password for Perkeep's user "armadietto" is in PERKEEP_PASSWORD.
const [checkout, port, path, url] = process.argv.slice(2);
const Armadietto = require(checkout);
new Armadietto({
  store: new Armadietto.Perkeep({ path, perkeep: { url, username: 'armadietto', password: process.env.PERKEEP_PASSWORD } }),
  http: { host: '127.0.0.1', port: Number(port) }, https: {}, allow: { signup: true },
  logging: { stdout: ['error'], log_files: [] }
}).boot();
