const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join, resolve, sep } = require('node:path');

const directory = resolve(process.env.STORAGE_SERVERS_DIR || join(__dirname, 'servers'));

/** Load a server package that was installed with `npm run test:storage:servers`. */
function serverModule(name) { return createRequire(join(directory, 'package.json'))(name); }

serverModule.directory = directory;
serverModule.path = name => join(directory, 'node_modules', name);
serverModule.missing = name => existsSync(serverModule.path(name)) ? undefined
  : name + ' is not installed. Run `npm run test:storage:servers`.';

/**
 * Load a package again, with its own state. google-drive-mock and
 * microsoft-onedrive-mock keep one account per process in a global, and the
 * tests need one for every person.
 */
function freshServerModule(name) {
  const own = serverModule.path(name) + sep;
  const load = createRequire(join(directory, 'package.json'));
  for (const file of Object.keys(load.cache)) { if (file.startsWith(own)) { delete load.cache[file]; } }
  return load(name);
}

/**
 * Run a server in its own process and wait until `url` answers.
 * Returns a function that stops exactly this process.
 */
async function startProcess(command, args, { url, timeout = 60000, ...options }) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) { stream.on('data', data => { output = (output + data).slice(-4000); }); }
  let exited = false;
  const exit = new Promise(done => {
    child.on('exit', () => { exited = true; done(); });
    child.on('error', error => { output += error.message; exited = true; done(); });
  });
  const stop = async () => {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exit;
    clearTimeout(force);
  };
  const deadline = Date.now() + timeout;
  while (!exited && Date.now() < deadline) {
    try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return stop; } catch { await new Promise(done => setTimeout(done, 200)); }
  }
  await stop();
  throw new Error(command + ' did not start.\n' + output);
}

module.exports = { serverModule, freshServerModule, startProcess };
