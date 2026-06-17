'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSemver, classifyBump, parseLock, diffLocks, summarize, renderReport } = require('../src/core.js');

test('parseSemver tolerates range prefixes', () => {
  assert.deepEqual(parseSemver('1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseSemver('^2.0.1'), [2, 0, 1]);
  assert.deepEqual(parseSemver('~0.10.4'), [0, 10, 4]);
  assert.deepEqual(parseSemver('v3.4.5'), [3, 4, 5]);
  assert.deepEqual(parseSemver('1.2.3-beta.1'), [1, 2, 3]);
  assert.equal(parseSemver('not-a-version'), null);
});

test('classifyBump distinguishes major/minor/patch/downgrade', () => {
  assert.equal(classifyBump('1.0.0', '2.0.0'), 'major');
  assert.equal(classifyBump('1.2.0', '1.3.0'), 'minor');
  assert.equal(classifyBump('1.2.3', '1.2.4'), 'patch');
  assert.equal(classifyBump('2.0.0', '1.9.9'), 'downgrade');
  assert.equal(classifyBump('1.0.0', '1.0.0'), 'none');
  assert.equal(classifyBump('1.0.0-a', '1.0.0-b'), 'other');
  assert.equal(classifyBump('weird', '1.0.0'), 'other');
});

test('parseLock reads npm lockfile v3 (packages map)', () => {
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'app', version: '1.0.0' },
      'node_modules/left-pad': { version: '1.3.0' },
      'node_modules/chalk': { version: '5.3.0' },
      'node_modules/chalk/node_modules/ansi-styles': { version: '6.2.1' },
      'packages/my-workspace': { version: '0.0.0' }, // local workspace, ignored
    },
  });
  const { packages, format } = parseLock(lock);
  assert.equal(format, 'npm');
  assert.deepEqual(packages, { 'left-pad': '1.3.0', chalk: '5.3.0', 'ansi-styles': '6.2.1' });
});

test('parseLock reads npm lockfile v1 (nested dependencies)', () => {
  const lock = JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      express: { version: '4.18.2', dependencies: { 'body-parser': { version: '1.20.1' } } },
      lodash: { version: '4.17.21' },
    },
  });
  const { packages } = parseLock(lock);
  assert.deepEqual(packages, { express: '4.18.2', 'body-parser': '1.20.1', lodash: '4.17.21' });
});

test('parseLock reads Pipfile.lock (default + develop)', () => {
  const lock = JSON.stringify({
    _meta: { hash: { sha256: 'x' } },
    default: { requests: { version: '==2.31.0' }, urllib3: { version: '==2.0.7' } },
    develop: { pytest: { version: '==7.4.3' } },
  });
  const { packages, format } = parseLock(lock);
  assert.equal(format, 'pipfile');
  assert.deepEqual(packages, { requests: '2.31.0', urllib3: '2.0.7', pytest: '7.4.3' });
});

test('parseLock rejects junk', () => {
  assert.throws(() => parseLock('{not json'));
  assert.throws(() => parseLock('{"hello":"world"}'));
  // a JSON array is "not a JSON object" — same message as the Python build
  assert.throws(() => parseLock('[1,2,3]'), /not a JSON object/);
});

test('diffLocks splits added / removed / changed', () => {
  const oldMap = { a: '1.0.0', b: '2.0.0', c: '3.0.0' };
  const newMap = { a: '1.0.0', b: '2.1.0', d: '0.1.0' };
  const diff = diffLocks(oldMap, newMap);
  assert.deepEqual(diff.added, [{ name: 'd', version: '0.1.0' }]);
  assert.deepEqual(diff.removed, [{ name: 'c', version: '3.0.0' }]);
  assert.deepEqual(diff.changed, [{ name: 'b', from: '2.0.0', to: '2.1.0', bump: 'minor' }]);
});

test('diffLocks output is sorted by name', () => {
  const diff = diffLocks({}, { zebra: '1.0.0', apple: '1.0.0', mango: '1.0.0' });
  assert.deepEqual(diff.added.map((a) => a.name), ['apple', 'mango', 'zebra']);
});

test('summarize counts majors and downgrades', () => {
  const diff = diffLocks(
    { a: '1.0.0', b: '2.0.0', c: '5.0.0' },
    { a: '2.0.0', b: '1.0.0', c: '5.0.1', d: '0.1.0' }
  );
  const s = summarize(diff);
  assert.equal(s.added, 1);
  assert.equal(s.removed, 0);
  assert.equal(s.changed, 3);
  assert.equal(s.majors, 1);      // a 1->2
  assert.equal(s.downgrades, 1);  // b 2->1
  assert.equal(s.total, 4);
});

test('renderReport: no changes', () => {
  assert.equal(renderReport(diffLocks({ a: '1.0.0' }, { a: '1.0.0' })), 'no dependency changes');
});

test('renderReport: addedOnly prints bare name@version', () => {
  const diff = diffLocks({ a: '1.0.0' }, { a: '1.0.0', b: '2.0.0', c: '3.0.0' });
  assert.equal(renderReport(diff, { addedOnly: true }), 'b@2.0.0\nc@3.0.0');
});

test('renderReport: plain text contains sections and summary', () => {
  const diff = diffLocks({ old: '1.0.0', up: '1.0.0' }, { up: '2.0.0', fresh: '0.1.0' });
  const out = renderReport(diff);
  assert.match(out, /Added \(1\)/);
  assert.match(out, /\+ fresh@0\.1\.0/);
  assert.match(out, /Removed \(1\)/);
  assert.match(out, /- old@1\.0\.0/);
  assert.match(out, /Changed \(1\)/);
  assert.match(out, /up {2}1\.0\.0 → 2\.0\.0 \[major\]/);
  assert.match(out, /\+1 {2}-1 {2}~1/);
});
