// okf.js — Open Knowledge Format (OKF v0.1) bundle model.
//
// A bundle is a directory tree of markdown files. Each non-reserved file is one
// CONCEPT: a YAML frontmatter block (delimited by ---) followed by a markdown
// body. The only REQUIRED frontmatter field is a non-empty `type`. Reserved
// filenames (index.md, log.md) carry no frontmatter.
//
// Spec: https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md
// This module has zero runtime deps — a minimal frontmatter parser is enough for
// conformance (we only need the frontmatter block to parse and to expose `type`).
import fs from 'node:fs';
import path from 'node:path';

export const RESERVED = new Set(['index.md', 'log.md']);

// --- minimal YAML frontmatter parser (flat scalars + lists, the OKF shape) ---
function stripQuotes(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseSimpleYaml(src) {
  const obj = {};
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m) continue; // tolerate block-list items (consumed below) and stray lines
    const key = m[1];
    const rest = m[2];
    if (rest === '') {
      // a block list may follow:  key:\n  - a\n  - b
      const items = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
        items.push(stripQuotes(lines[++i].replace(/^\s*-\s+/, '')));
      }
      obj[key] = items.length ? items : '';
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      obj[key] = rest.slice(1, -1).split(',').map(s => stripQuotes(s)).filter(Boolean);
    } else {
      obj[key] = stripQuotes(rest);
    }
  }
  return obj;
}

// parseFrontmatter(text) -> { frontmatter, body, error }
// error is non-null when there is no parseable frontmatter block.
export function parseFrontmatter(text) {
  if (!text.startsWith('---')) {
    return { frontmatter: null, body: text, error: 'no frontmatter block (file must start with ---)' };
  }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { frontmatter: null, body: text, error: 'unterminated frontmatter block (missing closing ---)' };
  try {
    return { frontmatter: parseSimpleYaml(m[1]), body: m[2], error: null };
  } catch (e) {
    return { frontmatter: null, body: m[2], error: `unparseable frontmatter: ${e.message}` };
  }
}

// --- bundle walk ---
function walkMarkdown(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue; // skip .git etc.
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMarkdown(full, base, out);
    else if (ent.name.endsWith('.md')) out.push(path.relative(base, full));
  }
  return out;
}

// conceptId = file path within the bundle, '.md' removed (spec §2).
export const conceptIdOf = (relPath) => relPath.replace(/\.md$/, '').split(path.sep).join('/');

// Extract markdown links from a body (used for the cross-link graph + broken-link warns).
export function bodyLinks(body) {
  const links = [];
  const re = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const target = m[1].split('#')[0].trim();
    if (target && !/^[a-z]+:\/\//i.test(target) && !target.startsWith('mailto:')) links.push(target);
  }
  return links;
}

// loadConcept(bundleDir, relPath) -> concept record (frontmatter parsed).
export function loadConcept(bundleDir, relPath) {
  const text = fs.readFileSync(path.join(bundleDir, relPath), 'utf8');
  const { frontmatter, body, error } = parseFrontmatter(text);
  return {
    id: conceptIdOf(relPath),
    file: relPath,
    type: frontmatter?.type || null,
    title: frontmatter?.title || null,
    description: frontmatter?.description || null,
    tags: frontmatter?.tags || [],
    resource: frontmatter?.resource || null,
    frontmatter, body, error,
  };
}

// listConcepts(bundleDir) -> { concepts:[...], reserved:[...] }
export function listConcepts(bundleDir) {
  const files = walkMarkdown(bundleDir).sort();
  const concepts = [], reserved = [];
  for (const rel of files) {
    if (RESERVED.has(path.basename(rel))) { reserved.push(rel); continue; }
    concepts.push(loadConcept(bundleDir, rel));
  }
  return { concepts, reserved };
}

// --- conformance (spec §9) ---
// A bundle is conformant if every non-reserved .md parses to frontmatter with a
// non-empty `type`. Broken links and a missing index.md are soft warnings only.
export function validateBundle(bundleDir) {
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    return { conformant: false, conceptCount: 0, errors: [{ file: bundleDir, error: 'bundle directory does not exist' }], warnings: [] };
  }
  const { concepts } = listConcepts(bundleDir);
  const errors = [], warnings = [];
  const ids = new Set(concepts.map(c => c.id));

  for (const c of concepts) {
    if (c.error) { errors.push({ file: c.file, error: c.error }); continue; }
    if (!c.type || !String(c.type).trim()) errors.push({ file: c.file, error: 'missing required non-empty `type` field' });
    // broken cross-links are tolerated by the spec (may be not-yet-written): warn only.
    for (const link of bodyLinks(c.body)) {
      const targetId = link.replace(/\.md$/, '').replace(/\/$/, '');
      const dirId = targetId.endsWith('/index') ? targetId : null;
      if (!ids.has(targetId) && !ids.has(targetId + '/index') && !(dirId && ids.has(dirId))) {
        warnings.push({ file: c.file, warning: `cross-link target not found in bundle: ${link}` });
      }
    }
  }
  if (!fs.existsSync(path.join(bundleDir, 'index.md'))) {
    warnings.push({ file: 'index.md', warning: 'no root index.md (progressive disclosure will be synthesized on the fly)' });
  }
  return { conformant: errors.length === 0, conceptCount: concepts.length, errors, warnings };
}

// --- progressive disclosure: survey a bundle before reading docs (spec §6) ---
// Prefers a real index.md; otherwise synthesizes a catalog from concept frontmatter.
export function surveyBundle(bundleDir) {
  const { concepts } = listConcepts(bundleDir);
  const indexPath = path.join(bundleDir, 'index.md');
  const catalog = concepts.map(c => ({
    id: c.id, type: c.type, title: c.title || path.basename(c.file, '.md'),
    description: c.description || null, tags: c.tags,
  }));
  return {
    hasIndex: fs.existsSync(indexPath),
    indexRaw: fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : null,
    conceptCount: concepts.length,
    catalog,
  };
}

// --- index.md generation (producers MAY generate it; spec §6) ---
// Groups concepts by `type`, each entry `* [title](rel) - description`.
export function generateIndex(bundleDir) {
  const { concepts } = listConcepts(bundleDir);
  const byType = new Map();
  for (const c of concepts) {
    const t = c.type || 'Untyped';
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t).push(c);
  }
  const sections = [];
  for (const t of [...byType.keys()].sort()) {
    const rows = byType.get(t).sort((a, b) => a.id.localeCompare(b.id)).map(c => {
      const title = c.title || path.basename(c.file, '.md');
      const desc = c.description ? ` - ${c.description}` : '';
      return `* [${title}](${c.file})${desc}`;
    });
    sections.push(`# ${t}\n\n${rows.join('\n')}`);
  }
  return sections.join('\n\n') + '\n';
}

// --- concept-level diff: what an enrichment agent changed (staging vs canonical) ---
export function diffBundles(canonicalDir, stagingDir) {
  const canon = new Map();
  if (fs.existsSync(canonicalDir)) for (const c of listConcepts(canonicalDir).concepts) canon.set(c.file, c);
  const stage = new Map();
  for (const c of listConcepts(stagingDir).concepts) stage.set(c.file, c);

  const added = [], modified = [], unchanged = [];
  for (const [file, sc] of stage) {
    if (!canon.has(file)) { added.push(file); continue; }
    const a = fs.readFileSync(path.join(canonicalDir, file), 'utf8');
    const b = fs.readFileSync(path.join(stagingDir, file), 'utf8');
    (a === b ? unchanged : modified).push(file);
  }
  const removed = [...canon.keys()].filter(f => !stage.has(f));
  return { added, modified, removed, unchanged };
}
