#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const core = require('../src/core.js');

const VERSION = require('../package.json').version;

// ----- tiny color helpers (no dep) -----
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const col = (c, s) => (useColor ? `\x1b[${c}m${s}\x1b[0m` : s);
const red = (s) => col('31', s), green = (s) => col('32', s), yellow = (s) => col('33', s);
const dim = (s) => col('2', s), bold = (s) => col('1', s), boldRed = (s) => col('1;31', s);

const palette = { add: green, del: red, chg: yellow, dim, bold, major: boldRed };

const HELP = `${bold('locksift')} — see which dependencies a lockfile change adds, removes, or bumps.

${bold('Usage')}
  locksift <old-lockfile> <new-lockfile>   Diff two lockfiles
  locksift <lockfile> --git [ref]          Diff working tree vs a git ref (default HEAD)

${bold('Options')}
  --json          Machine-readable output (diff + summary)
  --added-only    Print only newly added packages, one per line (supply-chain review)
  --exit-code     Exit 1 if there are any changes (for CI gates)
  -h, --help      Show this help
  -v, --version   Show version

${bold('Supports')}  package-lock.json (v1/v2/v3) · Pipfile.lock
${bold('Exit')}  0 ok · 1 changes (with --exit-code) · 2 error
`;

function fail(msg) {
  process.stderr.write(red(`locksift: ${msg}\n`));
  process.exit(2);
}

function readFile(path) {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (e) {
    fail(`cannot read ${path}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
  }
}

function gitShow(ref, path) {
  const spec = `${ref}:./${path}`;
  const res = spawnSync('git', ['show', spec], { encoding: 'utf8' });
  if (res.error) fail(`could not run git: ${res.error.message}`);
  if (res.status !== 0) fail(`git show ${spec} failed: ${(res.stderr || '').trim() || 'not found in that ref'}`);
  return res.stdout;
}

function main() {
  const argv = process.argv.slice(2);

  let gitMode = false, ref = 'HEAD', json = false, addedOnly = false, exitCode = false;
  const paths = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { process.stdout.write(HELP); process.exit(0); }
    else if (a === '-v' || a === '--version') { process.stdout.write(VERSION + '\n'); process.exit(0); }
    else if (a === '--git') {
      gitMode = true;
      const nx = argv[i + 1];
      if (nx && !nx.startsWith('-')) { ref = nx; i++; }
    } else if (a === '--json') json = true;
    else if (a === '--added-only') addedOnly = true;
    else if (a === '--exit-code') exitCode = true;
    else if (a.startsWith('-')) fail(`unknown option: ${a} (try --help)`);
    else paths.push(a);
  }

  let oldText, newText;
  if (gitMode) {
    if (paths.length !== 1) fail('--git mode takes exactly one <lockfile> path');
    if (paths[0].startsWith('/')) fail('--git needs a repo-relative path, not an absolute one');
    oldText = gitShow(ref, paths[0]);
    newText = readFile(paths[0]);
  } else {
    if (paths.length !== 2) fail('usage: locksift <old> <new>  |  locksift <lockfile> --git [ref]  (try --help)');
    oldText = readFile(paths[0]);
    newText = readFile(paths[1]);
  }

  let oldLock, newLock;
  try { oldLock = core.parseLock(oldText); } catch (e) { fail(`old lockfile: ${e.message}`); }
  try { newLock = core.parseLock(newText); } catch (e) { fail(`new lockfile: ${e.message}`); }

  const diff = core.diffLocks(oldLock.packages, newLock.packages);

  if (json) {
    const payload = addedOnly ? diff.added : { ...diff, summary: core.summarize(diff) };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    const out = core.renderReport(diff, { palette, addedOnly });
    if (out) process.stdout.write(out + '\n');
  }

  const changed = core.summarize(diff).total > 0;
  process.exit(exitCode && changed ? 1 : 0);
}

main();
