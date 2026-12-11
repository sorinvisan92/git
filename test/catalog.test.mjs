import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateComponent, validateCatalog, serializeCatalog, releaseTagOf, compareVersions } from '../scripts/lib/catalog.mjs';
import { parseConfig } from '../scripts/lib/config.mjs';
import { replaceSection, BEGIN, END } from '../scripts/lib/readme.mjs';
import { parseRefs } from '../scripts/lib/github.mjs';
import { entry } from './helpers.mjs';

test('a well-formed entry passes the Store rules', () => {
  validateComponent(entry('acme_gauges', '1.2.0', { requires: { 'mgu-deploy': '0.7.0' }, mguHmi: ['ID7'], uninstallable: true }));
  validateComponent(entry('acme-renderd', '0.3.0', { kind: 'tool', mguProvides: 'renderer', optional: true }));
});

test('entries the Store would refuse are rejected with the reason', () => {
  assert.throws(() => validateComponent(entry('Bad', '1.0.0')), /id must match/);
  assert.throws(() => validateComponent(entry('a', '1.0')), /version must be x\.y\.z/);
  assert.throws(() => validateComponent({ ...entry('a', '1.0.0'), artifact: { ...entry('a', '1.0.0').artifact, name: 'a@1.0.0.mgu' } }), /artifact\.name/);
  assert.throws(() => validateComponent(entry('a', '1.0.0', { kind: 'tool', build: 'unit' })), /build must be "unit", for an app/);
  assert.throws(() => validateComponent(entry('a', '1.0.0', { requires: { a: '1.0.0' } })), /requires/);
  assert.throws(() => validateComponent(entry('a', '1.0.0', { mguHmi: ['ID9'] })), /mguHmi/);
  assert.throws(() => validateComponent(entry('a', '1.0.0', { mguProvides: 'renderer' })), /mguProvides/);
  assert.throws(() => validateComponent({ ...entry('a', '1.0.0'), artifact: { ...entry('a', '1.0.0').artifact, url: 'a@1.0.0.tgz' } }), /absolute https/);
});

test('a catalog lists every id once and is serialised sorted', () => {
  const text = serializeCatalog([entry('b_app', '1.0.0'), entry('a_app', '2.0.0')]);
  const cat = JSON.parse(text);
  assert.deepEqual(cat.components.map((c) => c.id), ['a_app', 'b_app']);
  validateCatalog(cat, text);
  assert.throws(() => validateCatalog({ schema: 2, components: [entry('a', '1.0.0'), entry('a', '1.0.1')] }), /twice/);
});

test('versions compare numerically and release tags come from download URLs', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(releaseTagOf('https://github.com/o/r/releases/download/jap_waze_cluster%401.0.2/x.tgz'), 'jap_waze_cluster@1.0.2');
  assert.equal(releaseTagOf('https://example.com/x.tgz'), null);
});

test('sources.json is validated and defaulted', () => {
  const { sources, reference } = parseConfig({
    reference: [{ repo: 'robertnisipeanu/mgu-store' }],
    sources: [{ repo: 'a/b' }, { repo: 'c/d', enabled: false, channel: 'prereleases', include: ['x'], exclude: ['y'], notes: 'n' }],
  });
  assert.deepEqual(sources[0], { repo: 'a/b', enabled: true, channel: 'releases', include: [], exclude: [], notes: '' });
  assert.equal(sources[1].channel, 'prereleases');
  assert.equal(reference[0].repo, 'robertnisipeanu/mgu-store');
  assert.throws(() => parseConfig({ sources: [{ repo: 'a/b', exlude: [] }] }), /unknown field "exlude"/);
  assert.throws(() => parseConfig({ sources: [{ repo: 'a/b' }, { repo: 'A/B' }] }), /already listed/);
  assert.throws(() => parseConfig({ sources: [{ repo: 'a/b', channel: 'tags' }] }), /channel/);
  assert.throws(() => parseConfig({ sources: [{ repo: 'a/b', include: ['x'], exclude: ['x'] }] }), /both included and excluded/);
  assert.throws(() => parseConfig({ sources: [{ repo: 'a/b' }], reference: [{ repo: 'a/b' }] }), /already listed/);
});

test('the generated README section is replaced in place, or appended', () => {
  const readme = `# T\n\nintro\n\n${BEGIN}\nold\n${END}\n\nfooter\n`;
  const next = replaceSection(readme, 'new');
  assert.equal(next, `# T\n\nintro\n\n${BEGIN}\nnew\n${END}\n\nfooter\n`);
  assert.equal(replaceSection(next, 'new'), next);
  assert.equal(replaceSection('# T\n', 'x'), `# T\n\n${BEGIN}\nx\n${END}\n`);
});

test('git ref advertisements give the HEAD commit and tags', () => {
  const line = (s) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`;
  const head = '1'.repeat(40);
  const tag = '2'.repeat(40);
  const body = `${line('# service=git-upload-pack\n')}0000${line(`${head} HEAD\0multi_ack symref=HEAD:refs/heads/main\n`)}`
    + `${line(`${head} refs/heads/main\n`)}${line(`${tag} refs/tags/v1.0.0\n`)}${line(`${tag} refs/tags/v1.0.0^{}\n`)}0000`;
  assert.deepEqual(parseRefs(Buffer.from(body, 'latin1')), { head, tags: ['v1.0.0'] });
});
