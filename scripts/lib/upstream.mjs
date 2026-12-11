// Reading one upstream source in the layout the Store would read it on its "Releases" channel
// (mgu-store docs/PUBLISHING.md, "Which layout a GitHub source reads"):
//   catalog    the `catalog` release's catalog.json: entries are taken as published, with
//              relative artifact and icon references made absolute to that release;
//   releases   <id>@<x.y.z>.tgz assets of the releases (newest version of each id), hashed once;
//   repo-tree  mgu-repo.json, built on the head unit from source: it cannot be listed in a
//              catalog, so its components are only inventoried (requirements, README).

import { createHash } from 'node:crypto';
import { validateComponent, compareVersions, releaseTagOf, PACKAGE_ASSET, CATALOG_MAX_BYTES, SEMVER, ID } from './catalog.mjs';
import { getBytes, getJson, digest } from './http.mjs';
import { fileAt } from './github.mjs';
import { SourceError, mapPool } from './util.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function absolute(ref, base) {
  if (typeof ref !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return ref;
  return ref.includes('/') ? new URL(ref, base).href : base + encodeURIComponent(ref);
}

async function readCatalogLayout(source, info) {
  const repo = info.repo;
  const text = info.catalogText ?? (await getBytes(info.catalogUrl, { maxBytes: CATALOG_MAX_BYTES }))?.toString('utf8');
  if (text == null) throw new SourceError('catalog.json is listed in the catalog release but could not be downloaded');
  let catalog;
  try {
    catalog = JSON.parse(text);
  } catch {
    throw new SourceError('catalog.json is not valid JSON', { persistent: true });
  }
  if (!isObject(catalog) || (catalog.schema !== 1 && catalog.schema !== 2) || !Array.isArray(catalog.components)) {
    throw new SourceError('catalog.json: schema is not 1 or 2', { persistent: true });
  }
  const base = `https://github.com/${repo}/releases/download/catalog/`;
  const notes = [];
  const components = [];
  const seen = new Set();
  for (const raw of catalog.components) {
    const entry = structuredClone(raw);
    try {
      if (!isObject(entry)) throw new Error('entry is not an object');
      if (isObject(entry.artifact)) entry.artifact.url = absolute(entry.artifact.url ?? entry.artifact.name, base);
      if (typeof entry.icon === 'string') entry.icon = absolute(entry.icon, base);
      validateComponent(entry);
    } catch (err) {
      notes.push({ level: 'error', text: `skipped ${err.message}` });
      continue;
    }
    if (seen.has(entry.id)) {
      notes.push({ level: 'error', text: `catalog lists ${entry.id} twice; the first entry is kept` });
      continue;
    }
    seen.add(entry.id);
    components.push({ entry, tag: releaseTagOf(entry.artifact.url) });
  }
  if (Array.isArray(catalog.offers) && catalog.offers.length) {
    notes.push({ level: 'notice', text: `${catalog.offers.length} offer(s) not aggregated (offers carry no download)` });
  }
  if (source.channel === 'prereleases') {
    notes.push({ level: 'notice', text: 'channel "prereleases" has no effect: the source publishes one catalog release' });
  }
  return {
    layout: 'catalog',
    components,
    notes,
    upstreamSha256: createHash('sha256').update(text).digest('hex'),
  };
}

async function readReleasesLayout(source, info, ctx) {
  const allowPre = source.channel === 'prereleases';
  const newest = new Map();
  const byName = new Map();
  let meta = null;
  for (const release of info.releases.filter((r) => !r.draft && (allowPre || !r.prerelease))) {
    for (const asset of release.assets) {
      if (!byName.has(asset.name)) byName.set(asset.name, asset);
      if (asset.name === 'mgu-store.json' && !meta) meta = asset;
      const m = PACKAGE_ASSET.exec(asset.name);
      if (!m || !(asset.size > 0)) continue;
      const have = newest.get(m[1]);
      const cmp = have ? compareVersions(m[2], have.version) : 1;
      if (cmp > 0 || (cmp === 0 && m[3] === 'tgz' && have.ext !== 'tgz')) {
        newest.set(m[1], { id: m[1], version: m[2], ext: m[3], asset, tag: release.tag });
      }
    }
  }
  if (!newest.size) return null;

  const notes = [];
  let apps = {};
  if (meta) {
    try {
      apps = (await getJson(meta.downloadUrl, { maxBytes: 1 << 20 }))?.apps ?? {};
    } catch (err) {
      notes.push({ level: 'warning', text: `mgu-store.json unreadable (${err.message}); ids shown without titles` });
    }
  }

  const picked = [...newest.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const components = await mapPool(picked, ctx.downloadConcurrency, async (n) => {
    if (n.ext !== 'tgz') {
      notes.push({ level: 'warning', text: `${n.id}@${n.version} is published only as .mgu; a catalog lists .tgz packages only` });
      return null;
    }
    const { asset } = n;
    const prev = ctx.previousPackages[n.id];
    let sha256;
    if (prev?.source === source.repo && prev.artifact.url === asset.downloadUrl && prev.artifact.size === asset.size &&
        prev.assetUpdatedAt === asset.updatedAt && prev.verified) {
      sha256 = prev.artifact.sha256;
    } else {
      try {
        const d = await digest(asset.downloadUrl);
        if (d.size !== asset.size) throw new Error(`downloaded ${d.size} bytes, the release lists ${asset.size}`);
        sha256 = d.sha256;
      } catch (err) {
        notes.push({ level: 'error', text: `${n.id}@${n.version}: could not hash ${asset.name} (${err.message})` });
        return null;
      }
    }
    const t = isObject(apps[n.id]) ? apps[n.id] : {};
    const entry = { id: n.id, kind: 'app', version: n.version };
    if (typeof t.title === 'string') entry.title = t.title;
    if (typeof t.description === 'string') entry.description = t.description;
    if (typeof t.author === 'string') entry.author = t.author;
    entry.artifact = { name: asset.name, size: asset.size, sha256, url: asset.downloadUrl };
    // The Store's releases layout makes every such app removable; the catalog must say so itself.
    entry.uninstallable = true;
    if (typeof t.icon === 'string') {
      const icon = /^https:\/\//.test(t.icon) ? t.icon : byName.get(t.icon)?.downloadUrl;
      if (icon) {
        entry.icon = icon;
        if (typeof t.iconSha256 === 'string') entry.iconSha256 = t.iconSha256;
      }
    }
    if (isObject(t.texts)) entry.texts = t.texts;
    try {
      validateComponent(entry);
    } catch (err) {
      notes.push({ level: 'error', text: `skipped ${err.message}` });
      return null;
    }
    return { entry, tag: n.tag, assetUpdatedAt: asset.updatedAt, verified: true };
  });
  return { layout: 'releases', components: components.filter(Boolean), notes, upstreamSha256: null };
}

async function readRepoTree(source, info, ctx) {
  let manifest;
  try {
    manifest = JSON.parse(info.repoManifestText);
  } catch {
    throw new SourceError('mgu-repo.json is not valid JSON', { persistent: true });
  }
  if (!isObject(manifest)) throw new SourceError('mgu-repo.json is not an object', { persistent: true });
  const repo = info.repo;
  const commit = info.headOid;
  const notes = [];
  // A missing manifest is no version; a failed download fails the source (it keeps its last record).
  const versionAt = async (dir, names) => {
    if (typeof dir !== 'string') return null;
    for (const name of names) {
      const text = await fileAt(repo, commit, `${dir}/${name}`);
      if (!text) continue;
      try {
        const m = JSON.parse(text);
        if (SEMVER.test(m.version)) return { version: m.version, title: typeof m.title === 'string' ? m.title : null };
      } catch {
        // not this manifest; try the next name
      }
    }
    return null;
  };

  const valid = (list) => (Array.isArray(list) ? list : []).filter((c) => isObject(c) && typeof c.id === 'string' && ID.test(c.id));
  const declared = [
    ...valid(manifest.components),
    ...valid(manifest.tools).map((t) => ({ ...t, kind: 'tool', mguProvides: t.provides ?? t.mguProvides })),
  ];

  const inventory = await mapPool(declared, 6, async (c) => {
    const found = SEMVER.test(c.version ?? '') ? null
      : await versionAt(c.path, c.kind === 'tool' ? ['component.json'] : ['mgu-app.json', 'app.json', 'package.json']);
    return {
      id: c.id,
      kind: c.kind === 'tool' ? 'tool' : 'app',
      version: SEMVER.test(c.version ?? '') ? c.version : found?.version ?? null,
      title: c.title ?? found?.title ?? null,
      provides: typeof c.mguProvides === 'string' ? c.mguProvides : null,
    };
  });

  const apps = manifest.apps;
  if (isObject(apps) && typeof apps.path === 'string') {
    const dir = apps.path.replace(/\/\*$/, '');
    let names = null;
    try {
      [names] = await ctx.transport.listDirs([{ repo, oid: commit, dir }]);
    } catch {
      names = null;
    }
    if (names === null) {
      notes.push({ level: 'notice', text: `the app folders under ${apps.path} could not be listed` });
    } else {
      const exclude = Array.isArray(apps.exclude) ? apps.exclude : [];
      const listed = names.filter((n) => ID.test(n) && !exclude.includes(n));
      const found = await mapPool(listed, 6, (n) => versionAt(`${dir}/${n}`, [apps.manifest || 'package.json']));
      listed.forEach((id, i) => inventory.push({ id, kind: 'app', version: found[i]?.version ?? null, title: found[i]?.title ?? null, provides: null }));
    }
  }
  inventory.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { layout: 'repo-tree', components: [], inventory, notes, commit, upstreamSha256: null };
}

/** Everything one source offers; throws a SourceError when it cannot be read. */
export async function readSource(source, info, ctx) {
  if (!info.ok) throw info.error;
  if (info.private) {
    throw new SourceError('private repository: the head unit could not download its packages from this catalog', { persistent: true });
  }
  let result = null;
  if (info.catalogUrl) {
    result = await readCatalogLayout(source, info);
  } else if (info.releases === null) {
    throw new SourceError('no catalog release; listing its release assets needs the GitHub API (GITHUB_TOKEN)');
  } else {
    result = info.releases.length ? await readReleasesLayout(source, info, ctx) : null;
    if (!result && info.repoManifestText) result = await readRepoTree(source, info, ctx);
  }
  if (!result) {
    throw new SourceError('publishes nothing the Store reads: no catalog release, no <id>@x.y.z.tgz release assets, no mgu-repo.json', { persistent: true });
  }
  if (info.archived) result.notes.push({ level: 'notice', text: 'the repository is archived' });
  return result;
}
