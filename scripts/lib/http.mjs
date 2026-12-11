import { createHash } from 'node:crypto';
import { sleep } from './util.mjs';

const USER_AGENT = 'mgu-catalog-aggregator (+https://github.com/robertnisipeanu/mgu-store)';
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
// A rate-limit reset further away than this is not waited for: the run keeps the last good data instead.
const MAX_RATE_LIMIT_WAIT_MS = 90_000;

export class HttpError extends Error {
  constructor(message, { status = null, transient = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
  }
}

const shortUrl = (url) => {
  const u = new URL(url);
  return `${u.host}${u.pathname}`;
};

function retryDelay(res) {
  const retryAfter = Number(res.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (res.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset)) {
    return Math.max(0, reset * 1000 - Date.now()) + 1000;
  }
  return null;
}

/**
 * One HTTP request. Non-2xx answers throw an HttpError, except the statuses listed in `allow`
 * (e.g. 404 to probe for a file), which are returned to the caller.
 */
export async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 60_000, allow = [] } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      body,
      redirect: 'follow',
      headers: { 'user-agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'timed out' : (err.cause?.code || err.cause?.message || err.message);
    throw new HttpError(`${method} ${shortUrl(url)}: ${reason}`, { transient: true });
  }
  if (res.ok || allow.includes(res.status)) return res;

  const text = await res.text().catch(() => '');
  let detail = '';
  try {
    detail = String(JSON.parse(text).message || '');
  } catch {
    detail = '';
  }
  if (detail.length > 160) detail = `${detail.slice(0, 157)}...`;
  const rateLimited = res.status === 429 ||
    (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(detail)));
  throw new HttpError(`${method} ${shortUrl(url)}: HTTP ${res.status}${detail ? ` (${detail})` : ''}`, {
    status: res.status,
    transient: TRANSIENT_STATUS.has(res.status) || rateLimited,
    retryAfterMs: rateLimited || res.status === 503 ? retryDelay(res) : null,
  });
}

/** Retries fn on transient HTTP errors with exponential backoff (or the server's Retry-After). */
export async function withRetries(fn, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof HttpError) || !err.transient || attempt >= retries) throw err;
      if (err.retryAfterMs !== null && err.retryAfterMs > MAX_RATE_LIMIT_WAIT_MS) throw err;
      const backoff = err.retryAfterMs ?? Math.min(20_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
      await sleep(backoff);
    }
  }
}

async function readBody(res, maxBytes, onChunk) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new HttpError(`${shortUrl(res.url)}: ${declared} bytes, more than the ${maxBytes} allowed`);
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(`${shortUrl(res.url)}: more than the ${maxBytes} bytes allowed`);
      if (onChunk) onChunk(chunk);
      else chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(`${shortUrl(res.url)}: download interrupted (${err.cause?.code || err.message})`, { transient: true });
  }
  return onChunk ? size : Buffer.concat(chunks);
}

/** GET a small file; null when the server answers 404. */
export function getBytes(url, { headers, maxBytes = 4 << 20, timeoutMs } = {}) {
  return withRetries(async () => {
    const res = await request(url, { headers, timeoutMs, allow: [404] });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    return readBody(res, maxBytes);
  });
}

export async function getJson(url, opts) {
  const bytes = await getBytes(url, opts);
  if (bytes === null) return null;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new HttpError(`${shortUrl(url)}: not valid JSON`);
  }
}

/** Streams a download through SHA-256 without keeping it: { size, sha256 }. */
export function digest(url, { maxBytes = 512 << 20, timeoutMs = 20 * 60_000 } = {}) {
  return withRetries(async () => {
    const hash = createHash('sha256');
    const res = await request(url, { timeoutMs, headers: { accept: 'application/octet-stream' } });
    const size = await readBody(res, maxBytes, (chunk) => hash.update(chunk));
    return { size, sha256: hash.digest('hex') };
  });
}
