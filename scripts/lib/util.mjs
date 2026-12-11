import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const IN_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

// Workflow-command escaping: https://docs.github.com/actions/reference/workflow-commands-for-github-actions
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export const log = {
  info: (msg) => console.log(msg),
  notice: (msg) => console.log(IN_ACTIONS ? `::notice::${escapeData(msg)}` : `NOTE  ${msg}`),
  warn: (msg) => console.log(IN_ACTIONS ? `::warning::${escapeData(msg)}` : `WARN  ${msg}`),
  error: (msg) => console.log(IN_ACTIONS ? `::error::${escapeData(msg)}` : `ERROR ${msg}`),
  group: (title) => console.log(IN_ACTIONS ? `::group::${escapeData(title)}` : `\n== ${title}`),
  endGroup: () => { if (IN_ACTIONS) console.log('::endgroup::'); },
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Why one upstream source could not be read. `persistent` failures (gone, private, broken
 * catalog) are recorded in state.json; transient ones (network, 5xx, rate limit, a transport
 * that cannot see the data) only keep the last good data for this run.
 */
export class SourceError extends Error {
  constructor(message, { persistent = false } = {}) {
    super(message);
    this.name = 'SourceError';
    this.persistent = persistent;
  }

  static from(err) {
    if (err instanceof SourceError) return err;
    if (err?.name === 'HttpError') return new SourceError(err.message, { persistent: !err.transient && err.status !== null && err.status < 500 });
    return new SourceError(err?.message || String(err), { persistent: true });
  }
}

/** Runs fn over items with at most `limit` calls in flight; results keep the input order. */
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function readJson(path, fallback) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err.message}`);
  }
}

export async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** JSON with object keys sorted recursively, for files whose diff must only reflect real changes. */
export function stableJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

export const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
