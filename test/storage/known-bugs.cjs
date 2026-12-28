const parked = 'After a write conflict rs.js holds the file back until the app calls resolveInterruptedWrite(). ' +
  'An app that handles the conflict event in the documented way never syncs that file again.';

/** Bugs in the shared part of rs.js, so every backend has them. Remove an entry together with its fix. */
const sharedBugs = {
  'both edit the same file: the app hears about both versions': parked,
  'both edit, one of them offline: storing a merged version is enough': parked,
  'the answer to an upload is lost, and then the other browser changes the file': parked,
  'one deletes while the other edits: the edit is not lost silently': parked,
  'one deletes offline while the other edits: the edit is not lost silently': parked,
  'name with a JavaScript object property': 'The folder listing in the cache loses a file named __proto__.',
  'without a cache every read comes from the storage': 'With the FLUSH strategy the downloaded file is dropped before getFile() returns it.',
  'text with a byte order mark, mixed line endings and emoji': 'Reading text drops a leading byte order mark.'
};

/** The shared bugs, without the scenarios that pass on this backend for a reason of its own. */
const sharedBugsExcept = (...titles) => Object.fromEntries(Object.entries(sharedBugs).filter(([title]) => !titles.includes(title)));

module.exports = { sharedBugs, sharedBugsExcept };
