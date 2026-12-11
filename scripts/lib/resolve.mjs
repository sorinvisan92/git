// One id per catalog (the Store refuses a catalog that lists an id twice): the first source in
// sources.json wins, after its include/exclude lists. Then every requirement of what was kept is
// checked against the providers the head unit would actually have.

import { compareVersions } from './catalog.mjs';

/**
 * sources: enabled sources in priority order; results: Map repo -> source result (components
 * may be last-good copies); builtinIds: ids published by the reference sources, which the Store
 * always has and which an aggregated copy must not shadow.
 */
export function selectComponents(sources, results, builtinIds) {
  const selected = new Map();
  const conflicts = [];
  const excluded = new Map();
  const configNotes = [];

  for (const source of sources) {
    const result = results.get(source.repo);
    if (!result) continue;
    const offered = new Set(result.components.map((c) => c.entry.id));
    for (const id of source.include) {
      if (!offered.has(id) && !result.stale) configNotes.push({ source: source.repo, text: `include lists ${id}, which the source does not publish` });
    }
    for (const id of source.exclude) {
      if (!offered.has(id) && !result.stale) configNotes.push({ source: source.repo, text: `exclude lists ${id}, which the source does not publish` });
    }
    for (const c of result.components) {
      const { id, version } = c.entry;
      if ((source.include.length && !source.include.includes(id)) || source.exclude.includes(id)) {
        excluded.set(id, source.repo);
        continue;
      }
      if (builtinIds.has(id)) {
        conflicts.push({ id, kept: { source: builtinIds.get(id), builtin: true }, dropped: { source: source.repo, version }, reason: 'built-in' });
        continue;
      }
      const have = selected.get(id);
      if (have) {
        conflicts.push({
          id,
          kept: { source: have.source, version: have.entry.version, sha256: have.entry.artifact.sha256 },
          dropped: { source: source.repo, version, sha256: c.entry.artifact.sha256 },
          reason: have.entry.artifact.sha256 === c.entry.artifact.sha256 ? 'identical' : compareVersions(version, have.entry.version) > 0 ? 'newer-dropped' : 'priority',
        });
        continue;
      }
      selected.set(id, { ...c, source: source.repo });
    }
  }
  for (const id of selected.keys()) excluded.delete(id);

  // Direct (repo-tree) sources are not in the catalog, but the owner adds them beside it: the same
  // id there is a second copy on the head unit, which the Store installs under <id>2.
  const seenDirect = new Map();
  for (const source of sources) {
    for (const c of results.get(source.repo)?.inventory ?? []) {
      const first = selected.get(c.id) ?? seenDirect.get(c.id);
      if (first) {
        conflicts.push({
          id: c.id,
          kept: { source: first.source, version: first.entry?.version ?? first.version },
          dropped: { source: source.repo, version: c.version },
          reason: 'direct',
        });
      } else {
        seenDirect.set(c.id, { source: source.repo, version: c.version });
      }
    }
  }
  return { selected, conflicts, excluded, configNotes };
}

/**
 * providers: [{ id, version|null, provides|null, origin: 'builtin'|'direct', source }] besides the
 * catalog itself. Returns one issue per unmet requirement or capability.
 */
export function checkDependencies(selected, providers, { excluded = new Map(), builtinComplete = true } = {}) {
  const byId = new Map();
  const capabilities = new Map();
  const add = (p) => {
    if (!byId.has(p.id)) byId.set(p.id, []);
    byId.get(p.id).push(p);
    if (p.provides) {
      if (!capabilities.has(p.provides)) capabilities.set(p.provides, []);
      capabilities.get(p.provides).push(p);
    }
  };
  for (const [id, s] of selected) {
    add({ id, version: s.entry.version, provides: s.entry.mguProvides ?? null, origin: 'catalog', source: s.source });
  }
  providers.forEach(add);

  const issues = [];
  const atLeast = (p, min) => p.version !== null && compareVersions(p.version, min) >= 0;
  for (const [id, s] of [...selected].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const [dep, min] of Object.entries(s.entry.requires ?? {})) {
      const candidates = byId.get(dep) ?? [];
      const base = { id, source: s.source, dep, required: min };
      if (candidates.some((p) => (p.origin === 'catalog' || p.origin === 'builtin') && atLeast(p, min))) continue;
      const direct = candidates.filter((p) => p.origin === 'direct' && (p.version === null || atLeast(p, min)));
      if (direct.length) {
        issues.push({ ...base, status: 'external', provider: direct[0].source, version: direct[0].version });
      } else if (candidates.length) {
        const best = candidates.filter((p) => p.version !== null).sort((a, b) => compareVersions(b.version, a.version))[0];
        issues.push({ ...base, status: 'too-old', provider: best?.source ?? candidates[0].source, version: best?.version ?? null });
      } else if (excluded.has(dep)) {
        issues.push({ ...base, status: 'excluded', provider: excluded.get(dep), version: null });
      } else {
        issues.push({ ...base, status: builtinComplete ? 'missing' : 'unverified', provider: null, version: null });
      }
    }
    for (const need of s.entry.mguNeeds ?? []) {
      const providersOf = capabilities.get(need) ?? [];
      if (providersOf.some((p) => p.origin !== 'direct')) continue;
      const base = { id, source: s.source, dep: `capability:${need}`, required: null };
      if (providersOf.length) issues.push({ ...base, status: 'external', provider: providersOf[0].source, version: null });
      else issues.push({ ...base, status: builtinComplete ? 'missing' : 'unverified', provider: null, version: null });
    }
  }
  return issues;
}
