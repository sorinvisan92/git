export const entry = (id, version, extra = {}) => ({
  id,
  kind: 'app',
  version,
  artifact: { name: `${id}@${version}.tgz`, size: 10, sha256: 'a'.repeat(64), url: `https://github.com/o/r/releases/download/catalog/${id}@${version}.tgz` },
  ...extra,
});
