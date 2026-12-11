// state.json: what was synchronised from where, with the artifacts' SHA-256, for audit and for
// idempotent runs. Timestamps move only when the data they date changes, so a run without
// upstream changes rewrites the file byte for byte.

export const emptyState = () => ({ schema: 1, catalog: null, sources: {}, packages: {} });

/** The components a source contributed to the previous catalog, to keep while it cannot be read. */
export function lastGoodComponents(repo, prevState, prevCatalogById) {
  const out = [];
  for (const [id, pkg] of Object.entries(prevState.packages ?? {})) {
    const entry = pkg.source === repo ? prevCatalogById.get(id) : null;
    if (entry) out.push({ entry, tag: pkg.tag ?? null, assetUpdatedAt: pkg.assetUpdatedAt, verified: !!pkg.verified });
  }
  return out;
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function sourceRecord(outcome, prev, now) {
  if (outcome.result) {
    const r = outcome.result;
    const record = { layout: r.layout, status: 'ok' };
    if (r.layout === 'repo-tree') {
      record.commit = r.commit ?? null;
      record.inventory = r.inventory.map(({ id, kind, version, provides }) => ({ id, kind, version, ...(provides ? { provides } : {}) }));
    } else {
      record.published = Object.fromEntries(r.components.map((c) => [c.entry.id, c.entry.version]).sort(([a], [b]) => (a < b ? -1 : 1)));
      if (r.upstreamSha256) record.upstreamSha256 = r.upstreamSha256;
    }
    const unchanged = prev && prev.status === 'ok' && sameJson(prev.published, record.published) &&
      sameJson(prev.inventory, record.inventory) && prev.upstreamSha256 === record.upstreamSha256;
    record.changedAt = unchanged ? prev.changedAt : now;
    return record;
  }
  if (outcome.error.persistent) {
    const message = outcome.error.message;
    const { status, error, errorSince, ...kept } = prev ?? {};
    return { ...kept, status: 'error', error: message, errorSince: error === message ? errorSince : now };
  }
  // A transient failure leaves the record as the last run that could read the source wrote it.
  return prev ?? { status: 'unread' };
}

/**
 * sources: every source of sources.json; outcomes: Map repo -> { result } | { error };
 * selected: Map id -> { entry, source, tag, verified, assetUpdatedAt }.
 */
export function buildState({ prev, now, sources, outcomes, selected, catalogSha256 }) {
  const state = emptyState();
  const catalogChanged = prev.catalog?.sha256 !== catalogSha256;
  state.catalog = {
    sha256: catalogSha256,
    components: selected.size,
    updatedAt: catalogChanged || !prev.catalog?.updatedAt ? now : prev.catalog.updatedAt,
  };
  for (const source of sources) {
    const prevRecord = prev.sources?.[source.repo];
    state.sources[source.repo] = source.enabled
      ? sourceRecord(outcomes.get(source.repo), prevRecord, now)
      : { status: 'disabled' };
  }
  for (const [id, s] of [...selected].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const p = prev.packages?.[id];
    const { name, size, sha256, url } = s.entry.artifact;
    const same = p && p.source === s.source && p.version === s.entry.version && p.artifact?.sha256 === sha256;
    state.packages[id] = {
      source: s.source,
      kind: s.entry.kind,
      version: s.entry.version,
      tag: s.tag ?? null,
      artifact: { name, size, sha256, url },
      verified: !!s.verified,
      syncedAt: same ? p.syncedAt : now,
      ...(s.assetUpdatedAt ? { assetUpdatedAt: s.assetUpdatedAt } : {}),
    };
  }
  return state;
}

/** What changed between two catalogs, for the summary and the pull request. */
export function diffCatalogs(prevById, nextById, nextState) {
  const added = [];
  const updated = [];
  const removed = [];
  let unchanged = 0;
  for (const [id, entry] of nextById) {
    const old = prevById.get(id);
    const source = nextState.packages[id]?.source;
    if (!old) added.push({ id, source, version: entry.version, sha256: entry.artifact.sha256 });
    else if (old.version !== entry.version || old.artifact.sha256 !== entry.artifact.sha256 || old.artifact.url !== entry.artifact.url) {
      updated.push({ id, source, from: old.version, version: entry.version, oldSha256: old.artifact.sha256, sha256: entry.artifact.sha256 });
    } else if (JSON.stringify(old) !== JSON.stringify(entry)) {
      updated.push({ id, source, from: old.version, version: entry.version, oldSha256: old.artifact.sha256, sha256: entry.artifact.sha256, metadataOnly: true });
    } else unchanged++;
  }
  for (const [id, entry] of prevById) {
    if (!nextById.has(id)) removed.push({ id, version: entry.version, sha256: entry.artifact.sha256 });
  }
  return { added, updated, removed, unchanged };
}
