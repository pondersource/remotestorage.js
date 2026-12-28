/** Bugs in the shared part of rs.js, so every backend has them. Remove an entry together with its fix. */
const sharedBugs = {
  'name with a JavaScript object property': 'The folder listing in the cache loses a file named __proto__.',
  'without a cache every read comes from the storage': 'With the FLUSH strategy the downloaded file is dropped before getFile() returns it.',
  'text with a byte order mark, mixed line endings and emoji': 'Reading text drops a leading byte order mark.'
};

/** The shared bugs, without the scenarios that pass on this backend for a reason of its own. */
const sharedBugsExcept = (...titles) => Object.fromEntries(Object.entries(sharedBugs).filter(([title]) => !titles.includes(title)));

module.exports = { sharedBugs, sharedBugsExcept };
