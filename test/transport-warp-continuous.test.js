'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function readSource(sourcePath = 'SLY_Assistant.user.js') {
  return fs.readFileSync(path.join(__dirname, '..', sourcePath), 'utf8');
}

function readFunctionSource(name, sourcePath = 'SLY_Assistant.user.js') {
  const source = readSource(sourcePath);
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in ${sourcePath}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let end = bodyStart; end < source.length; end += 1) {
    if (source[end] === '{') depth += 1;
    if (source[end] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, end + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadFunctions(names) {
  const context = vm.createContext({});
  vm.runInContext(`${names.map(name => readFunctionSource(name)).join('\n')}; this.out = { ${names.join(', ')} };`, context);
  return context.out;
}

test('Warp Continuous has a new preference and retired Warp Smart defaults to standard Warp', () => {
  const { transportSubwarpPrefToMoveType, transportMoveTypeToSubwarpPref, resolveFixedTransportMoveType } = loadFunctions([
    'transportSubwarpPrefToMoveType',
    'transportMoveTypeToSubwarpPref',
    'resolveFixedTransportMoveType',
  ]);
  assert.equal(transportSubwarpPrefToMoveType(6), 'warp-continuous');
  assert.equal(transportMoveTypeToSubwarpPref('warp-continuous'), 6);
  assert.equal(resolveFixedTransportMoveType('warp-continuous'), 'warp');
  assert.equal(transportSubwarpPrefToMoveType(5), 'warp');
  assert.equal(transportMoveTypeToSubwarpPref('warp-smart'), 0);
  assert.equal(resolveFixedTransportMoveType('warp-smart'), 'warp');
});

test('both route editors offer Warp cont. and Supply Chain has one Automated control', () => {
  for (const sourcePath of ['SLY_Assistant.user.js', path.join('electron-app', 'app', 'SLY_Assistant.user.js')]) {
    const source = readSource(sourcePath);
    assert.equal(source.match(/>Warp cont\.<\/option>/g)?.length, 2);
    assert.doesNotMatch(source, />Warp Smart<\/option>/);
    assert.match(source, /transportPlusAutomatedInput\.classList\.add\('transport-plus-automated'\)/);
    assert.match(source, /routeMoveType\.hidden = transportPlusAutomatedInput\.checked/);
  }
});
