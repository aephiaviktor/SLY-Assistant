'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'SLY_Assistant.user.js'), 'utf8');

function production(name) {
  const match = source.match(new RegExp('^([ \\t]*)(?:async )?function ' + name + '\\(.*?^\\1}', 'ms'));
  assert.ok(match, name);
  return match[0];
}

function fixture(stock = 0, category = 'upgrade') {
  const names = ['Framework', 'Electronics', 'Electromagnet'];
  const now = new Date('2026-12-23T06:57:00Z');
  const rows = names.map((component, i) => ({
    component, coordinates: '1,2', craftItem: component + ' Upgrade', nextCrew: [222,1097,81][i],
    nextRuntime: 3570, nextXx59Utc: '2026-12-23T07:59:00Z'
  }));
  const cargo = [{cargoHoldTokens: names.map((mint, i) => ({mint, amount: [28840154,27374366,stock][i]}))}];
  const ctx = vm.createContext({
    Date, console, userProfileAcct: {}, globalSettings: {upgradeAutomationAggressivenessStartHour: 6},
    upgradeAutomationExecutionSummary: {
      neutralComponentPlan: names.map(name => ({name, installedToday: 0})),
      specialRiskControl: {enabled: false}, expectedTotalLpByEod: 26007470693, optimizer2Plan: {atlasPool: 2000000},
      componentPerformanceMetrics: names.map(component => ({component, priceGm: 0.003}))
    },
    upgradeRecipes: names.map((mint,i) => ({name: mint+' Upgrade', input:[{mint, amount:1}], category:i===2 ? category : 'upgrade'})),
    getStarbaseFromCoords: async () => ({publicKey: 'base', account: {upgradeFacility: 'facility'}}),
    getStarbasePlayer: async () => ({publicKey:'player'}),
    getStarbasePlayerCargoHolds: async () => cargo,
    solanaReadConnection: {getAccountInfo: async () => ({data: Buffer.alloc(122)})},
    craftingProgram: {coder:{types:{decode: () => ({id:'upgrade'})}}},
    persistUpgradeAutomationSchedulerPlan: async (_, updated) => { ctx.saved = structuredClone(updated); },
    logUpgradeAutomationSchedulerEvent: async () => {},
    parseIntDefault: (x,d) => x ?? d,
    UPGRADE_AUTOMATION_MIN_JOB_CREW: 10, UPGRADE_AUTOMATION_LANDING_BUFFER_SECONDS: 30,
    UPGRADE_AUTOMATION_OPTIMIZER2_TARGET_REENTRY_MAX_CREW_RATIO: 0.15,
    UPGRADE_AUTOMATION_OPTIMIZER2_TARGET_REENTRY_MIN_PROFIT_GAIN_RATIO: 0.1,
    UPGRADE_AUTOMATION_NEUTRAL_COMPONENT_ORDER: names,
    UPGRADE_AUTOMATION_NEUTRAL_COMPONENT_SECONDS: {Framework:12, Electronics:14, Electromagnet:16},
    UPGRADE_AUTOMATION_COMPONENT_LP: {Framework:70, Electronics:90, Electromagnet:200},
    UPGRADE_AUTOMATION_NEUTRAL_SPECIAL_BLOCKED_COMPONENTS: new Set(),
    upgradeAutomationInfluxInventory: {Electromagnet: 508926},
    upgradeAutomationInfluxInventoryGlobal: {Framework:35816505, Electronics:28474368, Electromagnet:508926},
    upgradeAutomationInfluxCraft24h:{Electronics:4866667}, upgradeAutomationInfluxUpgrade24h:{},
    upgradeAutomationInfluxInventoryGlobalWeightedDrain:{}
  });
  vm.runInContext([
    'getStarbasePlayerCargoMaxItem','getPhantomUpgradeCapacity','readPhantomUpgradeLimits','rebalancePhantomUpgrades',
    'validatePhantomUpgradePlan','computeUpgradeAutomationNeutralPlan','computeUpgradeAutomationNetAtlasPlan',
    'getUpgradeAutomationPlanningHorizon','getUpgradeAutomationComponentValue','getUpgradeAutomationEffectiveDrain',
    'isUpgradeAutomationNeutralSpecialBlockedComponent','isUpgradeAutomationNextCycleTarget','computeUpgradeAutomationTargetRamp',
    'getUpgradeAutomationPerformanceComponentName','projectUpgradeAutomationFinalRow','getUpgradeAutomationBufferTier',
    'getUpgradeAutomationBufferTierFloor','applyUpgradeAutomationOptimizer2TargetReentry','getTargetRecipe',
    'prepareUpgradeAutomationAmountForStart'
  ].map(production).join('\n'), ctx);
  return {ctx, rows, cargo, run: (start=6) => ctx.validatePhantomUpgradePlan(rows, {}, {upgradeAutomationAggressivenessStartHour:start}, now)};
}

for (const start of [6,12]) {
  test('ONI redistributes all 81 crew and saves the revised plan, phase start ' + start, async () => {
    const {ctx,rows,run} = fixture();
    await run(start);
    assert.equal(rows[2].nextCrew, 0);
    assert.equal(rows[0].nextCrew + rows[1].nextCrew, 1400);
    assert.deepEqual(ctx.saved, rows);
  });
}

test('missing facility category blocks stocked upgrades', async () => {
  const {rows,run} = fixture(500000,'missing');
  await run();
  assert.equal(rows[2].nextCrew, 0);
});

test('one pod must cover the entire runtime and jobs below 10 crew stay off', async () => {
  const {ctx,rows,cargo,run} = fixture(4612);
  cargo.push({cargoHoldTokens:[{mint:'Electromagnet',amount:4000}]});
  const limits = await ctx.readPhantomUpgradeLimits(rows,new Date('2026-12-23T06:57:00Z'));
  assert.equal(limits.Electromagnet.maxCrew, 20);
  cargo[0].cargoHoldTokens[2].amount = 1;
  cargo.pop();
  await run();
  assert.equal(rows[2].nextCrew, 0);
  assert.equal(rows[0].nextCrew + rows[1].nextCrew, 1400);
});

test('a failed read leaves the pending plan intact for retry', async () => {
  const {ctx,rows,run} = fixture();
  ctx.getStarbasePlayerCargoHolds = async () => { throw Error('RPC failed'); };
  await assert.rejects(run(), /RPC failed/);
  assert.equal(ctx.saved, undefined);
  assert.equal(rows[2].nextCrew, 81);
});

test('late withdrawal suppresses stale amounts and ingredient crafting', async () => {
  const {ctx,cargo} = fixture();
  const slot = {label:'craft18',state:'Idle',crew:81,item:'Electromagnet Upgrade',lpAutomationManaged:true,
    amount:123,coordinates:'1,2',lpAutomationSecondsPerUnit:16,lpAutomationTargetFinishAtUtc:'2026-12-23T07:59:00Z'};
  ctx.getUpgradeAutomationCraftSlotState = async () => slot;
  ctx.getUpgradeAutomationFreshInventoryForStart = async () => 1;
  ctx.craftRecipes = [];
  assert.equal((await ctx.prepareUpgradeAutomationAmountForStart(slot,new Date('2026-12-23T06:59:00Z'))).amount,0);
  assert.equal(ctx.getTargetRecipe(cargo,slot,123,''),null);
});
