import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readSource } from '../scripts/lib/upstream.mjs';
import { selectComponents, checkDependencies } from '../scripts/lib/resolve.mjs';
import { buildState, lastGoodComponents, diffCatalogs, emptyState } from '../scripts/lib/state.mjs';
import { SourceError } from '../scripts/lib/util.mjs';
import { entry } from './helpers.mjs';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const source = (repo, extra = {}) => ({ repo, enabled: true, channel: 'releases', include: [], exclude: [], notes: '', ...extra });
const info = (repo, extra = {}) => ({ ok: true, repo, private: false, archived: false, headOid: 'f'.repeat(40), catalogUrl: null, releases: [], repoManifestText: null, ...extra });
const ctx = (previousPackages = {}) => ({ transport: { listDirs: async (r) => r.map(() => null) }, previousPackages, downloadConcurrency: 2 });

test('a catalog release is read as published, with relative references made absolute', async () => {
  const catalog = {
    schema: 2,
    components: [
      { ...entry('jap_sysmon', '1.0.6'), icon: 'jap_sysmon.png', artifact: { ...entry('jap_sysmon', '1.0.6').artifact, url: undefined } },
      entry('jap_sysmon', '1.0.7'),
      { id: 'broken', kind: 'app', version: '1.0' },
    ],
  };
  const r = await readSource(source('o/r'), info('o/r', { catalogUrl: 'x', catalogText: JSON.stringify(catalog) }), ctx());
  assert.equal(r.layout, 'catalog');
  assert.equal(r.components.length, 1);
  const e = r.components[0].entry;
  assert.equal(e.artifact.url, 'https://github.com/o/r/releases/download/catalog/jap_sysmon%401.0.6.tgz');
  assert.equal(e.icon, 'https://github.com/o/r/releases/download/catalog/jap_sysmon.png');
  assert.equal(r.components[0].tag, 'catalog');
  assert.ok(r.notes.some((n) => /twice/.test(n.text)));
  assert.ok(r.notes.some((n) => /skipped entry broken/.test(n.text)));
  assert.match(r.upstreamSha256, /^[0-9a-f]{64}$/);
});

test('a broken catalog is a persistent error; an unreachable repository is reported as such', async () => {
  await assert.rejects(readSource(source('o/r'), info('o/r', { catalogUrl: 'x', catalogText: '{"schema":3}' }), ctx()),
    (err) => err instanceof SourceError && err.persistent);
  await assert.rejects(readSource(source('o/r'), { ok: false, error: new SourceError('gone', { persistent: true }) }, ctx()), /gone/);
  await assert.rejects(readSource(source('o/r'), info('o/r', { releases: null }), ctx()), (err) => !err.persistent && /needs the GitHub API/.test(err.message));
});

const asset = (name, size = 4, updatedAt = '2026-01-01T00:00:00Z') => ({ name, size, updatedAt, downloadUrl: `https://github.com/o/r/releases/download/t/${encodeURIComponent(name)}` });

test('bare release assets: newest version per id, .tgz over .mgu, prereleases only on that channel', async () => {
  const body = Buffer.from('pkg!');
  const sha = createHash('sha256').update(body).digest('hex');
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  const releases = [
    { tag: 'v3', draft: false, prerelease: true, assets: [asset('acme_a@3.0.0.tgz')] },
    { tag: 'v2', draft: false, prerelease: false, assets: [asset('acme_a@2.0.0.mgu'), asset('acme_a@2.0.0.tgz'), asset('acme_b@1.0.0.mgu')] },
    { tag: 'v1', draft: false, prerelease: false, assets: [asset('acme_a@1.0.0.tgz')] },
    { tag: 'd', draft: true, prerelease: false, assets: [asset('acme_c@9.0.0.tgz')] },
  ];
  const stable = await readSource(source('o/r'), info('o/r', { releases }), ctx());
  assert.equal(stable.layout, 'releases');
  assert.deepEqual(stable.components.map((c) => `${c.entry.id}@${c.entry.version}`), ['acme_a@2.0.0']);
  assert.equal(stable.components[0].entry.artifact.sha256, sha);
  assert.equal(stable.components[0].entry.uninstallable, true);
  assert.ok(stable.notes.some((n) => /acme_b@1\.0\.0 is published only as \.mgu/.test(n.text)));

  const pre = await readSource(source('o/r', { channel: 'prereleases' }), info('o/r', { releases }), ctx());
  assert.deepEqual(pre.components.map((c) => `${c.entry.id}@${c.entry.version}`), ['acme_a@3.0.0']);
});

test('a release asset already hashed is not downloaded again; a size mismatch is refused', async () => {
  const a = asset('acme_a@1.0.0.tgz', 4);
  const prev = { acme_a: { source: 'o/r', verified: true, assetUpdatedAt: a.updatedAt, artifact: { url: a.downloadUrl, size: 4, sha256: 'b'.repeat(64) } } };
  globalThis.fetch = async () => assert.fail('must not download');
  const r = await readSource(source('o/r'), info('o/r', { releases: [{ tag: 't', draft: false, prerelease: false, assets: [a] }] }), ctx(prev));
  assert.equal(r.components[0].entry.artifact.sha256, 'b'.repeat(64));

  globalThis.fetch = async () => new Response(Buffer.from('12345'), { status: 200 });
  const bad = await readSource(source('o/r'), info('o/r', { releases: [{ tag: 't', draft: false, prerelease: false, assets: [a] }] }), ctx());
  assert.equal(bad.components.length, 0);
  assert.ok(bad.notes.some((n) => /downloaded 5 bytes, the release lists 4/.test(n.text)));
});

const result = (components, extra = {}) => ({ layout: 'catalog', components: components.map((e) => ({ entry: e })), inventory: [], notes: [], ...extra });

test('conflicts: priority order, include/exclude, built-in ids, direct duplicates', () => {
  const sources = [source('a/one'), source('b/two', { exclude: ['x_skip'] }), source('c/three', { include: ['only_me'] }), source('d/tree')];
  const results = new Map([
    ['a/one', result([entry('dup', '1.0.0'), entry('same', '1.0.0')])],
    ['b/two', result([entry('dup', '2.0.0', { artifact: { ...entry('dup', '2.0.0').artifact, sha256: 'c'.repeat(64) } }), entry('same', '1.0.0'), entry('x_skip', '1.0.0'), entry('mgu-deploy', '9.0.0')])],
    ['c/three', result([entry('only_me', '1.0.0'), entry('not_me', '1.0.0')])],
    ['d/tree', { layout: 'repo-tree', components: [], inventory: [{ id: 'only_me', kind: 'app', version: '0.1.0' }], notes: [] }],
  ]);
  const { selected, conflicts, excluded, configNotes } = selectComponents(sources, results, new Map([['mgu-deploy', 'robertnisipeanu/mgu-store']]));
  assert.deepEqual([...selected.keys()].sort(), ['dup', 'only_me', 'same']);
  assert.equal(selected.get('dup').source, 'a/one');
  const reasons = Object.fromEntries(conflicts.map((c) => [c.id, c.reason]));
  assert.deepEqual(reasons, { dup: 'newer-dropped', same: 'identical', 'mgu-deploy': 'built-in', only_me: 'direct' });
  assert.deepEqual([...excluded.keys()].sort(), ['not_me', 'x_skip']);
  assert.equal(configNotes.length, 0);
});

test('requirements are resolved against the catalog, the built-in source and direct sources', () => {
  const selected = new Map([
    ['app_a', { source: 's', entry: entry('app_a', '1.0.0', { requires: { tool_t: '1.0.0', 'mgu-deploy': '0.7.0', gate: '1.0.0', old_dep: '2.0.0', gone: '1.0.0', cut: '1.0.0' }, mguNeeds: ['renderer'] }) }],
    ['tool_t', { source: 's', entry: entry('tool_t', '1.2.0', { kind: 'tool' }) }],
  ]);
  const providers = [
    { id: 'mgu-deploy', version: '0.8.42', provides: null, origin: 'builtin', source: 'store' },
    { id: 'mgu-render', version: '0.6.33', provides: 'renderer', origin: 'builtin', source: 'store' },
    { id: 'gate', version: '1.2.2', provides: null, origin: 'direct', source: 'tree' },
    { id: 'old_dep', version: '1.0.0', provides: null, origin: 'builtin', source: 'store' },
  ];
  const issues = checkDependencies(selected, providers, { excluded: new Map([['cut', 'x/y']]) });
  assert.deepEqual(issues.map((i) => [i.dep, i.status]), [['gate', 'external'], ['old_dep', 'too-old'], ['gone', 'missing'], ['cut', 'excluded']]);
  assert.equal(checkDependencies(selected, [], { builtinComplete: false }).find((i) => i.dep === 'mgu-deploy').status, 'unverified');
});

test('state: unchanged input gives identical state; errors keep the last good record', () => {
  const sources = [source('a/one'), source('b/two'), source('c/off', { enabled: false })];
  const e = entry('pkg', '1.0.0');
  const selected = new Map([['pkg', { entry: e, source: 'a/one', tag: 'catalog', verified: true }]]);
  const outcomes = new Map([
    ['a/one', { result: result([e], { upstreamSha256: 'd'.repeat(64) }) }],
    ['b/two', { error: new SourceError('repository not found', { persistent: true }) }],
  ]);
  const s1 = buildState({ prev: emptyState(), now: 'T1', sources, outcomes, selected, catalogSha256: 'x' });
  assert.equal(s1.packages.pkg.syncedAt, 'T1');
  assert.deepEqual(s1.sources['b/two'], { status: 'error', error: 'repository not found', errorSince: 'T1' });
  assert.deepEqual(s1.sources['c/off'], { status: 'disabled' });

  const s2 = buildState({ prev: s1, now: 'T2', sources, outcomes, selected, catalogSha256: 'x' });
  assert.deepEqual(s2, s1);

  const transient = new Map([...outcomes, ['a/one', { error: new SourceError('HTTP 502') }]]);
  const s3 = buildState({ prev: s1, now: 'T3', sources, outcomes: transient, selected, catalogSha256: 'x' });
  assert.deepEqual(s3.sources['a/one'], s1.sources['a/one']);

  const prevCatalog = new Map([['pkg', e]]);
  assert.deepEqual(lastGoodComponents('a/one', s1, prevCatalog).map((c) => c.entry.id), ['pkg']);
  assert.deepEqual(lastGoodComponents('b/two', s1, prevCatalog), []);

  const updated = entry('pkg', '1.1.0');
  const s4 = buildState({ prev: s1, now: 'T4', sources, outcomes, selected: new Map([['pkg', { entry: updated, source: 'a/one' }]]), catalogSha256: 'y' });
  assert.equal(s4.packages.pkg.syncedAt, 'T4');
  assert.equal(s4.catalog.updatedAt, 'T4');
  const diff = diffCatalogs(prevCatalog, new Map([['pkg', updated], ['new_one', entry('new_one', '1.0.0')]]), s4);
  assert.deepEqual([diff.added.length, diff.updated.length, diff.removed.length, diff.unchanged], [1, 1, 0, 0]);
});
