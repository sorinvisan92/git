#!/usr/bin/env node
// Aggregates MGU Store sources into one catalog.json: see README.md.

import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseConfig } from './lib/config.mjs';
import { discoverAll } from './lib/github.mjs';
import { readSource } from './lib/upstream.mjs';
import { selectComponents, checkDependencies } from './lib/resolve.mjs';
import { serializeCatalog, validateCatalog } from './lib/catalog.mjs';
import { emptyState, lastGoodComponents, buildState, diffCatalogs } from './lib/state.mjs';
import { renderSection, replaceSection } from './lib/readme.mjs';
import { renderSummary } from './lib/report.mjs';
import { publishCatalog } from './lib/publish.mjs';
import { digest } from './lib/http.mjs';
import { log, mapPool, readJson, readText, writeText, stableJson, isoNow, SourceError } from './lib/util.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TRANSPORTS = ['auto', 'graphql', 'web'];

const HELP = `usage: node scripts/sync.mjs [sync] [options]
       node scripts/sync.mjs publish [--dry-run]

sync (default)        read every source of sources.json, regenerate catalog.json, state.json, README.md
  --dry-run           read everything, write nothing in the repository
  --transport <kind>  auto (default: graphql with GITHUB_TOKEN, else web) | graphql | web
  --no-verify         do not download new or changed artifacts to check their size and SHA-256
  --only <repos>      comma-separated subset of the sources (needs --dry-run)
  --out <dir>         write the generated files to <dir> instead of the repository
  --summary <file>    also write the Markdown summary to <file>

publish               upload catalog.json to the release "catalog" of $GITHUB_REPOSITORY if it differs

environment: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT`;

class UsageError extends Error {}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function setOutputs(outputs) {
  if (!process.env.GITHUB_OUTPUT) return;
  await appendFile(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
}

async function loadPreviousCatalog(path) {
  const text = await readText(path);
  if (text === null) return { text: null, byId: new Map() };
  try {
    const catalog = JSON.parse(text);
    return { text, byId: new Map((catalog.components ?? []).map((c) => [c.id, c])) };
  } catch {
    log.warn('catalog.json is not valid JSON; it is regenerated from scratch');
    return { text, byId: new Map() };
  }
}

/**
 * Downloads the artifacts that are new or changed since the last verified sync and checks them
 * against the size and SHA-256 the catalog lists. A mismatch or a dead link drops the new entry
 * (the previous one of the same source is kept if there was one); a download that fails for a
 * transient reason leaves the entry listed but unverified, to be checked on the next run.
 */
async function verifyArtifacts(selected, { prevState, prevById, verify, sourceNotes }) {
  let downloads = 0;
  const rejected = [];
  await mapPool([...selected.values()], 3, async (s) => {
    if (s.verified) return;
    const { id, version, artifact: a } = s.entry;
    const prev = prevState.packages?.[id];
    if (prev?.verified && prev.artifact.url === a.url && prev.artifact.size === a.size && prev.artifact.sha256 === a.sha256) {
      s.verified = true;
      return;
    }
    if (!verify) return;
    downloads++;
    try {
      const d = await digest(a.url);
      if (d.size === a.size && d.sha256 === a.sha256) {
        s.verified = true;
        return;
      }
      rejected.push([s, `${id}@${version}: the download is ${d.size} bytes with SHA-256 ${d.sha256}, the catalog lists ${a.size} bytes with ${a.sha256}`]);
    } catch (err) {
      const e = SourceError.from(err);
      if (e.persistent) rejected.push([s, `${id}@${version}: artifact cannot be downloaded (${err.message})`]);
      else sourceNotes(s.source).push({ level: 'warning', text: `${id}@${version} listed unverified: ${err.message}` });
    }
  });
  for (const [s, problem] of rejected) {
    const id = s.entry.id;
    const prevEntry = prevById.get(id);
    const prevPkg = prevState.packages?.[id];
    if (prevEntry && prevPkg?.source === s.source && prevEntry.artifact.sha256 !== s.entry.artifact.sha256) {
      selected.set(id, { entry: prevEntry, source: s.source, tag: prevPkg.tag, verified: !!prevPkg.verified, assetUpdatedAt: prevPkg.assetUpdatedAt });
      sourceNotes(s.source).push({ level: 'error', text: `${problem}; keeping ${prevEntry.version}` });
    } else {
      selected.delete(id);
      sourceNotes(s.source).push({ level: 'error', text: `${problem}; left out` });
    }
  }
  return downloads;
}

function logRun({ sourceRows, conflicts, issues, configNotes, selected }) {
  log.group('Sources');
  for (const r of sourceRows) {
    const head = `${r.repo} [${r.layout ?? '?'}] ${r.inCatalog} in catalog`;
    if (!r.error) log.info(`ok    ${head}`);
    else if (r.persistent) log.error(`${r.repo}: ${r.error}${r.kept ? ` (kept ${r.kept} package(s) from the last sync)` : ''}`);
    else log.warn(`${r.repo}: ${r.error}${r.kept ? ` (kept ${r.kept} package(s) from the last sync)` : ''}`);
    for (const n of r.noteObjects) (n.level === 'error' ? log.error : n.level === 'warning' ? log.warn : log.notice)(`${r.repo}: ${n.text}`);
  }
  log.endGroup();
  for (const c of conflicts) {
    const text = c.reason === 'built-in'
      ? `id conflict ${c.id}: ${c.dropped.source} ${c.dropped.version} dropped, the id belongs to the built-in source ${c.kept.source}`
      : c.reason === 'direct'
        ? `id conflict ${c.id}: ${c.kept.source} ${c.kept.version ?? '?'} and direct source ${c.dropped.source} ${c.dropped.version ?? '?'} (the Store installs the second as ${c.id}2)`
        : `id conflict ${c.id}: kept ${c.kept.source} ${c.kept.version}, dropped ${c.dropped.source} ${c.dropped.version} (${c.reason})`;
    (['identical', 'priority', 'direct'].includes(c.reason) ? log.notice : log.warn)(text);
  }
  for (const d of issues) {
    const text = `requirement ${d.id} -> ${d.dep}${d.required ? ` >= ${d.required}` : ''}: ${d.status}${d.provider ? ` (${d.provider}${d.version ? ` has ${d.version}` : ''})` : ''}`;
    (d.status === 'external' || d.status === 'unverified' ? log.notice : log.warn)(text);
  }
  for (const n of configNotes) log.warn(`sources.json ${n.source}: ${n.text}`);
  log.group(`Catalog (${selected.size} packages)`);
  for (const [id, s] of [...selected].sort(([a], [b]) => (a < b ? -1 : 1))) {
    log.info(`${id.padEnd(28)} ${s.entry.kind.padEnd(4)} ${s.entry.version.padEnd(10)} ${s.verified ? 'verified  ' : 'unverified'} ${s.source}`);
  }
  log.endGroup();
}

async function sync(opts) {
  if (!TRANSPORTS.includes(opts.transport)) throw new UsageError(`--transport must be one of ${TRANSPORTS.join(', ')}`);
  const dryRun = !!opts['dry-run'];
  const configJson = await readJson(join(ROOT, 'sources.json'), null);
  if (configJson === null) throw new Error('sources.json not found');
  const config = parseConfig(configJson);
  let sources = config.sources;
  if (opts.only) {
    if (!dryRun) throw new UsageError('--only needs --dry-run: a partial run would drop the other sources from the catalog');
    const wanted = new Set(opts.only.split(',').map((r) => r.trim().toLowerCase()).filter(Boolean));
    sources = sources.filter((s) => wanted.has(s.repo.toLowerCase()));
    if (sources.length !== wanted.size) throw new UsageError('--only names a repository that is not in sources.json');
  }
  const enabled = sources.filter((s) => s.enabled);
  const prevState = await readJson(join(ROOT, 'state.json'), emptyState());
  const prevCatalog = await loadPreviousCatalog(join(ROOT, 'catalog.json'));
  const now = isoNow();
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

  log.info(`Reading ${enabled.length} source(s) and ${config.reference.length} reference source(s)${dryRun ? ' (dry-run)' : ''}`);
  const { transport, infos } = await discoverAll(opts.transport, [...enabled.map((s) => s.repo), ...config.reference.map((r) => r.repo)], { token });
  const ctx = { transport, previousPackages: prevState.packages ?? {}, downloadConcurrency: 3 };

  const outcomes = new Map();
  await mapPool(enabled, 4, async (source) => {
    try {
      outcomes.set(source.repo, { result: await readSource(source, infos.get(source.repo), ctx) });
    } catch (err) {
      outcomes.set(source.repo, { error: SourceError.from(err) });
    }
  });

  // Reference sources (the Store's built-in one) are always on the head unit: read to check requirements, never aggregated.
  const builtinIds = new Map();
  const providers = [];
  let builtinComplete = true;
  for (const ref of config.reference) {
    try {
      const r = await readSource({ ...ref, channel: 'releases' }, infos.get(ref.repo), ctx);
      for (const c of r.components) {
        builtinIds.set(c.entry.id, ref.repo);
        providers.push({ id: c.entry.id, version: c.entry.version, provides: c.entry.mguProvides ?? null, origin: 'builtin', source: ref.repo });
      }
    } catch (err) {
      builtinComplete = false;
      log.warn(`reference ${ref.repo}: ${err.message}; requirements on its components are not checked this run`);
    }
  }

  const results = new Map();
  for (const source of enabled) {
    const o = outcomes.get(source.repo);
    if (o.result) {
      results.set(source.repo, o.result);
      continue;
    }
    const prevRecord = prevState.sources?.[source.repo];
    results.set(source.repo, {
      layout: prevRecord?.layout ?? null,
      components: lastGoodComponents(source.repo, prevState, prevCatalog.byId),
      inventory: prevRecord?.inventory ?? [],
      notes: [],
      stale: true,
    });
  }
  for (const source of enabled) {
    for (const c of results.get(source.repo).inventory ?? []) {
      providers.push({ id: c.id, version: c.version ?? null, provides: c.provides ?? null, origin: 'direct', source: source.repo });
    }
  }

  const { selected, conflicts, excluded, configNotes } = selectComponents(enabled, results, builtinIds);
  const extraNotes = new Map();
  const sourceNotes = (repo) => {
    if (!extraNotes.has(repo)) extraNotes.set(repo, []);
    return extraNotes.get(repo);
  };
  const downloads = await verifyArtifacts(selected, { prevState, prevById: prevCatalog.byId, verify: !opts['no-verify'], sourceNotes });
  const issues = checkDependencies(selected, providers, { excluded, builtinComplete });

  const components = [...selected.values()].map((s) => s.entry);
  const catalogText = serializeCatalog(components);
  validateCatalog(JSON.parse(catalogText), catalogText);
  const nextById = new Map(components.map((c) => [c.id, c]));
  const state = buildState({ prev: prevState, now, sources, outcomes, selected, catalogSha256: sha256(catalogText) });
  const stateText = stableJson(state);
  const readmePrev = (await readText(join(ROOT, 'README.md'))) ?? '# MGU Store catalog\n';
  const readmeText = replaceSection(readmePrev, renderSection({ state, catalogById: nextById, config: { ...config, sources } }));

  const files = [
    ['catalog.json', catalogText, prevCatalog.text],
    ['state.json', stateText, await readText(join(ROOT, 'state.json'))],
    ['README.md', readmeText, readmePrev],
  ];
  const changedFiles = files.filter(([, next, prev]) => next !== prev).map(([name]) => name);
  if (opts.out) {
    for (const [name, text] of files) await writeText(join(resolve(opts.out), name), text);
    log.info(`Generated files written to ${resolve(opts.out)}`);
  } else if (!dryRun) {
    for (const [name, text, prev] of files) if (text !== prev) await writeText(join(ROOT, name), text);
  }

  const inCatalog = (repo) => [...selected.values()].filter((s) => s.source === repo).length;
  const sourceRows = sources.map((source) => {
    if (!source.enabled) return { repo: source.repo, layout: null, status: 'dezactivată', inCatalog: 0, notes: [], noteObjects: [] };
    const o = outcomes.get(source.repo);
    const r = results.get(source.repo);
    const noteObjects = [...(r.notes ?? []), ...(extraNotes.get(source.repo) ?? [])];
    const left = [...excluded].filter(([, repo]) => repo === source.repo).map(([id]) => id);
    if (left.length) noteObjects.push({ level: 'notice', text: `excluded by sources.json: ${left.join(', ')}` });
    return {
      repo: source.repo,
      layout: r.layout,
      status: r.layout === 'repo-tree' ? `directă (${r.inventory.length} componente)` : 'ok',
      error: o.error?.message ?? null,
      persistent: !!o.error?.persistent,
      kept: o.error ? r.components.length : 0,
      inCatalog: inCatalog(source.repo),
      notes: noteObjects.map((n) => n.text),
      noteObjects,
    };
  });
  logRun({ sourceRows, conflicts, issues, configNotes, selected });

  const run = {
    dryRun,
    transport: transport.name,
    usage: transport.usage(),
    downloads,
    componentCount: selected.size,
    diff: diffCatalogs(prevCatalog.byId, nextById, state),
    conflicts,
    issues,
    sourceRows,
    configNotes,
    changedFiles,
  };
  const summary = renderSummary(run);
  if (opts.summary) await writeText(resolve(opts.summary), `${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  await setOutputs({ changed: changedFiles.length > 0, catalog_changed: changedFiles.includes('catalog.json') });

  const { added, updated, removed, unchanged } = run.diff;
  log.info(`\n${selected.size} packages: ${added.length} new, ${updated.length} updated, ${removed.length} removed, ${unchanged} unchanged; `
    + `${sourceRows.filter((r) => r.error).length} source error(s), ${issues.length} requirement issue(s), ${conflicts.length} id conflict(s)`);
  log.info(changedFiles.length
    ? `${dryRun ? 'Would change' : 'Changed'}: ${changedFiles.join(', ')}`
    : 'No changes: nothing to commit');
  return 0;
}

async function publish(opts) {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!repo || !token) throw new UsageError('publish needs GITHUB_REPOSITORY and GITHUB_TOKEN');
  const text = await readText(join(ROOT, 'catalog.json'));
  if (text === null) throw new Error('catalog.json not found: run the sync first');
  validateCatalog(JSON.parse(text), text);
  const result = await publishCatalog({ repo, token, text, dryRun: !!opts['dry-run'], targetCommitish: process.env.GITHUB_SHA });
  log.info(`release "catalog" of ${repo}: ${result.action} (catalog.json SHA-256 ${result.sha256})`);
  await setOutputs({ published: !/^(unchanged|would)/.test(result.action) });
  return 0;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      transport: { type: 'string', default: 'auto' },
      'no-verify': { type: 'boolean' },
      only: { type: 'string' },
      out: { type: 'string' },
      summary: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const command = positionals[0] ?? 'sync';
  if (command === 'sync') return sync(values);
  if (command === 'publish') return publish(values);
  throw new UsageError(`unknown command "${command}"`);
}

main().then((code) => {
  process.exitCode = code;
}, (err) => {
  if (err instanceof UsageError || err?.code?.startsWith('ERR_PARSE_ARGS')) {
    console.error(`${err.message}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  log.error(err.stack || err.message);
  process.exitCode = 1;
});
