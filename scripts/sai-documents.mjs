#!/usr/bin/env node
/**
 * Writes the documents that a SAI authorization agent reads about an app:
 * who it is, what data it needs and why, and a shape tree per module.
 * They are static files. See docs/sai-experimental.md for the settings.
 *
 *   node scripts/sai-documents.mjs sai.json public/sai
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const INTEROP = 'http://www.w3.org/ns/solid/interop#';
const TREES = 'http://www.w3.org/ns/shapetrees#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const ODRL = 'http://www.w3.org/ns/odrl/2/';
const LANGUAGE = 'http://www.w3.org/2001/XMLSchema#language';
const MODES = { r: [ODRL + 'read'], rw: [ODRL + 'read', 'https://www.w3.org/ns/lws#create', ODRL + 'modify', ODRL + 'delete'] };

const id = value => ({ '@id': value });
const language = value => ({ '@value': value, '@type': LANGUAGE });

/** Returns `{ relative file name: document }`. */
export function saiDocuments({ base, name, logo, redirectUris, callback, reason, modules }) {
  if (!base?.endsWith('/')) { throw new Error('`base` must be the public address of the output folder, ending in a slash.'); }
  if (!name || !redirectUris?.length || !Object.keys(modules || {}).length) { throw new Error('`name`, `redirectUris` and `modules` are required.'); }
  const needs = base + 'access-needs.jsonld', words = base + 'access-needs-en.jsonld';
  const group = needs + '#group', files = {};
  const entries = Object.entries(modules).map(([module, settings]) => {
    if (!/^[A-Za-z0-9_-]+$/.test(module)) { throw new Error('Not a module name: ' + module); }
    if (!MODES[settings.access]) { throw new Error('The access of ' + module + ' must be r or rw.'); }
    const file = 'trees/' + module + '.jsonld';
    return { module, label: module, ...settings, need: needs + '#' + module, file, own: !settings.shapeTree, tree: settings.shapeTree || base + file };
  });
  files['id.jsonld'] = {
    '@context': ['https://www.w3.org/ns/solid/oidc-context.jsonld', { interop: INTEROP }],
    'client_id': base + 'id.jsonld', 'client_name': name, ...(logo && { 'logo_uri': logo }),
    'redirect_uris': redirectUris, 'grant_types': ['authorization_code', 'refresh_token'], 'response_types': ['code'],
    'scope': 'openid webid offline_access', 'token_endpoint_auth_method': 'none',
    'interop:hasAccessNeedGroup': id(group),
    'interop:hasAuthorizationCallbackEndpoint': id(callback || redirectUris[0])
  };
  files['access-needs.jsonld'] = [
    { '@id': group, '@type': [INTEROP + 'AccessNeedGroup'], [INTEROP + 'accessNecessity']: id(INTEROP + 'AccessRequired'),
      [INTEROP + 'accessScenario']: id(INTEROP + 'PersonalAccess'), [INTEROP + 'authenticatesAs']: id(INTEROP + 'SocialAgent'),
      [INTEROP + 'hasAccessDescriptionSet']: id(words), [INTEROP + 'hasAccessNeed']: entries.map(entry => id(entry.need)) },
    ...entries.map(entry => ({ '@id': entry.need, '@type': [INTEROP + 'AccessNeed'], [INTEROP + 'registeredShapeTree']: id(entry.tree),
      [INTEROP + 'accessNecessity']: id(INTEROP + 'AccessRequired'), [INTEROP + 'accessMode']: MODES[entry.access].map(id) })),
    { '@id': words, [INTEROP + 'usesLanguage']: language('en') }
  ];
  files['access-needs-en.jsonld'] = [
    { '@id': words, '@type': [INTEROP + 'AccessDescriptionSet'], [INTEROP + 'usesLanguage']: language('en') },
    { '@id': words + '#group', '@type': [INTEROP + 'AccessNeedGroupDescription'], [INTEROP + 'inAccessDescriptionSet']: id(words),
      [INTEROP + 'hasAccessNeedGroup']: id(group), [SKOS + 'prefLabel']: { '@value': name, '@language': 'en' },
      [SKOS + 'definition']: { '@value': reason || name + ' keeps its data in your storage.', '@language': 'en' } },
    ...entries.map(entry => ({ '@id': words + '#' + entry.module, '@type': [INTEROP + 'AccessNeedDescription'],
      [INTEROP + 'inAccessDescriptionSet']: id(words), [INTEROP + 'hasAccessNeed']: id(entry.need),
      [SKOS + 'prefLabel']: { '@value': entry.reason || entry.label, '@language': 'en' } }))
  ];
  for (const { file, tree, label, own } of entries) {
    if (!own) { continue; }
    const set = tree.replace(/\.jsonld$/, '-en.jsonld');
    const description = { '@id': set + '#description', [TREES + 'inDescriptionSet']: id(set), [TREES + 'describes']: id(tree) };
    files[file] = [
      { '@id': tree, '@type': [TREES + 'ShapeTree'], [TREES + 'expectsType']: id(TREES + 'NonRDFResource') },
      { '@id': set, [TREES + 'usesLanguage']: language('en') }, description
    ];
    files[file.replace(/\.jsonld$/, '-en.jsonld')] = [
      { '@id': set, '@type': [TREES + 'DescriptionSet'], [TREES + 'usesLanguage']: language('en') },
      { ...description, '@type': [TREES + 'Description'], [SKOS + 'prefLabel']: { '@value': label, '@language': 'en' } }
    ];
  }
  return files;
}

export async function writeSaiDocuments(settings, folder) {
  const files = saiDocuments(settings);
  for (const [file, document] of Object.entries(files)) {
    await mkdir(dirname(join(folder, file)), { recursive: true });
    await writeFile(join(folder, file), JSON.stringify(document, null, 2) + '\n');
  }
  return Object.keys(files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [settings, folder] = process.argv.slice(2);
  if (!settings || !folder) { throw new Error('Usage: node scripts/sai-documents.mjs <settings.json> <folder>'); }
  console.warn('Wrote ' + (await writeSaiDocuments(JSON.parse(await readFile(settings, 'utf8')), folder)).join(', '));
}
