// The run summary: GITHUB_STEP_SUMMARY, the pull request body in "pr" mode, and the console.

import { cell, repoLink } from './readme.mjs';

const DEP_STATUS = {
  external: 'doar într-o sursă directă',
  'too-old': 'versiune prea veche',
  excluded: 'exclusă în sources.json',
  missing: 'lipsește',
  unverified: 'neverificabilă',
};

const CONFLICT_REASON = {
  identical: 'același artefact (SHA-256 identic)',
  priority: 'prioritate în sources.json',
  'newer-dropped': '⚠️ sursa ignorată are versiune mai nouă',
  'built-in': 'id al sursei built-in MGU Store',
  direct: 'id dublat într-o sursă directă: Store-ul ar instala a doua copie ca `<id>2`',
};

const sha = (s) => (s ? `\`${s}\`` : '—');

export function renderSummary(run) {
  const { diff, conflicts, issues, sourceRows, configNotes } = run;
  const failing = sourceRows.filter((r) => r.error);
  const out = [];
  out.push(`## Sincronizare catalog MGU Store${run.dryRun ? ' (dry-run)' : ''}`, '');
  out.push(`**${run.componentCount} pachete în catalog** · ${diff.added.length} noi · ${diff.updated.length} actualizate · `
    + `${diff.removed.length} eliminate · ${diff.unchanged} neschimbate · ${failing.length} surse cu erori · `
    + `${issues.length} dependențe de verificat · ${conflicts.length} conflicte de ID`, '');
  const usage = run.transport === 'graphql' ? ` (${run.usage.pointsUsed} puncte GraphQL, ${run.usage.remaining ?? '?'} rămase)` : '';
  out.push(`Transport: \`${run.transport}\`${usage} · artefacte descărcate pentru SHA-256: ${run.downloads}`
    + ` · fișiere modificate: ${run.changedFiles.length ? run.changedFiles.map((f) => `\`${f}\``).join(', ') : 'niciunul'}`, '');

  if (diff.added.length) {
    out.push('### Pachete noi', '', '| ID | Versiune | Sursă | SHA-256 |', '|---|---|---|---|');
    for (const a of diff.added) out.push(`| \`${a.id}\` | ${a.version} | ${repoLink(a.source)} | ${sha(a.sha256)} |`);
    out.push('');
  }
  if (diff.updated.length) {
    out.push('### Pachete actualizate', '', '| ID | Versiune | Sursă | SHA-256 vechi → nou |', '|---|---|---|---|');
    for (const u of diff.updated) {
      const version = u.metadataOnly ? `${u.version} (doar metadate)` : `${u.from} → ${u.version}`;
      out.push(`| \`${u.id}\` | ${version} | ${repoLink(u.source)} | ${u.oldSha256 === u.sha256 ? sha(u.sha256) : `${sha(u.oldSha256)} → ${sha(u.sha256)}`} |`);
    }
    out.push('');
  }
  if (diff.removed.length) {
    out.push('### Pachete eliminate', '', '| ID | Versiune | SHA-256 |', '|---|---|---|');
    for (const r of diff.removed) out.push(`| \`${r.id}\` | ${r.version} | ${sha(r.sha256)} |`);
    out.push('');
  }

  out.push('### Surse', '', '| Sursă | Layout | Stare | În catalog | Observații |', '|---|---|---|---|---|');
  for (const r of sourceRows) {
    const state = r.error ? `❌ ${cell(r.error)}${r.kept ? ` (păstrate ${r.kept} pachete din ultima sincronizare)` : ''}` : r.status;
    out.push(`| ${repoLink(r.repo)} | ${r.layout ?? '—'} | ${state} | ${r.inCatalog} | ${cell(r.notes.join('; '))} |`);
  }
  out.push('');

  if (conflicts.length) {
    out.push('### Conflicte de ID', '', '| ID | Păstrat | Ignorat | Motiv |', '|---|---|---|---|');
    for (const c of conflicts) {
      const kept = c.kept.builtin ? `${c.kept.source} (built-in)` : `${c.kept.source} ${c.kept.version ?? ''}`;
      out.push(`| \`${c.id}\` | ${kept} | ${c.dropped.source} ${c.dropped.version ?? ''} | ${CONFLICT_REASON[c.reason]} |`);
    }
    out.push('');
  }
  if (issues.length) {
    out.push('### Dependențe', '', '| Pachet | Cere | Stare | Detalii |', '|---|---|---|---|');
    for (const d of issues) {
      const need = d.required ? `\`${d.dep}\` ≥ ${d.required}` : `\`${d.dep}\``;
      const detail = d.provider ? `${d.provider}${d.version ? ` are ${d.version}` : ''}` : 'niciun furnizor cunoscut';
      out.push(`| \`${d.id}\` | ${need} | ${DEP_STATUS[d.status]} | ${cell(detail)} |`);
    }
    out.push('');
  }
  if (configNotes.length) {
    out.push('### Configurare', '');
    for (const n of configNotes) out.push(`- ${n.source}: ${n.text}`);
    out.push('');
  }
  return out.join('\n');
}
