// Discovery of upstream repositories: what each one publishes for the Store.
//
// Two transports give the same RepoInfo:
//   graphql  every repository of a batch in one GraphQL request (repo flags, the `catalog`
//            release and its assets, mgu-repo.json), a second request only for repositories
//            that publish bare release assets. ~1 rate-limit point per 20 repositories.
//   web      no API at all: github.com's git refs, the `catalog` release download,
//            raw.githubusercontent.com and a tree-only git fetch, as the Store itself reads a
//            public repository without a token. It cannot list releases, so the releases layout
//            needs graphql.
// Files (catalog.json, manifests, artifacts) are always downloaded from GitHub's web hosts,
// which do not count against the API rate limit.

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, withRetries, getBytes, HttpError } from './http.mjs';
import { mapPool, log, SourceError } from './util.mjs';

const WEB = 'https://github.com';
const RAW = 'https://raw.githubusercontent.com';
const BATCH = 20;
const RELEASE_BATCH = 5;
const ASSET_FIELDS = 'name size downloadUrl updatedAt';

export class TransportError extends Error {}

export const catalogDownloadUrl = (repo, name = 'catalog.json') =>
  `${WEB}/${repo}/releases/download/catalog/${encodeURIComponent(name)}`;

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** A file of the repository at a commit, from raw.githubusercontent.com; null when absent. */
export async function fileAt(repo, ref, path, maxBytes = 1 << 20) {
  const bytes = await getBytes(`${RAW}/${repo}/${ref}/${encodePath(path)}`, { maxBytes });
  return bytes === null ? null : bytes.toString('utf8');
}

const splitRepo = (repo) => {
  const [owner, name] = repo.split('/');
  return { owner, name };
};

function aliasQuery(items, fields, extraVars = []) {
  const vars = [];
  const parts = [];
  const variables = {};
  items.forEach((item, i) => {
    const { owner, name } = splitRepo(item.repo);
    vars.push(`$o${i}: String!`, `$n${i}: String!`);
    variables[`o${i}`] = owner;
    variables[`n${i}`] = name;
    for (const [v, type, value] of extraVars) {
      vars.push(`$${v}${i}: ${type}`);
      variables[`${v}${i}`] = value(item);
    }
    parts.push(`r${i}: repository(owner: $o${i}, name: $n${i}) { ${fields(i)} }`);
  });
  return { query: `query(${vars.join(', ')}) { rateLimit { cost remaining resetAt } ${parts.join('\n')} }`, variables };
}

const assetsOf = (release) => (release?.releaseAssets?.nodes || []).map((a) => ({
  name: a.name, size: a.size, downloadUrl: a.downloadUrl, updatedAt: a.updatedAt,
}));

export function graphqlTransport({ token, endpoint = process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql' }) {
  let pointsUsed = 0;
  let remaining = null;

  async function graphql({ query, variables }) {
    let json;
    try {
      json = await withRetries(async () => {
        const res = await request(endpoint, {
          method: 'POST',
          timeoutMs: 90_000,
          headers: { authorization: `bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ query, variables }),
        });
        const body = await res.json();
        if (!body.data && body.errors?.some((e) => e.type === 'RATE_LIMITED')) {
          throw new HttpError('GraphQL rate limit exceeded', { transient: true });
        }
        return body;
      });
    } catch (err) {
      if (err instanceof HttpError && [401, 403].includes(err.status)) throw new TransportError(`GraphQL refused: ${err.message}`);
      throw err;
    }
    if (!json.data) throw new TransportError(`GraphQL failed: ${(json.errors || []).map((e) => e.message).join('; ')}`);
    if (json.data.rateLimit) {
      pointsUsed += json.data.rateLimit.cost;
      remaining = json.data.rateLimit.remaining;
    }
    const errorsByAlias = new Map();
    for (const e of json.errors || []) {
      const alias = e.path?.[0];
      if (alias && !errorsByAlias.has(alias)) errorsByAlias.set(alias, e);
    }
    return { data: json.data, errorsByAlias };
  }

  const aliasError = (e) => new SourceError(
    e.type === 'NOT_FOUND' ? 'repository not found (deleted, renamed or private)' : `GitHub: ${e.message}`,
    { persistent: e.type === 'NOT_FOUND' || e.type === 'FORBIDDEN' },
  );

  // A batch that fails for a transient reason fails only its repositories; an unusable token aborts.
  async function batchOrFail(batch, out, run) {
    try {
      return await run();
    } catch (err) {
      if (err instanceof TransportError) throw err;
      const error = SourceError.from(err);
      for (const { repo } of batch) out.set(repo, { ok: false, error });
      return null;
    }
  }

  async function discover(repos) {
    const out = new Map();
    for (let i = 0; i < repos.length; i += BATCH) {
      const batch = repos.slice(i, i + BATCH).map((repo) => ({ repo }));
      const answer = await batchOrFail(batch, out, () => graphql(aliasQuery(batch, () => `
        nameWithOwner isPrivate isArchived
        defaultBranchRef { target { oid } }
        catalogRelease: release(tagName: "catalog") { isDraft releaseAssets(first: 100) { nodes { ${ASSET_FIELDS} } } }
        releases(first: 1) { totalCount }
        repoManifest: object(expression: "HEAD:mgu-repo.json") { ... on Blob { text isTruncated } }`)));
      if (!answer) continue;
      const { data, errorsByAlias } = answer;
      batch.forEach(({ repo }, k) => {
        const r = data[`r${k}`];
        if (!r) {
          const e = errorsByAlias.get(`r${k}`);
          out.set(repo, { ok: false, error: e ? aliasError(e) : new SourceError('repository not found', { persistent: true }) });
          return;
        }
        const catalogAssets = r.catalogRelease && !r.catalogRelease.isDraft ? assetsOf(r.catalogRelease) : null;
        const catalogJson = catalogAssets?.find((a) => a.name === 'catalog.json');
        out.set(repo, {
          ok: true,
          repo: r.nameWithOwner,
          private: r.isPrivate,
          archived: r.isArchived,
          headOid: r.defaultBranchRef?.target?.oid ?? null,
          catalogUrl: catalogJson ? catalogDownloadUrl(r.nameWithOwner) : null,
          catalogAssets,
          releaseCount: r.releases.totalCount,
          releases: r.releases.totalCount === 0 ? [] : null,
          repoManifestText: r.repoManifest && !r.repoManifest.isTruncated ? r.repoManifest.text : null,
        });
      });
    }

    // Bare release assets matter only where there is no catalog release.
    const needReleases = [...out.entries()].filter(([, v]) => v.ok && !v.catalogUrl && v.releaseCount > 0).map(([repo]) => ({ repo }));
    for (let i = 0; i < needReleases.length; i += RELEASE_BATCH) {
      const batch = needReleases.slice(i, i + RELEASE_BATCH);
      const answer = await batchOrFail(batch, out, () => graphql(aliasQuery(batch, () => `
        releases(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes { tagName isDraft isPrerelease releaseAssets(first: 100) { nodes { ${ASSET_FIELDS} } } }
        }`)));
      if (!answer) continue;
      const { data, errorsByAlias } = answer;
      batch.forEach(({ repo }, k) => {
        const r = data[`r${k}`];
        if (!r) {
          const e = errorsByAlias.get(`r${k}`);
          out.set(repo, { ok: false, error: e ? aliasError(e) : new SourceError('releases could not be listed') });
          return;
        }
        out.get(repo).releases = r.releases.nodes.map((n) => ({
          tag: n.tagName, draft: n.isDraft, prerelease: n.isPrerelease, assets: assetsOf(n),
        }));
      });
    }
    return out;
  }

  /** The folder names directly under dir at a commit, for each request; null for a request that failed. */
  async function listDirs(requests) {
    if (!requests.length) return [];
    const { data } = await graphql(aliasQuery(requests, (i) => `object(expression: $e${i}) { ... on Tree { entries { name type } } }`,
      [['e', 'String!', (item) => `${item.oid}:${item.dir}`]]));
    return requests.map((_, i) => {
      const entries = data[`r${i}`]?.object?.entries;
      return entries ? entries.filter((e) => e.type === 'tree').map((e) => e.name) : null;
    });
  }

  return {
    name: 'graphql',
    discover,
    listDirs,
    usage: () => ({ pointsUsed, remaining }),
  };
}

/** Git's smart-HTTP ref advertisement (pkt-lines): the HEAD commit and the tags. */
export function parseRefs(buf) {
  const s = buf.toString('latin1');
  const refs = {};
  let pos = 0;
  while (pos + 4 <= s.length) {
    const len = parseInt(s.slice(pos, pos + 4), 16);
    if (Number.isNaN(len)) break;
    if (len < 4) {
      pos += 4;
      continue;
    }
    let line = s.slice(pos + 4, pos + len).replace(/\n$/, '');
    pos += len;
    const nul = line.indexOf('\0');
    if (nul >= 0) line = line.slice(0, nul);
    const m = /^([0-9a-f]{40}) (\S+)$/.exec(line);
    if (m) refs[m[2]] = m[1];
  }
  return {
    head: refs.HEAD ?? null,
    tags: Object.keys(refs).filter((r) => r.startsWith('refs/tags/') && !r.endsWith('^{}')).map((r) => r.slice(10)),
  };
}

const execGit = (args) => new Promise((resolve, reject) => {
  execFile('git', args, { timeout: 120_000, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/**
 * Folder names under dir at the default branch's head, without the API: a shallow fetch of the
 * commit's trees only (no blobs, no checkout, nothing executed) into a temporary bare repository.
 */
async function gitListDir(repo, dir) {
  const tmp = await mkdtemp(join(tmpdir(), 'mgu-tree-'));
  try {
    await execGit(['init', '-q', '--bare', tmp]);
    await execGit(['-C', tmp, 'fetch', '-q', '--depth=1', '--filter=blob:none', `${WEB}/${repo}`, 'HEAD']);
    const out = await execGit(['-C', tmp, 'ls-tree', '--name-only', '-d', `FETCH_HEAD:${dir}`]);
    return out.split('\n').filter(Boolean);
  } catch {
    return null;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export function webTransport() {
  async function inspect(repo) {
    let refs;
    try {
      const bytes = await getBytes(`${WEB}/${repo}.git/info/refs?service=git-upload-pack`, { maxBytes: 8 << 20 });
      if (bytes === null) throw new SourceError('repository not found (deleted, renamed or private)', { persistent: true });
      refs = parseRefs(bytes);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        throw new SourceError('repository not found (deleted, renamed or private)', { persistent: true });
      }
      throw err;
    }
    const catalogUrl = catalogDownloadUrl(repo);
    const catalog = await getBytes(catalogUrl);
    const manifest = !catalog && refs.head ? await fileAt(repo, refs.head, 'mgu-repo.json') : null;
    return {
      ok: true,
      repo,
      private: false,
      archived: null,
      headOid: refs.head,
      catalogUrl: catalog ? catalogUrl : null,
      catalogText: catalog ? catalog.toString('utf8') : null,
      catalogAssets: null,
      releaseCount: refs.tags.length ? null : 0,
      releases: refs.tags.length ? null : [],
      repoManifestText: manifest,
    };
  }

  return {
    name: 'web',
    async discover(repos) {
      const results = await mapPool(repos, 6, async (repo) => {
        try {
          return await inspect(repo);
        } catch (err) {
          return { ok: false, error: SourceError.from(err) };
        }
      });
      return new Map(repos.map((repo, i) => [repo, results[i]]));
    },
    listDirs: (requests) => Promise.all(requests.map((r) => gitListDir(r.repo, r.dir))),
    usage: () => ({ pointsUsed: 0, remaining: null }),
  };
}

/** auto: GraphQL with a token, web without; GraphQL that the token cannot use falls back to web. */
export async function discoverAll(kind, repos, { token }) {
  if (kind === 'web' || (kind === 'auto' && !token)) {
    if (kind === 'auto') log.notice('No GITHUB_TOKEN: reading upstream repositories anonymously from GitHub web hosts');
    const t = webTransport();
    return { transport: t, infos: await t.discover(repos) };
  }
  if (!token) throw new Error('--transport graphql needs GITHUB_TOKEN');
  const t = graphqlTransport({ token });
  try {
    return { transport: t, infos: await t.discover(repos) };
  } catch (err) {
    if (kind === 'auto' && err instanceof TransportError) {
      log.warn(`${err.message}; falling back to anonymous web reads (bare release assets cannot be listed this way)`);
      const w = webTransport();
      return { transport: w, infos: await w.discover(repos) };
    }
    throw err;
  }
}
