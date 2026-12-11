// The generated part of README.md, between two markers. It is rendered from state.json and
// catalog.json only, so it changes exactly when they do.

export const BEGIN = '<!-- BEGIN GENERATED CATALOG (scripts/sync.mjs) -->';
export const END = '<!-- END GENERATED CATALOG -->';

export const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
export const repoLink = (repo) => `[${repo}](https://github.com/${repo})`;
const day = (iso) => (iso ? iso.slice(0, 10) : '—');

const LAYOUT = { catalog: 'release `catalog`', releases: 'assets în releases', 'repo-tree': 'repo tree (`mgu-repo.json`)' };

function sourceStatus(record) {
  if (!record) return 'necitită încă';
  if (record.status === 'disabled') return 'dezactivată';
  if (record.status === 'error') return `⚠️ eroare din ${day(record.errorSince)}: ${record.error}`;
  if (record.status === 'unread') return 'necitită încă';
  if (record.layout === 'repo-tree') return 'directă (nu poate fi agregată)';
  return 'ok';
}

export function renderSection({ state, catalogById, config }) {
  const lines = [];
  const cat = state.catalog;
  lines.push(`_Catalog actualizat la ${day(cat?.updatedAt)} · ${cat?.components ?? 0} pachete · \`catalog.json\` SHA-256 \`${cat?.sha256 ?? '—'}\`_`);
  lines.push('', '### Aplicații și unelte agregate', '');
  lines.push('| Pachet | ID | Tip | Versiune | Sursă upstream | Sincronizat |', '|---|---|---|---|---|---|');
  const rows = Object.entries(state.packages).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [id, p] of rows) {
    const entry = catalogById.get(id);
    lines.push(`| ${cell(entry?.title ?? id)} | \`${id}\` | ${p.kind} | ${p.version} | ${repoLink(p.source)} | ${day(p.syncedAt)} |`);
  }
  if (!rows.length) lines.push('| _niciun pachet încă_ | | | | | |');

  lines.push('', '### Surse monitorizate', '');
  lines.push('| # | Sursă | Layout | Stare | În catalog | Note |', '|---|---|---|---|---|---|');
  const counts = new Map();
  for (const p of Object.values(state.packages)) counts.set(p.source, (counts.get(p.source) ?? 0) + 1);
  config.sources.forEach((s, i) => {
    const record = state.sources[s.repo];
    lines.push(`| ${i + 1} | ${repoLink(s.repo)} | ${LAYOUT[record?.layout] ?? '—'} | ${cell(sourceStatus(record))} | ${counts.get(s.repo) ?? 0} | ${cell(s.notes)} |`);
  });

  const direct = config.sources.filter((s) => s.enabled && state.sources[s.repo]?.layout === 'repo-tree');
  if (direct.length) {
    lines.push('', '### Surse de adăugat direct în MGU Store', '');
    lines.push('Aceste repo-uri publică doar cod sursă (`mgu-repo.json`), pe care unitatea îl construiește la instalare. '
      + 'Un `catalog.json` poate lista doar pachete deja construite, așa că ele nu pot fi incluse în catalogul agregat: '
      + 'adaugă-le separat în Store (Settings → Add source → `owner/repo` → branch-ul implicit).', '');
    lines.push('| Sursă | Componente |', '|---|---|');
    for (const s of direct) {
      const inv = state.sources[s.repo].inventory ?? [];
      const list = inv.map((c) => `\`${c.id}\`${c.version ? ` ${c.version}` : ''}`).join(', ') || '—';
      lines.push(`| ${repoLink(s.repo)} | ${cell(list)} |`);
    }
  }
  return lines.join('\n');
}

/** README text with the generated section replaced (or appended when the markers are missing). */
export function replaceSection(readme, section) {
  const block = `${BEGIN}\n${section}\n${END}`;
  const start = readme.indexOf(BEGIN);
  const end = readme.indexOf(END);
  if (start >= 0 && end > start) return readme.slice(0, start) + block + readme.slice(end + END.length);
  return `${readme.replace(/\s*$/, '')}\n\n${block}\n`;
}
