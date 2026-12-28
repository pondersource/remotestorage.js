const parked = 'After a write conflict rs.js holds the file back until the app calls resolveInterruptedWrite(). ' +
  'An app that handles the conflict event in the documented way never syncs that file again.';

/** Bugs in the shared part of rs.js, so every backend has them. Remove an entry together with its fix. */
const sharedBugs = {
  'both edit the same file: the app hears about both versions': parked,
  'both edit, one of them offline: storing a merged version is enough': parked,
  'one deletes while the other edits: the edit is not lost silently': parked,
  'one deletes offline while the other edits: the edit is not lost silently': parked,
  'name with a JavaScript object property': 'The folder listing in the cache loses a file named __proto__.',
  'without a cache every read comes from the storage': 'With the FLUSH strategy the downloaded file is dropped before getFile() returns it.',
  'text with a byte order mark, mixed line endings and emoji': 'Reading text drops a leading byte order mark.'
};

module.exports = { sharedBugs };
