const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { startProcess } = require('../servers.cjs');
const armadietto = require('./remotestorage.cjs');

const { ARMADIETTO_PERKEEP_DIR: checkout, PERKEEPD: perkeepd } = process.env;

/** Start Perkeep with a new home directory, where it makes its own key and configuration. */
async function startPerkeep({ home, port, password }) {
  const url = 'http://127.0.0.1:' + port + '/';
  const start = () => startProcess(perkeepd, ['-openbrowser=false', '-listen', '127.0.0.1:' + port],
    { url, env: { HOME: home, USER: 'perkeep', PATH: process.env.PATH } });
  const configFile = join(home, '.config/perkeep/server-config.json');
  await (await start())();
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  await writeFile(configFile, JSON.stringify({ ...config, auth: 'userpass:armadietto:' + password }));
  return { url, stop: await start() };
}

module.exports = {
  ...armadietto,
  server: 'Armadietto with its documents in Perkeep, both real',
  unavailable: () => existsSync(checkout || '') && existsSync(perkeepd || '') ? undefined
    : 'Set ARMADIETTO_PERKEEP_DIR to a checkout of pondersource/armadietto, and PERKEEPD to the perkeepd program.',

  async start({ workerIndex }) {
    const port = 18200 + workerIndex;
    const origin = 'http://localhost:' + port;
    const data = await mkdtemp(join(tmpdir(), 'rs-perkeep-'));
    const home = join(data, 'perkeep');
    await mkdir(home);
    const password = randomUUID();
    const perkeep = await startPerkeep({ home, password, port: 18300 + workerIndex });
    const stopArmadietto = await startProcess(process.execPath,
      [join(__dirname, '../servers/armadietto-perkeep.cjs'), checkout, String(port), join(data, 'accounts'), perkeep.url],
      { url: origin, env: { ...process.env, PERKEEP_PASSWORD: password } });
    const stop = async () => { await stopArmadietto(); await perkeep.stop(); };
    return { stop, data, host: 'localhost:' + port, origin };
  },

  known: {}
};
