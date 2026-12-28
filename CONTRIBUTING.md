Contributing
============

This repository is the Ponder Source fork of
[remotestorage/remotestorage.js](https://github.com/remotestorage/remotestorage.js).
It adds, among other things, more storage backends. Our work is on the
`distribution` branch.

Here or upstream
----------------

- **Changes to what Ponder Source added**, such as the extra storage backends,
  belong here.
- **Changes to the original library** are usually better sent to the upstream
  project, by you and under its own rules, so that all its users benefit.

Making a change
---------------

1. Create a branch from the latest `distribution`.
2. Make the change, with a test.
3. Run the tests and lint tasks that cover it.
4. Open a pull request against `distribution` in this repository. GitHub may
   suggest the upstream repository as the base, so check that before you submit.

Agents may do all of this autonomously, without asking first, but never open
pull requests upstream. They also follow [AGENTS.md](AGENTS.md).

Building and testing
--------------------

The upstream guide explains how to build, test and document the library. Read
the hosted version at https://remotestorage.io/rs.js/docs/contributing/ or find
the Markdown files in the `docs/contributing/` directory of this repo.
