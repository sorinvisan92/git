// The MGU Store catalog format, as robertnisipeanu/mgu-store reads it
// (docs/PUBLISHING.md "2. Catalog", native/mgu-updater/go/catalog.go).
// Every rule here mirrors one the head unit enforces: an entry that breaks one
// makes the Store reject the whole catalog.

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
const PROVIDES = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KINDS = ['app', 'tool'];
const HMIS = ['ID7', 'ID8'];
// The Store reads catalog.json up to 4 MiB.
export const CATALOG_MAX_BYTES = 4 << 20;
// Release assets the Store's releases layout recognises: <id>@<x.y.z>.tgz or .mgu.
export const PACKAGE_ASSET = /^([a-z0-9][a-z0-9_-]{0,63})@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.(tgz|mgu)$/;

export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const present = (v) => v !== undefined && v !== null;

/** Throws with the reason the Store would refuse this catalog entry. */
export function validateComponent(c) {
  if (!isObject(c)) throw new Error('entry is not an object');
  const where = `entry ${typeof c.id === 'string' ? c.id : '?'}`;
  if (typeof c.id !== 'string' || !ID.test(c.id)) throw new Error(`${where}: id must match ${ID}`);
  if (!KINDS.includes(c.kind)) throw new Error(`${where}: kind must be "app" or "tool"`);
  if (typeof c.version !== 'string' || !SEMVER.test(c.version)) throw new Error(`${where}: version must be x.y.z`);

  const a = c.artifact;
  if (!isObject(a)) throw new Error(`${where}: artifact is missing`);
  if (a.name !== `${c.id}@${c.version}.tgz`) throw new Error(`${where}: artifact.name must be ${c.id}@${c.version}.tgz`);
  if (typeof a.sha256 !== 'string' || !SHA256.test(a.sha256)) throw new Error(`${where}: artifact.sha256 must be 64 lower-case hex digits`);
  if (!(typeof a.size === 'number' && a.size > 0)) throw new Error(`${where}: artifact.size must be a positive number`);
  if (typeof a.url !== 'string' || !/^https:\/\/[^/\s]+\/\S*$/.test(a.url)) throw new Error(`${where}: artifact.url must be an absolute https URL`);

  if (present(c.build) && !(c.build === 'unit' && c.kind === 'app')) throw new Error(`${where}: build must be "unit", for an app`);
  if (present(c.requires)) {
    if (!isObject(c.requires) || Object.entries(c.requires).some(([k, v]) => !ID.test(k) || k === c.id || typeof v !== 'string' || !SEMVER.test(v))) {
      throw new Error(`${where}: requires must map other component ids to x.y.z versions`);
    }
  }
  for (const k of ['optional', 'uninstallable']) {
    if (c[k] !== undefined && typeof c[k] !== 'boolean') throw new Error(`${where}: ${k} must be true or false`);
  }
  if (present(c.mguHmi)) {
    const h = c.mguHmi;
    if (!Array.isArray(h) || !h.length || h.some((x, i) => !HMIS.includes(x) || h.indexOf(x) !== i)) {
      throw new Error(`${where}: mguHmi must list "ID7" and/or "ID8"`);
    }
  }
  if (present(c.mguNeeds)) {
    const n = c.mguNeeds;
    if (!Array.isArray(n) || !n.length || n.some((x) => typeof x !== 'string' || !PROVIDES.test(x))) {
      throw new Error(`${where}: mguNeeds lists capabilities (lower-case names)`);
    }
  }
  if (present(c.mguProvides) && !(c.kind === 'tool' && typeof c.mguProvides === 'string' && PROVIDES.test(c.mguProvides))) {
    throw new Error(`${where}: mguProvides is one lower-case name, for a tool`);
  }
  if (present(c.icon) && (typeof c.icon !== 'string' || c.icon.length > 500)) throw new Error(`${where}: icon must be a URL of at most 500 characters`);
  if (present(c.iconSha256) && (typeof c.iconSha256 !== 'string' || !SHA256.test(c.iconSha256))) throw new Error(`${where}: iconSha256 must be 64 lower-case hex digits`);
}

/** Throws when the Store could not read the catalog: schema, unique ids, every entry, size. */
export function validateCatalog(catalog, text) {
  if (!isObject(catalog) || catalog.schema !== 2 || !Array.isArray(catalog.components)) {
    throw new Error('catalog must be { "schema": 2, "components": [...] }');
  }
  const seen = new Set();
  for (const c of catalog.components) {
    validateComponent(c);
    if (seen.has(c.id)) throw new Error(`catalog lists ${c.id} twice`);
    seen.add(c.id);
  }
  if (text !== undefined && Buffer.byteLength(text) > CATALOG_MAX_BYTES) {
    throw new Error(`catalog.json is larger than the ${CATALOG_MAX_BYTES} bytes the Store reads`);
  }
}

export function serializeCatalog(components) {
  const sorted = [...components].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return `${JSON.stringify({ schema: 2, components: sorted }, null, 2)}\n`;
}

/** The release tag an artifact URL downloads from (github.com/<owner>/<repo>/releases/download/<tag>/<name>). */
export function releaseTagOf(url) {
  const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\//.exec(url || '');
  return m ? decodeURIComponent(m[1]) : null;
}
