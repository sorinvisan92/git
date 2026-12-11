import { ID } from './catalog.mjs';

// The Store's own rule for a GitHub source (native/mgu-updater/go/sources.go).
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const CHANNELS = ['releases', 'prereleases'];
const SOURCE_KEYS = new Set(['repo', 'enabled', 'channel', 'include', 'exclude', 'notes']);
const REFERENCE_KEYS = new Set(['repo', 'notes']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Validates sources.json and fills in defaults; throws with every problem found. */
export function parseConfig(json) {
  const problems = [];
  if (!isObject(json) || !Array.isArray(json.sources)) {
    throw new Error('sources.json must be an object with a "sources" array');
  }
  const seen = new Map();
  const checkRepo = (repo, where) => {
    if (typeof repo !== 'string' || !REPO.test(repo)) {
      problems.push(`${where}: repo must be "owner/name"`);
      return false;
    }
    const key = repo.toLowerCase();
    if (seen.has(key)) {
      problems.push(`${where}: ${repo} is already listed at ${seen.get(key)}`);
      return false;
    }
    seen.set(key, where);
    return true;
  };
  const idList = (value, field, where) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !ID.test(id))) {
      problems.push(`${where}: ${field} must be an array of component ids`);
      return [];
    }
    return [...new Set(value)];
  };

  const sources = json.sources.map((s, i) => {
    const where = `sources[${i}]`;
    if (!isObject(s)) {
      problems.push(`${where}: must be an object`);
      return null;
    }
    for (const k of Object.keys(s)) if (!SOURCE_KEYS.has(k)) problems.push(`${where}: unknown field "${k}"`);
    checkRepo(s.repo, where);
    if (s.enabled !== undefined && typeof s.enabled !== 'boolean') problems.push(`${where}: enabled must be true or false`);
    if (s.channel !== undefined && !CHANNELS.includes(s.channel)) problems.push(`${where}: channel must be one of ${CHANNELS.join(', ')}`);
    if (s.notes !== undefined && typeof s.notes !== 'string') problems.push(`${where}: notes must be a string`);
    const include = idList(s.include, 'include', where);
    const exclude = idList(s.exclude, 'exclude', where);
    const both = include.filter((id) => exclude.includes(id));
    if (both.length) problems.push(`${where}: ${both.join(', ')} both included and excluded`);
    return {
      repo: s.repo,
      enabled: s.enabled !== false,
      channel: s.channel ?? 'releases',
      include,
      exclude,
      notes: s.notes ?? '',
    };
  });

  const reference = (json.reference ?? []).map((r, i) => {
    const where = `reference[${i}]`;
    if (!isObject(r)) {
      problems.push(`${where}: must be an object`);
      return null;
    }
    for (const k of Object.keys(r)) if (!REFERENCE_KEYS.has(k)) problems.push(`${where}: unknown field "${k}"`);
    checkRepo(r.repo, where);
    return { repo: r.repo, notes: typeof r.notes === 'string' ? r.notes : '' };
  });
  if (json.reference !== undefined && !Array.isArray(json.reference)) problems.push('reference must be an array');

  if (problems.length) throw new Error(`sources.json is invalid:\n  - ${problems.join('\n  - ')}`);
  return { sources, reference };
}
