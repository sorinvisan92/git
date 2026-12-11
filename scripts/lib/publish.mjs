// Publishing catalog.json where the Store reads it: the asset catalog.json of the release
// named "catalog" (mgu-store docs/PUBLISHING.md, "2. Catalog"). Only that small JSON file is
// uploaded; every package stays a download from its upstream repository.

import { createHash } from 'node:crypto';
import { request, withRetries, getBytes } from './http.mjs';

const TAG = 'catalog';
const ASSET = 'catalog.json';
const TEMP_ASSET = 'catalog.json.next';

const RELEASE_BODY = [
  'Catalogul agregat pentru MGU Store (BMW iDrive 7), generat automat de `scripts/sync.mjs`.',
  '',
  'În MGU Store: Settings → Add source → `owner/repo` al acestui repository → **Releases**.',
  'Store-ul citește `catalog.json` din acest release; fiecare pachet se descarcă direct din release-ul repository-ului upstream, cu dimensiunea și SHA-256 verificate de unitate.',
].join('\n');

export async function publishCatalog({ repo, token, text, dryRun = false, targetCommitish }) {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  const call = async (path, { method = 'GET', body, allow = [], retry = true } = {}) => {
    const run = () => request(`${api}/repos/${repo}${path}`, {
      method,
      allow,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = retry ? await withRetries(run) : await run();
    if (res.status === 204 || res.status === 404) {
      await res.body?.cancel();
      return res.status === 404 ? null : {};
    }
    return res.json();
  };
  const sha256 = createHash('sha256').update(text).digest('hex');

  let release = await call(`/releases/tags/${TAG}`, { allow: [404] });
  if (!release) {
    if (dryRun) return { action: `would create the release "${TAG}" and upload ${ASSET}`, sha256 };
    release = await call('/releases', {
      method: 'POST',
      retry: false,
      body: { tag_name: TAG, target_commitish: targetCommitish, name: TAG, body: RELEASE_BODY, draft: false, prerelease: false },
    });
  } else if (release.draft) {
    // The Store cannot see a draft release.
    if (dryRun) return { action: `would publish the draft release "${TAG}"`, sha256 };
    release = await call(`/releases/${release.id}`, { method: 'PATCH', body: { draft: false } });
  }

  const current = release.assets.find((a) => a.name === ASSET);
  if (current) {
    let published = typeof current.digest === 'string' ? current.digest.replace(/^sha256:/, '') : null;
    if (!published) {
      const bytes = await getBytes(`${api}/repos/${repo}/releases/assets/${current.id}`, {
        headers: { ...headers, accept: 'application/octet-stream' },
        maxBytes: 8 << 20,
      });
      published = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
    }
    if (published === sha256) return { action: 'unchanged', sha256 };
  }
  if (dryRun) return { action: current ? `would replace ${ASSET}` : `would upload ${ASSET}`, sha256 };

  // Upload under a temporary name, then swap, so the release is never without a catalog.json
  // for longer than one API call.
  const stale = release.assets.find((a) => a.name === TEMP_ASSET);
  if (stale) await call(`/releases/assets/${stale.id}`, { method: 'DELETE' });
  const uploadUrl = `${release.upload_url.replace(/\{.*\}$/, '')}?name=${encodeURIComponent(TEMP_ASSET)}`;
  const res = await request(uploadUrl, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: text, timeoutMs: 120_000 });
  const uploaded = await res.json();
  if (current) await call(`/releases/assets/${current.id}`, { method: 'DELETE' });
  await call(`/releases/assets/${uploaded.id}`, { method: 'PATCH', body: { name: ASSET } });
  return { action: current ? `replaced ${ASSET}` : `uploaded ${ASSET}`, sha256, url: `https://github.com/${repo}/releases/download/${TAG}/${ASSET}` };
}
