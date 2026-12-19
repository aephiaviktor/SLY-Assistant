const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'SLY_Assistant.user.js'), 'utf8');

function loadAdvice(store = new Map()) {
  const jobs = [
    { item: 'Electronics', crew: 1200, state: 'Hydrocarbon (Electronics)' },
    { item: 'Fuel', crew: 80 }, { item: 'Ammunition', crew: 100 }, { item: 'Food', crew: 40 },
    { item: 'Framework Upgrade', crew: 600 }, { item: 'Framework', crew: 800, coordinates: '0,-24' },
    { item: 'Electronics', crew: 1000, amount: 0 }
  ];
  jobs.forEach((job, i) => store.set('craft' + (i + 1), JSON.stringify({ amount: 1, coordinates: '2,-23', ...job })));
  const context = vm.createContext({
    GM: {
      getValue: async key => store.get(key),
      setValue: async (key, value) => store.set(key, value)
    },
    globalSettings: { craftingJobs: jobs.length },
    UPGRADE_AUTOMATION_STATE_PREFIX: 'upgradeAutomationState:',
    UPGRADE_AUTOMATION_NEUTRAL_COMPONENT_ORDER: ['Framework', 'Electronics'],
    UPGRADE_AUTOMATION_FACTION_CONFIG: { MUD: { phantomCrewCoords: '0,-24' }, ONI: { phantomCrewCoords: '-28,21' } },
    scheduleSlyaStateBackup() {},
    renderAssistStats() {},
    phantomCrewRefreshPending: false,
    phantomCrewRecommendation: null
  });
  for (const name of ['getParsedGmValue', 'getTransportCoordKey', 'getUpgradeAutomationPerformanceComponentName',
    'readAutomatedCraftConfigs', 'phantomCrewAdjustment', 'nextPhantomCrewRecommendation', 'phantomCrewStateKey',
    'refreshPhantomCrewRecommendation', 'formatPhantomCrewRecommendation']) {
    const start = source.search(new RegExp('\\n\\t(?:async )?function ' + name + '\\('));
    assert.ok(start >= 0, name);
    vm.runInContext(source.slice(start, source.indexOf('\n\t}', start) + 3), context);
  }
  return context;
}

function sample(time, crewTotal, days = 31.19) {
  return {
    crewSampleUtc: time + ':00.000Z', crewProfile: 'profile', lpInstanceKey: 'MUD',
    crewTotal, effectiveCrewTotal: 1600, crewInventoryReady: true,
    optimizer2Plan: { rows: [
      { name: 'Framework', neutralBufferDays: days, optimizer2BufferDays: 2 },
      { name: 'Electronics', neutralBufferDays: days + 0.02, bufferDaysGlobal: 2 }
    ] }
  };
}

test('both Neutral buffers must cross strict thresholds and moves are rounded and available', () => {
  const { phantomCrewAdjustment: adjust } = loadAdvice();
  for (const [a, b, expected] of [
    [31.19, 31.21, 300], [26, 25, 100], [21, 29, 100], [20, 26, 0],
    [26, 3, 0], [10, 4, 0], [5, 4, -100], [4, 9, -100], [4, 4, -300]
  ]) {
    assert.equal(adjust(a, b, 1600, 1200), expected);
    assert.equal(adjust(b, a, 1600, 1200), expected);
  }
  assert.equal(adjust(31, 32, 1600, 120), 100);
  assert.equal(adjust(31, 32, 1600, 0), 0);
  assert.equal(adjust(1, 2, 100, 2400), -100);
});

test('MUD persists the daily target, checks actual crew hourly and waits seven UTC days', async () => {
  const store = new Map();
  let api = loadAdvice(store);
  async function refresh(summary) {
    await api.refreshPhantomCrewRecommendation(summary);
    return api.phantomCrewRecommendation.state;
  }
  const first = await refresh(sample('2026-12-19T07:26', 1600));
  assert.equal(first.target, 1900);
  const label = api.formatPhantomCrewRecommendation(first, { upgradeAutomationMaxPhantomCrew: 1600 }, first.day);
  assert.match(label, /Move 300 crew to Phantom/);
  assert.match(label, /Raise Phantom Max to 1900/);
  api = loadAdvice(store);
  assert.equal((await refresh(sample('2026-12-19T07:55', 1900))).remaining, 300);
  assert.equal((await refresh(sample('2026-12-19T08:03', 1700, 1))).remaining, 200);
  assert.equal((await refresh(sample('2026-12-20T00:02', 1700))).target, 1900);
  const moved = await refresh(sample('2026-12-20T01:03', 1900));
  assert.equal(moved.movedOn, '2026-12-20');
  assert.match(api.formatPhantomCrewRecommendation(moved, {}, moved.movedOn), /Next check on 26-12-27/);
  api = loadAdvice(store);
  assert.equal((await refresh(sample('2026-12-26T23:59', 1900, 2))).nextCheck, '2026-12-27');
  const back = await refresh(sample('2026-12-27T00:01', 1900, 2));
  assert.equal(back.delta, -300);
  assert.equal((await refresh(sample('2026-12-27T01:01', 1600))).nextCheck, '2027-01-03');
  const other = sample('2026-12-27T01:05', 1600, 12);
  assert.equal((await refresh({ ...other, lpInstanceKey: 'ONI' })).delta, 0);
  assert.equal((await refresh({ ...other, crewProfile: 'second' })).delta, 0);
  assert.equal((await refresh(other)).nextCheck, '2027-01-03');
});

test('missing inputs leave the daily evaluation open for a later successful refresh', async () => {
  const { nextPhantomCrewRecommendation: next } = loadAdvice();
  const summary = sample('2026-12-19T00:01', 1600);
  assert.equal(await next(null, { ...summary, crewInventoryReady: false }), null);
  assert.equal(await next(null, { ...summary, crewTotal: null }), null);
  assert.equal(await next(null, { ...summary, optimizer2Plan: { rows: [] } }), null);
  const hold = await next(null, sample('2026-12-19T00:04', 1600, 12));
  assert.equal(hold.delta, 0);
  assert.equal(await next(hold, sample('2026-12-19T22:04', 1600)), hold);
  assert.equal((await next(hold, sample('2026-12-20T00:02', 1600))).delta, 300);
});
