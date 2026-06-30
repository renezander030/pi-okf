// cli.js — pi-okf command handlers. Built on cli-foundation (JSON default, -H human).
//
// pi-okf is a Pi-agent extension for Open Knowledge Format (OKF) bundles: the
// curated, git-versioned knowledge an agent reads so it does not start every
// session from scratch, and writes back as it learns.
//
// Trust model (faithful to pi-gate):
//   --canonical  the REAL bundle: the trusted, git-versioned knowledge source.
//   --staging    the agent's writable copy it enriched. Defaults to --canonical.
// Consumption (validate/survey/read/index) is always allowed. ENRICHMENT only
// lands in the canonical bundle via `apply`, and only if the staging bundle is
// conformant AND the canonical bundle is trusted (or an explicit --override).
import fs from 'node:fs';
import path from 'node:path';
import * as fdn from '../vendor/foundation.js';
import {
  validateBundle, surveyBundle, generateIndex, loadConcept, listConcepts, diffBundles, conceptIdOf,
} from './okf.js';
import { bundleTrust, trustBundle, readRegistry, stateDir, REGISTRY_PATH } from './paths.js';

const cwd = () => process.cwd();
const bundleOf = (flags) => path.resolve(flags.bundle || cwd());

// pi-okf validate — OKF v0.1 conformance (spec §9). exit 1 if non-conformant.
function validate(flags, { human }) {
  const dir = bundleOf(flags);
  const r = validateBundle(dir);
  const { trusted, id, kind } = bundleTrust(dir);
  const data = { bundle: dir, bundleId: id, idKind: kind, trusted, ...r };
  fdn.emit(data, { human, table: () =>
    `bundle: ${dir}\nid: ${id} (${kind})  trusted: ${trusted}\n` +
    `conformant: ${r.conformant ? 'YES' : 'NO'}  concepts: ${r.conceptCount}  ` +
    `errors: ${r.errors.length}  warnings: ${r.warnings.length}\n` +
    (r.errors.length ? '\nERRORS:\n' + r.errors.map(e => `  ✗ ${e.file}: ${e.error}`).join('\n') : '') +
    (r.warnings.length ? '\nWARNINGS:\n' + r.warnings.map(w => `  ⚠ ${w.file}: ${w.warning}`).join('\n') : ''),
  });
  process.exit(r.conformant ? 0 : 1);
}

// pi-okf survey — progressive-disclosure entrypoint: what the bundle holds.
function survey(flags, { human }) {
  const dir = bundleOf(flags);
  const s = surveyBundle(dir);
  fdn.emit({ bundle: dir, hasIndex: s.hasIndex, conceptCount: s.conceptCount, catalog: s.catalog },
    { human, table: () =>
      `bundle: ${dir}  (${s.conceptCount} concepts, index.md: ${s.hasIndex ? 'present' : 'synthesized'})\n` +
      fdn.table(s.catalog, [
        { key: 'id', label: 'CONCEPT' }, { key: 'type', label: 'TYPE', width: 16 },
        { key: 'description', label: 'DESCRIPTION' },
      ]),
    });
}

// pi-okf read <conceptId> — fetch one concept for the consumption agent.
function read(args, flags) {
  const id = args[0];
  if (!id) { console.error('usage: pi-okf read <conceptId> [--bundle PATH]'); process.exit(1); }
  const dir = bundleOf(flags);
  const rel = id.endsWith('.md') ? id : `${id}.md`;
  const full = path.join(dir, rel);
  if (!fs.existsSync(full)) {
    // tolerate directory concepts addressed by their index
    const alt = path.join(dir, id, 'index.md');
    if (fs.existsSync(alt)) return fdn.out(loadConcept(dir, path.relative(dir, alt)));
    console.error(`concept not found: ${id}`); process.exit(1);
  }
  fdn.out(loadConcept(dir, rel));
}

// pi-okf index [--write] — generate the progressive-disclosure index.md.
function index(flags, { human }) {
  const dir = bundleOf(flags);
  const content = generateIndex(dir);
  if (flags.write) {
    fs.writeFileSync(path.join(dir, 'index.md'), content);
    fdn.out({ ok: true, wrote: path.join(dir, 'index.md'), bytes: content.length });
  } else {
    if (human) { console.log(content); return; }
    fdn.out({ bundle: dir, index: content });
  }
}

// pi-okf enrich <conceptId> --type T [--title --description --resource] — author a
// conformant concept stub into the staging bundle. The agent's authoring path.
function enrich(args, flags) {
  const id = args[0];
  if (!id || !flags.type) { console.error('usage: pi-okf enrich <conceptId> --type <Type> [--title T --description D --resource URI] [--staging PATH]'); process.exit(1); }
  const dir = path.resolve(flags.staging || flags.bundle || cwd());
  const rel = id.endsWith('.md') ? id : `${id}.md`;
  const full = path.join(dir, rel);
  if (fs.existsSync(full) && !flags.force) { console.error(`concept already exists: ${rel} (pass --force to overwrite)`); process.exit(1); }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const fmLines = ['---', `type: ${flags.type}`];
  if (flags.title) fmLines.push(`title: ${flags.title}`);
  if (flags.description) fmLines.push(`description: ${flags.description}`);
  if (flags.resource) fmLines.push(`resource: ${flags.resource}`);
  fmLines.push(`timestamp: ${new Date().toISOString()}`, '---', '');
  const body = flags.body ? `${flags.body}\n` : `<!-- author the knowledge for "${conceptIdOf(rel)}" here -->\n`;
  fs.writeFileSync(full, fmLines.join('\n') + '\n' + body);
  appendLog(dir, `enriched ${conceptIdOf(rel)} (type=${flags.type})`);
  fdn.out({ ok: true, wrote: rel, bundle: dir, conceptId: conceptIdOf(rel) });
}

function appendLog(bundleDir, message) {
  const p = path.join(bundleDir, 'log.md');
  const header = fs.existsSync(p) ? '' : '# Log\n\n';
  fs.appendFileSync(p, `${header}- ${new Date().toISOString()} — ${message}\n`);
}

// pi-okf plan [--canonical --staging] — concept-level diff + trust state.
function plan(flags, { human }) {
  const canonical = path.resolve(flags.canonical || flags.bundle || cwd());
  const staging = flags.staging ? path.resolve(flags.staging) : canonical;
  const { trusted, id, kind } = bundleTrust(canonical);
  const d = diffBundles(canonical, staging);
  const val = validateBundle(staging);
  const data = {
    canonical, staging, bundleId: id, idKind: kind, trusted,
    stagingConformant: val.conformant, stagingErrors: val.errors,
    added: d.added, modified: d.modified, removed: d.removed, unchanged: d.unchanged.length,
    note: trusted ? 'trusted source' : 'UNTRUSTED: run `pi-okf trust` after review before apply is allowed',
  };
  fdn.emit(data, { human, table: () =>
    `canonical: ${canonical} (${trusted ? 'trusted' : 'UNTRUSTED'})\nstaging:   ${staging}  conformant=${val.conformant}\n` +
    `added: ${d.added.length}  modified: ${d.modified.length}  removed: ${d.removed.length}  unchanged: ${d.unchanged.length}\n` +
    (d.added.length ? '\n+ ' + d.added.join('\n+ ') : '') +
    (d.modified.length ? '\n~ ' + d.modified.join('\n~ ') : '') +
    `\n\n${data.note}`,
  });
}

// pi-okf apply [--canonical --staging --override <reason>] — land enrichments.
// Gate: staging must be conformant AND canonical trusted, else override required.
function apply(flags) {
  const canonical = path.resolve(flags.canonical || flags.bundle || cwd());
  const staging = flags.staging ? path.resolve(flags.staging) : canonical;
  const { trusted, id } = bundleTrust(canonical);
  const val = validateBundle(staging);
  const override = typeof flags.override === 'string' && flags.override.trim();

  const blocked = (!val.conformant || !trusted) && !override;
  if (blocked) {
    fdn.out({ ok: false, blocked: true, bundleId: id, stagingConformant: val.conformant, trusted,
      hint: !val.conformant ? 'staging bundle is non-conformant; run `pi-okf validate --bundle <staging>`'
            : 'canonical bundle is untrusted; run `pi-okf trust` after review, or pass --override "<reason>"',
      errors: val.errors });
    process.exit(1);
  }
  if (staging === canonical) {
    // in-place: nothing to merge, the agent edited the canonical bundle directly.
    fdn.out({ ok: true, landed: 'in-place', bundleId: id, note: 'staging === canonical; validated only' });
    return;
  }
  const d = diffBundles(canonical, staging);
  const landed = [];
  for (const file of [...d.added, ...d.modified]) {
    const src = path.join(staging, file), dst = path.join(canonical, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    landed.push(file);
  }
  appendLog(canonical, `applied ${landed.length} concept(s) from staging${override ? ` (override: ${override})` : ''}`);
  const record = { ok: true, landed, count: landed.length, bundleId: id,
    decision: override && (!val.conformant || !trusted) ? 'override' : 'allowed', override: override || null, at: new Date().toISOString() };
  fs.appendFileSync(path.join(stateDir(id), 'apply.log'), JSON.stringify(record) + '\n');
  fdn.out(record);
}

// pi-okf trust [--bundle --label] — register a bundle as a trusted knowledge source.
function trust(flags) {
  const dir = bundleOf(flags);
  const v = validateBundle(dir);
  if (!v.conformant && !flags.force) {
    console.error(`refusing to trust a non-conformant bundle (${v.errors.length} errors); fix or pass --force`);
    process.exit(1);
  }
  const { id, entry } = trustBundle(dir, typeof flags.label === 'string' ? flags.label : undefined);
  fdn.out({ ok: true, trusted: id, ...entry, registry: REGISTRY_PATH });
}

// pi-okf bundles — list trusted bundles.
function bundles(_flags, { human }) {
  const reg = readRegistry();
  const rows = Object.entries(reg).map(([id, e]) => ({ id, label: e.label, path: e.path, trustedAt: e.trustedAt }));
  fdn.emit(human ? rows : { registry: REGISTRY_PATH, bundles: rows }, { human, table: () =>
    fdn.table(rows, [{ key: 'label', label: 'LABEL', width: 20 }, { key: 'id', label: 'ID', width: 18 }, { key: 'path', label: 'PATH' }]),
  });
}

export const commands = {
  validate(args, ctx) { return validate(fdn.parseArgs(args, ['bundle']).flags, ctx); },
  survey(args, ctx) { return survey(fdn.parseArgs(args, ['bundle']).flags, ctx); },
  read(args) { const { flags, positional } = fdn.parseArgs(args, ['bundle']); return read(positional, flags); },
  index(args, ctx) { return index(fdn.parseArgs(args, ['bundle']).flags, ctx); },
  enrich(args) { const { flags, positional } = fdn.parseArgs(args, ['type', 'title', 'description', 'resource', 'body', 'bundle', 'staging']); return enrich(positional, flags); },
  plan(args, ctx) { return plan(fdn.parseArgs(args, ['canonical', 'staging', 'bundle']).flags, ctx); },
  apply(args) { return apply(fdn.parseArgs(args, ['canonical', 'staging', 'bundle', 'override']).flags); },
  trust(args) { return trust(fdn.parseArgs(args, ['bundle', 'label']).flags); },
  bundles(args, ctx) { return bundles(fdn.parseArgs(args, []).flags, ctx); },

  help() {
    console.error(`pi-okf — harness-owned reader/author for Pi-agent OKF knowledge bundles

Usage: pi-okf <command> [--bundle PATH] [--human]

  CONSUME (always allowed):
    survey                 catalog the bundle before reading (progressive disclosure)
    read <conceptId>       fetch one concept (frontmatter + body) as JSON
    validate               OKF v0.1 conformance check (spec §9); exit 1 if non-conformant
    index [--write]        generate the progressive-disclosure index.md

  AUTHOR + LAND (trust-gated):
    enrich <id> --type T   write a conformant concept stub into --staging
    plan                   concept-level diff (staging vs canonical) + trust state
    apply [--override R]   merge staging enrichments into canonical IFF conformant + trusted
    trust [--label L]      register the canonical bundle as a trusted knowledge source
    bundles                list trusted bundles

  --bundle PATH            the bundle to act on; default: cwd
  --canonical / --staging  the trusted source vs the agent's edited copy (apply/plan)
  -H, --human              table output instead of JSON

Trust model: the trusted-bundle registry lives outside the agent's writable tree
(~/.config/pi-okf), and enrichments reach the canonical bundle only via apply on a
conformant, trusted bundle or an explicit --override "<reason>".`);
  },
};
