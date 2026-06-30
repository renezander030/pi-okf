// paths.js — harness-owned locations, deliberately OUTSIDE any agent-writable bundle.
// The trusted-bundle registry and per-bundle apply state live under the user's XDG
// dirs, never inside the bundle being read or enriched. Mirrors pi-gate's model:
// the agent can propose enrichments, but the record of what is *trusted* is ours.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const XDG_STATE = process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state');
const XDG_CONFIG = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');

const CONFIG_ROOT = path.join(XDG_CONFIG, 'pi-okf');
const STATE_ROOT = path.join(XDG_STATE, 'pi-okf');
// Registry of trusted bundles: bundleId -> { path, label, trustedAt }.
export const REGISTRY_PATH = path.join(CONFIG_ROOT, 'bundles.json');

export function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); return d; }

// Stable bundle identity = git root-commit sha when the bundle lives in a repo
// (survives renames/moves), falling back to a hash of the absolute path.
export function bundleIdentity(bundleDir) {
  try {
    const root = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'],
      { cwd: bundleDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0];
    if (root) return { id: root, kind: 'root-commit' };
  } catch { /* not a git repo — fall through */ }
  const h = crypto.createHash('sha256').update(path.resolve(bundleDir)).digest('hex').slice(0, 16);
  return { id: `path-${h}`, kind: 'path-hash' };
}

export function stateDir(bundleId) { return ensureDir(path.join(STATE_ROOT, bundleId)); }

export function readRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8')); }
  catch { return {}; }
}

export function writeRegistry(reg) {
  ensureDir(CONFIG_ROOT);
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2));
  return REGISTRY_PATH;
}

// isTrusted(bundleDir) -> { trusted, id, kind, entry|null }
export function bundleTrust(bundleDir) {
  const { id, kind } = bundleIdentity(bundleDir);
  const reg = readRegistry();
  return { trusted: !!reg[id], id, kind, entry: reg[id] || null };
}

export function trustBundle(bundleDir, label) {
  const { id, kind } = bundleIdentity(bundleDir);
  const reg = readRegistry();
  reg[id] = { path: path.resolve(bundleDir), label: label || path.basename(path.resolve(bundleDir)), kind, trustedAt: new Date().toISOString() };
  writeRegistry(reg);
  return { id, entry: reg[id] };
}
