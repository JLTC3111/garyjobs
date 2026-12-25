import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {createDiscoveryHandler} from '../api/discovery.js';
import {createVacancyHandler} from '../api/vacancy.js';

const dist = new URL('../dist/', import.meta.url);
const rules = {};
let path;
for (const line of (await readFile(new URL('_headers', dist), 'utf8')).split('\n')) {
  if (!line.trim() || line.trim().startsWith('#')) continue;
  if (!/^\s/.test(line)) { path = line.trim(); rules[path] = {}; continue; }
  const colon = line.indexOf(':');
  rules[path][line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
}

test('pages made by the function carry the same protections as the static files', async () => {
  const protections = rules['/*'];
  assert.equal(protections['X-Frame-Options'], 'SAMEORIGIN');
  assert.equal(protections['X-Content-Type-Options'], 'nosniff');
  const request = async (handler, url) => {
    let headers;
    await handler({url, method: 'GET', headers: {}}, {writeHead(_, sent) { headers = sent; return {end() {}}; }});
    return headers;
  };
  const discovery = createDiscoveryHandler(async () => []), vacancy = createVacancyHandler(async () => null);
  // Netlify does not apply the _headers file to these pages.
  for (const [handler, url] of [[discovery, '/'], [discovery, '/sitemap.xml'], [vacancy, '/jobs/teacher']]) {
    const headers = await request(handler, url);
    for (const [name, value] of Object.entries(protections)) assert.equal(headers[name], value, `${name} on ${url}`);
  }
});

test('only photos, icons, fonts and videos may be kept by browsers without checking', async () => {
  assert.deepEqual(Object.keys(rules).filter(name => rules[name]['Cache-Control']), ['/assets/*']);
  const files = await readdir(new URL('assets/', dist), {recursive: true, withFileTypes: true});
  const other = files.filter(file => file.isFile() && file.name !== '.DS_Store' && !/\.(webp|png|svg|jpe?g|heic|woff2|ttf|mp4)$/i.test(file.name)).map(file => file.name);
  // A provenance note that no page loads. Scripts and styles belong outside assets/.
  assert.deepEqual(other, ['teaching-jobs-logo-provenance.json']);
});
