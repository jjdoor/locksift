'use strict';

/**
 * locksift core — pure lockfile diffing. No fs, no clock, no network, no color.
 *
 * The model: a lockfile pins every installed package to an exact version.
 * `locksift` parses two lockfiles into flat { name: version } maps and reports
 * what changed between them — which packages were ADDED (the supply-chain
 * surface a reviewer actually needs to look at), REMOVED, or version-CHANGED
 * (flagging major bumps and downgrades).
 *
 * Supported formats, all pure JSON so both the Node and Python builds parse
 * them identically: npm `package-lock.json` (lockfileVersion 1, 2 and 3) and
 * pipenv `Pipfile.lock`.
 */

/**
 * Parse a `version`-ish string into a numeric [major, minor, patch] triple,
 * tolerating leading range operators (`^`, `~`, `=`, `v`). Returns null if the
 * core release numbers can't be found.
 *
 * @param {string} v
 * @returns {number[]|null}
 */
function parseSemver(v) {
  const s = String(v).trim().replace(/^[\^~=v\s]+/, '');
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Classify a version change as 'major' | 'minor' | 'patch' | 'downgrade' |
 * 'other' | 'none'. Prerelease/build suffixes are ignored for the numeric
 * comparison; if the cores are equal but the strings differ it's 'other'.
 *
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function classifyBump(from, to) {
  if (from === to) return 'none';
  const a = parseSemver(from), b = parseSemver(to);
  if (!a || !b) return 'other';
  for (let i = 0; i < 3; i++) {
    if (b[i] > a[i]) return ['major', 'minor', 'patch'][i];
    if (b[i] < a[i]) return 'downgrade';
  }
  return 'other';
}

/**
 * Parse lockfile text into a flat { name: version } map.
 *
 * @param {string} text  raw lockfile contents
 * @returns {{ packages: Object<string,string>, format: string, lockfileVersion: number|null }}
 */
function parseLock(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`not valid JSON: ${e.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('unrecognized lockfile (not a JSON object)');

  // npm lockfile v2/v3: the authoritative `packages` map, keyed by install path.
  if (data.packages && typeof data.packages === 'object') {
    const out = {};
    const MARK = 'node_modules/';
    for (const [key, info] of Object.entries(data.packages)) {
      if (!key) continue; // "" is the project root
      const idx = key.lastIndexOf(MARK); // nested deps: take the last segment
      if (idx === -1) continue; // a workspace/local package dir, not a dependency
      const name = key.slice(idx + MARK.length);
      if (name && info && info.version) out[name] = info.version;
    }
    return { packages: out, format: 'npm', lockfileVersion: data.lockfileVersion ?? null };
  }

  // npm lockfile v1: a nested `dependencies` tree.
  if (data.dependencies && typeof data.dependencies === 'object' && data.lockfileVersion != null) {
    const out = {};
    const walk = (deps) => {
      for (const [name, info] of Object.entries(deps)) {
        if (info && info.version) out[name] = info.version;
        if (info && info.dependencies) walk(info.dependencies);
      }
    };
    walk(data.dependencies);
    return { packages: out, format: 'npm', lockfileVersion: data.lockfileVersion };
  }

  // pipenv Pipfile.lock: `default` + `develop` sections of { name: { version } }.
  if (data._meta || data.default || data.develop) {
    const out = {};
    for (const section of ['default', 'develop']) {
      const deps = data[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, info] of Object.entries(deps)) {
        let ver = info && info.version;
        if (typeof ver === 'string') ver = ver.replace(/^==/, '');
        if (ver) out[name] = ver;
      }
    }
    return { packages: out, format: 'pipfile', lockfileVersion: null };
  }

  throw new Error('unrecognized lockfile format (supported: package-lock.json, Pipfile.lock)');
}

/**
 * Diff two { name: version } maps.
 *
 * @param {Object<string,string>} oldMap
 * @param {Object<string,string>} newMap
 * @returns {{ added: Array, removed: Array, changed: Array }} each sorted by name
 */
function diffLocks(oldMap, newMap) {
  const added = [], removed = [], changed = [];
  for (const name of Object.keys(newMap).sort()) {
    if (!(name in oldMap)) {
      added.push({ name, version: newMap[name] });
    } else if (oldMap[name] !== newMap[name]) {
      changed.push({ name, from: oldMap[name], to: newMap[name], bump: classifyBump(oldMap[name], newMap[name]) });
    }
  }
  for (const name of Object.keys(oldMap).sort()) {
    if (!(name in newMap)) removed.push({ name, version: oldMap[name] });
  }
  return { added, removed, changed };
}

/**
 * Roll a diff up into headline counts.
 *
 * @param {object} diff  output of diffLocks
 * @returns {{added:number,removed:number,changed:number,majors:number,downgrades:number,total:number}}
 */
function summarize(diff) {
  const majors = diff.changed.filter((c) => c.bump === 'major').length;
  const downgrades = diff.changed.filter((c) => c.bump === 'downgrade').length;
  return {
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    majors,
    downgrades,
    total: diff.added.length + diff.removed.length + diff.changed.length,
  };
}

const _id = (s) => s;
const NO_PALETTE = { add: _id, del: _id, chg: _id, dim: _id, bold: _id, major: _id };

/**
 * Render a diff to a plain string. Color is injected via `opts.palette` so the
 * core stays pure and testable (default palette is identity = no ANSI).
 *
 * @param {object} diff
 * @param {{palette?:object, addedOnly?:boolean}} [opts]
 * @returns {string}
 */
function renderReport(diff, opts = {}) {
  const p = { ...NO_PALETTE, ...(opts.palette || {}) };

  if (opts.addedOnly) {
    return diff.added.map((a) => `${a.name}@${a.version}`).join('\n');
  }

  const s = summarize(diff);
  if (s.total === 0) return p.dim('no dependency changes');

  const lines = [];
  if (diff.added.length) {
    lines.push(p.bold(`Added (${diff.added.length})`) + p.dim('  — new in tree, review these'));
    for (const a of diff.added) lines.push('  ' + p.add(`+ ${a.name}@${a.version}`));
  }
  if (diff.removed.length) {
    if (lines.length) lines.push('');
    lines.push(p.bold(`Removed (${diff.removed.length})`));
    for (const r of diff.removed) lines.push('  ' + p.del(`- ${r.name}@${r.version}`));
  }
  if (diff.changed.length) {
    if (lines.length) lines.push('');
    lines.push(p.bold(`Changed (${diff.changed.length})`));
    for (const c of diff.changed) {
      const arrow = c.bump === 'downgrade' ? '↓' : '↑';
      const tag = (c.bump === 'major' || c.bump === 'downgrade')
        ? p.major(` [${c.bump}]`)
        : p.dim(` [${c.bump}]`);
      lines.push('  ' + p.chg(`${arrow} ${c.name}  ${c.from} → ${c.to}`) + tag);
    }
  }

  lines.push('');
  let summary = [p.add(`+${s.added}`), p.del(`-${s.removed}`), p.chg(`~${s.changed}`)].join('  ');
  const flags = [];
  if (s.majors) flags.push(p.major(`${s.majors} major`));
  if (s.downgrades) flags.push(p.major(`${s.downgrades} downgrade${s.downgrades > 1 ? 's' : ''}`));
  if (flags.length) summary += p.dim('   (') + flags.join(p.dim(', ')) + p.dim(')');
  lines.push(summary);

  return lines.join('\n');
}

module.exports = { parseSemver, classifyBump, parseLock, diffLocks, summarize, renderReport };
