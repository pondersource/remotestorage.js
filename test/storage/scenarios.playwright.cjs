const { test, expect } = require('./harness.cjs');

// A backend lists the scenarios that rs.js is known to fail on it, with the
// reason. They still run: Playwright reports it when one starts to pass.
// Scenarios that make no sense for a backend are skipped.
test.beforeEach(async ({ backend }, info) => {
  const skipped = backend.skip?.[info.title];
  test.skip(!!skipped, skipped);
  const known = backend.known?.[info.title];
  test.fail(!!known, known);
});
// Some bugs depend on timing. A backend lists those apart, and then both outcomes are fine.
test.afterEach(async ({ backend }, info) => {
  const reason = backend.sometimes?.[info.title];
  if (reason && info.status === 'failed') { info.fail(true, reason); }
});

// rs.js hands readable binary data to the app as a string, so compare the bytes.
const content = body => body && ('text' in body ? Buffer.from(body.text) : Buffer.from(body.base64, 'base64')).toString('base64');
const bytes = values => ({ base64: Buffer.from(values).toString('base64') });

/** Upload from one browser, then read in a second one that starts empty. */
async function roundTrip(connect, path, body, contentType, timeout = 30000) {
  const first = await connect();
  await first.store(path, body, contentType);
  await first.settle(timeout);
  const second = await connect();
  await expect.poll(async () => { await second.sync(); return content((await second.call('read', path)).body); },
    { message: path + ' should arrive in the second browser', timeout }).toBe(content(typeof body === 'string' ? { text: body } : body));
  return { first, second, file: await second.call('read', path) };
}

test.describe('names', () => {
  const names = {
    'spaces': ' two  spaces .txt',
    'accents, Chinese and emoji': 'crème brûlée 日本 👩‍🚀.txt',
    'URL characters': 'a?b#c&d=e+f;g,h@i:j.txt',
    'text that looks percent-encoded': '100%25 %2F %zz.txt',
    'quotes, backslash and angle brackets': '"it\'s" \\ <b>|*.txt',
    'a leading dot': '.hidden',
    'a trailing dot': 'ends with dot.',
    'a JavaScript object property': '__proto__',
    'a Windows device': 'CON',
    '180 characters': 'x'.repeat(176) + '.txt'
  };
  for (const [description, name] of Object.entries(names)) {
    test('name with ' + description, async ({ connect }) => {
      const { second } = await roundTrip(connect, 'names/' + name, 'content of ' + name);
      expect(await second.call('list', 'names/')).toEqual([name]);
    });
  }

  test('folder with an awkward name', async ({ connect }) => {
    const { second } = await roundTrip(connect, '50% off? #1 é/deeper & down/note.txt', 'inside');
    expect(await second.call('list')).toEqual(['50% off? #1 é/']);
  });

  test('names that differ only in capitals', async ({ connect }) => {
    const first = await connect();
    await first.store('Readme.txt', 'capital');
    await first.store('readme.txt', 'small');
    await first.settle();
    const second = await connect();
    await second.receives('Readme.txt', 'capital');
    await second.receives('readme.txt', 'small');
  });

  // Their base64 forms, VGVhbSBi and VGVhbSBI, are the same to a storage that ignores case.
  test('names whose encoded forms differ only in capitals', async ({ connect }) => {
    const first = await connect();
    await first.store('Team b', 'about b');
    await first.settle();
    await first.store('Team H', 'about H');
    await first.settle();
    const second = await connect();
    await second.receives('Team b', 'about b');
    await second.receives('Team H', 'about H');
    // Also as folders (bGFi and bGFI), and each keeps its own changes.
    await second.store('folders/lab/note.txt', 'in b');
    await second.settle();
    await second.store('folders/laH/note.txt', 'in H');
    await second.store('Team H', 'new about H');
    await second.call('remove', 'Team b');
    await second.settle();
    await first.receives('folders/lab/note.txt', 'in b');
    await first.receives('folders/laH/note.txt', 'in H');
    await first.receives('Team H', 'new about H');
    await first.receives('Team b', undefined);
    expect(await first.call('list')).toEqual(['Team H', 'folders/']);
  });

  test('a name that a storage may refuse does not hold up other files', async ({ connect }) => {
    const first = await connect();
    await first.store('back\\slash.txt', 'maybe refused');
    await first.sync();
    await first.store('ordinary.txt', 'goes through');
    const second = await connect();
    await expect.poll(async () => { await first.sync(); await second.sync(); return second.text('ordinary.txt'); }, { timeout: 30000 }).toBe('goes through');
  });

  test('a file and a folder with the same name do not block other files', async ({ connect }) => {
    const first = await connect();
    await first.store('same', 'a file');
    await first.settle();
    await first.store('same/child.txt', 'in a folder').catch(() => undefined);
    await first.store('other.txt', 'unrelated');
    const second = await connect();
    await expect.poll(async () => { await first.sync(); await second.sync(); return second.text('other.txt'); }, { timeout: 30000 }).toBe('unrelated');
    // Whether both can exist differs per storage. What was stored first may never disappear.
    await second.receives('same', 'a file');
  });
});

test.describe('content', () => {
  test('empty text file', async ({ connect }) => { await roundTrip(connect, 'empty.txt', ''); });

  test('every byte value, with nulls and invalid UTF-8', async ({ connect }) => {
    await roundTrip(connect, 'bytes.bin', bytes([...Array(256).keys(), 0, 0xff, 0xfe, 0xc3, 0x28]), 'application/octet-stream');
  });

  test('binary data that happens to be plain ASCII', async ({ connect }) => {
    await roundTrip(connect, 'ascii.bin', bytes(Buffer.from('just letters')), 'application/octet-stream');
  });

  test('text with a byte order mark, mixed line endings and emoji', async ({ connect }) => {
    await roundTrip(connect, 'mixed.txt', '\ufeffone\r\ntwo\nthree\rfour \u{1f9d1}\u200d\u{1f680}\u2028end\n');
  });

  test('JSON keeps its exact spelling', async ({ connect }) => {
    await roundTrip(connect, 'data.json', '{\n  "b": 1.0, "a": [ ],\n  "a2": "\\u00e9"}\n', 'application/json');
  });

  test('content type with parameters', async ({ connect }) => {
    const type = 'application/ld+json; profile="https://example.org/shape"';
    const { file } = await roundTrip(connect, 'typed.jsonld', '{"@id":"#me"}', type);
    expect(file.contentType).toBe(type);
  });

  test('plain text keeps its type, also when it contains JSON', async ({ connect }) => {
    const { file } = await roundTrip(connect, 'looks-like.txt', '{"not":"json"}', 'text/plain');
    expect(file.contentType).toMatch(/^text\/plain/);
  });

  test('two megabytes of noise', async ({ connect }) => {
    test.setTimeout(180000);
    let seed = 7;
    const noise = Buffer.alloc(2 * 1024 * 1024, 0).map(() => (seed = (seed * 48271) % 2147483647) & 255);
    await roundTrip(connect, 'large.bin', bytes(noise), 'application/octet-stream', 60000);
  });
});

test.describe('folders', () => {
  test('ten folders deep, and gone after deleting the only file', async ({ connect }) => {
    const path = Array.from({ length: 10 }, (_, index) => 'level' + index).join('/') + '/bottom.txt';
    const { first, second } = await roundTrip(connect, path, 'deep');
    await first.call('remove', path);
    await first.settle();
    await second.receives(path, undefined);
    // The parent folders can take another round to disappear.
    for (const device of [second, await connect()]) {
      await expect.poll(async () => { await device.sync(); return device.call('list'); }, { timeout: 15000 }).toEqual([]);
    }
  });

  test('a folder is gone with its last file, and comes back with a new one', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'notes/2026/only.txt', 'one');
    await first.store('kept.txt', 'kept');
    await first.call('remove', 'notes/2026/only.txt');
    await first.settle();
    for (const device of [first, second, await connect()]) {
      await expect.poll(async () => { await device.sync(); return device.call('list'); }, { timeout: 30000 }).toEqual(['kept.txt']);
    }
    await first.store('notes/2026/again.txt', 'two');
    await first.settle();
    await second.receives('notes/2026/again.txt', 'two');
    // The parent folders can take another round to appear.
    await expect.poll(async () => { await second.sync(); return second.call('list'); }, { timeout: 15000 }).toEqual(['kept.txt', 'notes/']);
    expect(await second.call('list', 'notes/')).toEqual(['2026/']);
  });

  test('forty files written at once', async ({ connect }) => {
    const names = Array.from({ length: 40 }, (_, index) => 'file' + String(index).padStart(2, '0') + '.txt');
    const first = await connect();
    await first.page.evaluate(all => Promise.all(all.map(name => window.driver.store('many/' + name, { text: 'body of ' + name }))), names);
    await first.settle();
    const second = await connect();
    await expect.poll(async () => { await second.sync(); return second.call('list', 'many/'); }, { timeout: 45000 }).toEqual(names);
    for (const name of [names[0], names[19], names[39]]) { await second.receives('many/' + name, 'body of ' + name); }
  });
});

test.describe('fast changes', () => {
  test('twenty-five edits of one file without waiting', async ({ connect }) => {
    const first = await connect();
    await first.page.evaluate(async () => {
      for (let i = 1; i <= 25; i++) {
        await window.driver.store('typing.txt', { text: 'version ' + i });
        if (i % 5 === 0) { window.driver.sync().catch(() => undefined); }
      }
    });
    await first.settle();
    expect(await first.text('typing.txt')).toBe('version 25');
    expect(await first.events('conflicts')).toEqual([]);
    await (await connect()).receives('typing.txt', 'version 25');
  });

  test('delete and create again straight away', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'phoenix.txt', 'first life');
    await first.page.evaluate(async () => {
      await window.driver.remove('phoenix.txt');
      await window.driver.store('phoenix.txt', { text: 'second life' });
    });
    await first.settle();
    await second.receives('phoenix.txt', 'second life');
    expect(await first.events('conflicts')).toEqual([]);
  });

  test('create and delete before the first upload', async ({ connect }) => {
    const first = await connect();
    await first.page.evaluate(async () => {
      await window.driver.store('blink.txt', { text: 'now you see me' });
      await window.driver.remove('blink.txt');
    });
    await first.settle();
    expect(await first.call('list')).toEqual([]);
    const second = await connect();
    await second.sync();
    expect(await second.text('blink.txt')).toBeUndefined();
    expect(await second.call('list')).toEqual([]);
  });

  test('two tabs of one browser write at the same moment', async ({ connect }) => {
    const first = await connect();
    const tab = await first.tab();
    await expect.poll(() => first.connected(tab), { timeout: 30000 }).toBe(true);
    await Promise.all([first.page, tab].map((page, index) => page.evaluate(async number => {
      for (let i = 0; i < 5; i++) { await window.driver.store('tab' + number + '-' + i + '.txt', { text: 'from tab ' + number }); }
    }, index)));
    await first.settle();
    const second = await connect();
    await expect.poll(async () => { await second.sync(); return (await second.call('list')).length; }, { timeout: 30000 }).toBe(10);
    await second.receives('tab0-4.txt', 'from tab 0');
    await second.receives('tab1-4.txt', 'from tab 1');
  });
});

test.describe('bad connections', () => {
  test('create, edit and delete while offline', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'edited.txt', 'before');
    await first.store('deleted.txt', 'soon gone');
    await first.settle();
    await second.receives('deleted.txt', 'soon gone');

    await first.goOffline();
    await first.store('created.txt', 'made offline');
    await first.store('edited.txt', 'after');
    await first.call('remove', 'deleted.txt');
    await first.sync();
    expect(await first.text('edited.txt')).toBe('after');
    await first.goOnline();
    await first.settle();

    await second.receives('created.txt', 'made offline');
    await second.receives('edited.txt', 'after');
    await second.receives('deleted.txt', undefined);
    expect(await first.events('conflicts')).toEqual([]);
  });

  test('offline edits survive a reload', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'kept.txt', 'before');
    await first.goOffline();
    await first.store('kept.txt', 'edited offline');
    await first.goOnline();
    await first.reload();
    expect(await first.text('kept.txt')).toBe('edited offline');
    await first.settle();
    await second.receives('kept.txt', 'edited offline');
  });

  test('reload in the middle of an upload', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'interrupted.txt', 'before');
    let started;
    const uploading = new Promise(resolve => { started = resolve; });
    await first.setFault(async ({ write }) => {
      if (!write) { return false; }
      started();
      await new Promise(resolve => setTimeout(resolve, 1500));
      return false;
    });
    await first.store('interrupted.txt', 'after');
    const sync = first.sync().catch(() => undefined);
    await uploading;
    await first.setFault(undefined);
    await first.reload();
    await sync;
    await first.settle();
    expect(await first.text('interrupted.txt')).toBe('after');
    await second.receives('interrupted.txt', 'after');
  });

  for (const [action, path] of [['new file', 'new.txt'], ['edit', 'existing.txt']]) {
    test('the answer to an upload is lost: ' + action, async ({ connect }) => {
      const first = await connect();
      if (action === 'edit') { await first.store(path, 'before'); await first.settle(); }
      const lost = await first.loseNextAnswer();
      await first.store(path, 'after');
      await expect.poll(async () => { await first.sync(); return lost(); }, { timeout: 30000 }).toBe(true);
      await first.goOnline();
      await first.settle();
      expect(await first.text(path)).toBe('after');
      expect(await first.events('conflicts')).toEqual([]);
      const second = await connect();
      await second.receives(path, 'after');
      expect(await second.call('list')).toEqual([path]);
    });
  }

  // An empty file can stay behind when an upload is cut off, on a server that empties the file first.
  test('an upload is cut off and leaves an empty JSON file', async ({ connect, backend }) => {
    test.skip(!backend.partialUploads, 'This storage keeps the previous version until an upload is complete.');
    const { first, second } = await roundTrip(connect, 'cut.json', '{"version":1}', 'application/json');
    let cut = false;
    await first.setFault(async ({ route, request, write }) => {
      if (cut || request.method() !== 'PUT') { return cut && write; }
      await route.fetch({ postData: Buffer.alloc(0) });
      cut = true;
      await route.abort('connectionreset');
      return true;
    });
    await first.store('cut.json', '{"version":2}', 'application/json');
    await expect.poll(async () => { await first.sync(); return cut; }, { timeout: 30000 }).toBe(true);
    await first.goOffline();
    await second.sync();
    await second.sync();
    expect(await second.text('cut.json')).toBe('{"version":1}');
    await first.goOnline();
    await first.settle();
    expect(await first.text('cut.json')).toBe('{"version":2}');
    await second.receives('cut.json', '{"version":2}');
    expect([...await first.events('conflicts'), ...await second.events('conflicts')]).toEqual([]);
  });

  for (const status of [429, 500, 503]) {
    test('the storage answers ' + status + ' to an upload', async ({ connect }) => {
      const first = await connect();
      const refused = await first.refuseWrites(status);
      await first.store('refused.txt', 'try again');
      await expect.poll(async () => { await first.sync(); return refused(); }, { timeout: 30000 }).toBe(1);
      await first.settle();
      expect(await first.text('refused.txt')).toBe('try again');
      await (await connect()).receives('refused.txt', 'try again');
    });
  }

  test('the storage answers 503 to an edit', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'refused-edit.txt', 'before');
    const refused = await first.refuseWrites(503);
    await first.store('refused-edit.txt', 'after');
    await expect.poll(async () => { await first.sync(); return refused(); }, { timeout: 30000 }).toBe(1);
    await first.settle();
    expect(await first.text('refused-edit.txt')).toBe('after');
    await second.receives('refused-edit.txt', 'after');
  });
});

test.describe('two browsers', () => {
  /**
   * Both browsers have the file and change it without knowing of the other's change.
   * With `offline` the first browser makes its change over a dead connection.
   */
  async function diverge(connect, local, remote, { offline = false, reload = false } = {}) {
    const { first, second } = await roundTrip(connect, 'shared.txt', 'base');
    const change = (device, text) => text === undefined ? device.call('remove', 'shared.txt') : device.store('shared.txt', text);
    if (offline) {
      await first.goOffline();
      await change(first, local);
      await first.sync();
    } else { await first.call('pause'); }
    await change(second, remote);
    await second.settle();
    // Reload before the first browser can sync again.
    if (reload) { await first.call('pause'); }
    if (offline) { await first.goOnline(); } else { await change(first, local); }
    if (reload) { await first.reload(); }
    return { first, second };
  }
  const hearsConflict = async (device, count = 1) => {
    await expect.poll(async () => { await device.sync(); return (await device.events('conflicts')).length; },
      { message: 'the app should get a conflict event', timeout: 30000 }).toBe(count);
    return (await device.events('conflicts'))[count - 1];
  };
  test('one keeps editing and the other sees every change without a reload', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'news.txt', 'one');
    for (const text of ['two', 'three', 'four']) {
      await first.store('news.txt', text);
      await first.settle();
      await second.receives('news.txt', text);
    }
  });

  const bothVersions = { path: 'shared.txt', oldValue: { text: 'mine' }, newValue: { text: 'theirs' }, lastCommonValue: { text: 'base' } };

  test('both edit the same file: the app hears about both versions', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs');
    expect(await hearsConflict(first)).toMatchObject(bothVersions);
    // The app can store a merged version, and then everyone gets that one.
    await first.store('shared.txt', 'mine and theirs');
    await first.settle();
    await second.receives('shared.txt', 'mine and theirs');
    await first.receives('shared.txt', 'mine and theirs');
  });

  /**
   * To the app, a conflict is an update that follows its own edit: from its own
   * version to the one on the storage, which it can read from then on. The other
   * browser hears nothing. `made` is how the app learned of its own version.
   */
  async function losesTo({ loser, winner, made }) {
    await hearsConflict(loser);
    await loser.settle();
    await winner.settle();
    const changes = (await loser.events('changes')).filter(change => change.path === 'shared.txt');
    const own = changes.map(change => change.newValue?.text).lastIndexOf('mine');
    expect(changes[own]).toMatchObject({ origin: made, newValue: { text: 'mine' } });
    expect(changes.slice(own + 1)).toEqual([{ ...bothVersions, origin: 'conflict', read: { text: 'theirs' } }]);
    expect(await loser.text('shared.txt')).toBe('theirs');
    expect(await winner.text('shared.txt')).toBe('theirs');
    expect(await winner.events('conflicts')).toEqual([]);
    await loser.reload();
    await loser.settle();
    expect(await loser.text('shared.txt')).toBe('theirs');
    expect(await loser.events('conflicts')).toEqual([]);
  }

  test('the losing app sees its edit replaced by the version on the storage', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs');
    await losesTo({ loser: first, winner: second, made: 'window' });
  });

  test('the losing app sees its offline edit replaced by the version on the storage', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs', { offline: true });
    await losesTo({ loser: first, winner: second, made: 'window' });
  });

  test('the losing app sees its offline edit replaced after a reload', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs', { offline: true, reload: true });
    await losesTo({ loser: first, winner: second, made: 'local' });
  });

  test('both edit, one of them offline: the app can choose a version', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs', { offline: true });
    expect(await hearsConflict(first)).toMatchObject(bothVersions);
    if ((await first.call('heldBack')).includes('shared.txt')) { await first.call('choose', 'shared.txt', 'local'); }
    else { await first.store('shared.txt', 'mine'); }
    await first.settle();
    await second.receives('shared.txt', 'mine');
  });

  test('both edit, one of them offline: storing a merged version is enough', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'mine', 'theirs', { offline: true });
    expect(await hearsConflict(first)).toMatchObject(bothVersions);
    await first.store('shared.txt', 'mine and theirs');
    await first.settle();
    await second.receives('shared.txt', 'mine and theirs');
  });

  // Whatever the first browser checked before, is out of date when its upload arrives.
  for (const [action, text] of [['edits', 'theirs'], ['deletes', undefined]]) {
    test('the other browser ' + action + ' the file while an upload is on its way', async ({ connect }) => {
      const { first, second } = await roundTrip(connect, 'shared.txt', 'base');
      let done;
      await first.setFault(async ({ write }) => {
        if (write) { await (done ||= changeAndSettle(second)); }
        return false;
      });
      const changeAndSettle = async device => {
        await (text ? device.store('shared.txt', text) : device.call('remove', 'shared.txt'));
        await device.settle();
      };
      await first.store('shared.txt', 'mine');
      expect(await hearsConflict(first)).toMatchObject({ path: 'shared.txt', oldValue: { text: 'mine' } });
      await first.settle();
      expect(await first.text('shared.txt')).toBe(text);
      await second.receives('shared.txt', text);
    });
  }

  test('the answer to an upload is lost, and then the other browser changes the file', async ({ connect }) => {
    const { first, second } = await roundTrip(connect, 'shared.txt', 'base');
    const lost = await first.loseNextAnswer();
    await first.store('shared.txt', 'mine');
    await expect.poll(lost, { timeout: 30000 }).toBe(true);
    await first.goOffline();
    await second.receives('shared.txt', 'mine');
    await second.store('shared.txt', 'theirs');
    await second.settle();
    await first.goOnline();
    // Recovering before the other change arrives is fine too. Then there is no conflict.
    await first.receives('shared.txt', 'theirs');
    await first.store('shared.txt', 'mine and theirs');
    await first.settle();
    await second.receives('shared.txt', 'mine and theirs');
  });

  test('both make the same edit: no lasting difference', async ({ connect }) => {
    const { first, second } = await diverge(connect, 'agreed', 'agreed');
    await first.settle();
    await first.receives('shared.txt', 'agreed');
    await second.receives('shared.txt', 'agreed');
  });

  test('one deletes while the other edits: the edit is not lost silently', async ({ connect }) => {
    const { first, second } = await diverge(connect, undefined, 'still working on it');
    await first.settle();
    await first.receives('shared.txt', 'still working on it');
    await expect.poll(() => first.call('list')).toEqual(['shared.txt']);
    await first.reload();
    await expect.poll(() => first.call('list')).toEqual(['shared.txt']);
    await second.receives('shared.txt', 'still working on it');
  });

  test('one deletes offline while the other edits: the edit is not lost silently', async ({ connect }) => {
    const { first, second } = await diverge(connect, undefined, 'still working on it', { offline: true });
    await first.settle();
    await first.receives('shared.txt', 'still working on it');
    await expect.poll(() => first.call('list')).toEqual(['shared.txt']);
    await first.reload();
    await expect.poll(() => first.call('list')).toEqual(['shared.txt']);
    await second.receives('shared.txt', 'still working on it');
  });

  test('one edits while the other deletes: the edit is not lost silently', async ({ connect }) => {
    const { first } = await diverge(connect, 'still working on it', undefined);
    expect(await hearsConflict(first)).toMatchObject({ path: 'shared.txt', oldValue: { text: 'still working on it' } });
  });

  test('both make the first write to an empty storage at the same moment', async ({ connect }) => {
    const devices = [await connect(), await connect()];
    await Promise.all(devices.map((device, number) => device.page.evaluate(async name => {
      for (let i = 0; i < 3; i++) { await window.driver.store(name + '-' + i + '.txt', { text: 'from ' + name }); }
    }, 'browser' + number)));
    await Promise.all(devices.map(device => device.settle()));

    const third = await connect();
    for (const device of [...devices, third]) {
      await expect.poll(async () => { await device.sync(); return (await device.call('list')).length; },
        { message: 'every file should be listed', timeout: 30000 }).toBe(6);
      await device.receives('browser0-2.txt', 'from browser0');
      await device.receives('browser1-2.txt', 'from browser1');
      expect(await device.events('conflicts')).toEqual([]);
    }
  });

  test('both create the same new file', async ({ connect }) => {
    const [first, second] = [await connect(), await connect()];
    await first.call('pause');
    await second.store('fresh.txt', 'theirs');
    await second.settle();
    await first.store('fresh.txt', 'mine');
    expect(await hearsConflict(first)).toMatchObject({ oldValue: { text: 'mine' }, newValue: { text: 'theirs' } });
    expect(await second.text('fresh.txt')).toBe('theirs');
  });
});

test.describe('sessions and requests', () => {
  test('disconnect clears this browser and connecting again brings the data back', async ({ connect, backend }) => {
    const first = await connect();
    await first.store('stays.txt', 'on the storage');
    await first.settle();
    await first.call('disconnect');
    expect(await first.connected()).toBe(false);
    expect(await first.text('stays.txt')).toBeUndefined();
    await backend.connect(first);
    await expect.poll(() => first.connected(), { timeout: 30000 }).toBe(true);
    await first.receives('stays.txt', 'on the storage');
  });

  test('nothing is written while nothing changes', async ({ connect }) => {
    const first = await connect();
    await first.store('quiet/file.txt', 'unchanged');
    await first.settle();
    await first.sync();
    const [writes, changes] = [first.writes.length, (await first.events('changes')).length];
    for (let i = 0; i < 4; i++) { await first.sync(); }
    expect(first.writes.slice(writes)).toEqual([]);
    expect((await first.events('changes')).slice(changes)).toEqual([]);
  });

  test('without a cache every read comes from the storage', async ({ connect }) => {
    const [first, second] = [await connect(), await connect()];
    await first.call('setCaching', 'direct/', 'FLUSH');
    await second.call('setCaching', 'direct/', 'FLUSH');
    const direct = device => device.text('direct/note.txt', 'default');
    await first.store('direct/note.txt', 'one');
    await first.settle();
    expect(await direct(second)).toBe('one');
    await second.store('direct/note.txt', 'two');
    await second.settle();
    expect(await direct(first)).toBe('two');
    await first.call('remove', 'direct/note.txt');
    await first.settle();
    expect(await direct(second)).toBeUndefined();
  });

  test('conditional requests protect against overwriting', async ({ connect }) => {
    const first = await connect();
    const put = (body, options) => first.call('remote', 'put', 'guarded.txt', { text: body }, 'text/plain', options);
    const created = await put('one', { ifNoneMatch: '*' });
    expect([200, 201]).toContain(created.statusCode);
    expect((await put('again', { ifNoneMatch: '*' })).statusCode).toBe(412);
    const { revision } = await first.call('remote', 'get', 'guarded.txt', {});
    expect((await first.call('remote', 'get', 'guarded.txt', { ifNoneMatch: revision })).statusCode).toBe(304);
    expect([200, 201, 204]).toContain((await put('two', { ifMatch: revision })).statusCode);
    expect((await put('stale', { ifMatch: revision })).statusCode).toBe(412);
    expect((await first.call('remote', 'delete', 'guarded.txt', { ifMatch: revision })).statusCode).toBe(412);
    const current = await first.call('remote', 'get', 'guarded.txt', {});
    expect(current.body).toEqual({ text: 'two' });
    expect([200, 204]).toContain((await first.call('remote', 'delete', 'guarded.txt', { ifMatch: current.revision })).statusCode);
    expect((await put('back', { ifMatch: current.revision })).statusCode).toBe(412);
    expect((await first.call('remote', 'get', 'guarded.txt', {})).statusCode).toBe(404);
  });
});
