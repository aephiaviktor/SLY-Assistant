const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'SLY_Assistant.user.js'), 'utf8');

function extractFunction(name) {
	const start = source.indexOf(`function ${name}(`);
	assert.notEqual(start, -1, `${name} must exist`);
	const bodyStart = source.indexOf('{', start);
	let depth = 0;
	for (let index = bodyStart; index < source.length; index++) {
		if (source[index] === '{') depth += 1;
		if (source[index] === '}') depth -= 1;
		if (depth === 0) return source.slice(start, index + 1);
	}
	throw new Error(`Could not extract ${name}`);
}

test('Optimizer 2 ranks pools by net ATLAS profit per second internally', () => {
	assert.match(source, /function computeUpgradeAutomationNetAtlasPlan\(/);
	assert.match(source, /\(\(lpPerUnit \* lpValue\) - gmPrice\) \/ secondsPerUnit/);
	assert.match(source, /economicMassOf/);
	assert.match(source, /Math\.abs\(sourceMass - destMass\)/);
	assert.match(source, /sourceReferenceNetAtlas/);
	assert.match(source, /optimizer2NetAtlasPerSecond/);
	assert.match(source, /pricingATL\.priceATL/);
	assert.match(source, /lp-auto-optimizer-2/);
	assert.match(source, /rgba\(255,180,80,0\.16\)/);
	assert.match(source, /rgba\(80,170,255,0\.16\)/);
});

test('atomic optimizer selector always selects O2 with no O1 fallback', () => {
	assert.match(source, /function normalizeUpgradeAutomationOptimizerVersion\(/);
	assert.match(source, /const selectedOptimizerPlan = selectUpgradeAutomationOptimizerPlan\(/);
	assert.match(source, /getUpgradeAutomationScheduleState\(\{ neutralComponentPlan: selectedOptimizerPlan\.rows/);
	assert.match(source, /optimizerVersion: selectedOptimizerPlan\.version/);
	assert.match(source, /function selectUpgradeAutomationOptimizerPlan\(/);
	assert.match(source, /version: 'O2'/);
	assert.match(source, /fallbackReason: 'optimizer_2_inputs_unavailable'/);
	assert.doesNotMatch(source, /version: 'O1'/);
	assert.doesNotMatch(source, /requested !== 'O2'/);
});

test('selected O2 rows become the complete execution contract', () => {
	assert.match(source, /function selectUpgradeAutomationOptimizerPlan\(/);
	assert.match(source, /finalCrew: Math\.max\(0, Math\.floor\(Number\(row\.optimizer2Crew/);
	assert.match(source, /finalUpgradingHour: Math\.max\(0, Math\.floor\(Number\(row\.optimizer2UpgradingHour/);
	assert.match(source, /neutralComponentPlan: selectedOptimizerPlan\.rows/);
});

test('Influx snapshots identify and serialize the selected optimizer plan', () => {
	assert.match(source, /optimizer_version=\$\{influxFieldString\(executionSummary\.optimizerVersion/);
	assert.match(source, /const componentPlanRows = executionSummary\.neutralComponentPlan \|\| \[\]/);
	assert.match(source, /for \(const row of componentPlanRows\)/);
});

test('execution summary feeds Optimizer 2 from the current faction epoch ATLAS pool', () => {
	assert.match(source, /computeUpgradeAutomationNetAtlasPlan\(neutralComponentPlan, componentPerformanceMetrics\.rows, expectedTotalLpByEod, optimizer2AtlasPool, now\)/);
	assert.doesNotMatch(source, /computeUpgradeAutomationNetAtlasPlan\(neutralComponentPlan, componentPerformanceMetrics\.rows, expectedTotalLpByEod, profitStats\.atlasPool, now\)/);
	assert.match(source, /optimizer2\.lpValue === null/);
});

test('all factions retain their configured Optimizer 2 pool when pricing history is unavailable', () => {
	const context = {};
	vm.createContext(context);
	const pools = source.match(/const UPGRADE_AUTOMATION_ATLAS_POOL_OVERRIDES = [^\n]+;/)?.[0];
	assert.ok(pools);
	vm.runInContext(`${pools}\n${extractFunction('normalizeUpgradeAutomationLpInstance')}\n${extractFunction('resolveUpgradeAutomationOptimizer2AtlasPool')}; this.resolvePool = resolveUpgradeAutomationOptimizer2AtlasPool;`, context);
	for (const [faction, expected] of [['MUD', 2_000_000], ['ONI', 2_000_000], ['UST', 2_000_000], ['USTUR', 2_000_000]]) {
		assert.equal(context.resolvePool(faction, null), expected);
		assert.equal(context.resolvePool(faction, { atlasPool: 123 }), expected);
	}
});

test('current ONI epoch inputs create colored pools and reallocate target crew', () => {
	const context = {
		UPGRADE_AUTOMATION_MIN_JOB_CREW: 10,
		UPGRADE_AUTOMATION_OPTIMIZER2_TARGET_REENTRY_MAX_CREW_RATIO: 0.15,
		UPGRADE_AUTOMATION_OPTIMIZER2_TARGET_REENTRY_MIN_PROFIT_GAIN_RATIO: 0.10,
		globalSettings: { upgradeAutomationAggressivenessStartHour: 6 },
		getUpgradeAutomationPlanningHorizon: () => ({ planningHours: 6 }),
		getUpgradeAutomationPerformanceComponentName: component => component === 'SDU' ? 'Survey Data Unit' : component,
		projectUpgradeAutomationFinalRow: (row, crew) => ({
			finalUpgradingHour: Math.floor(crew * 3600 / row.secondsPerUnit),
			finalUpgradingDay: Math.floor(crew * 21600 / row.secondsPerUnit),
			finalBufferDays: crew > 0 ? row.inventoryGlobal / Math.max(1, crew) : Infinity
		})
	};
	vm.createContext(context);
	vm.runInContext(`${extractFunction('computeUpgradeAutomationTargetRamp')}; ${extractFunction('applyUpgradeAutomationOptimizer2TargetReentry')}; ${extractFunction('computeUpgradeAutomationNetAtlasPlan')}; this.computePlan = computeUpgradeAutomationNetAtlasPlan;`, context);
	const rows = [
		{ name: 'Framework', displayName: 'Framework', crew: 101, secondsPerUnit: 12, lpPerUnit: 68, inventoryPhantom: 8_791_663, inventoryGlobal: 100000, phantomUpgradeEligible: true },
		{ name: 'Electronics', displayName: 'Electronics', crew: 20, secondsPerUnit: 14, lpPerUnit: 92, inventoryPhantom: 4_797_958, inventoryGlobal: 100000, phantomUpgradeEligible: true },
		{ name: 'Electromagnet', displayName: 'Electromagnet', crew: 20, secondsPerUnit: 16, lpPerUnit: 133, inventoryPhantom: 3_163_704, inventoryGlobal: 100000, phantomUpgradeEligible: true }
	];
	const metrics = [
		{ component: 'Framework', priceGm: 0.00409616 },
		{ component: 'Electronics', priceGm: 0.00565940 },
		{ component: 'Electromagnet', priceGm: 0.00925088 }
	];
	const neutralResult = context.computePlan(rows, metrics, 20_000_000_000, 2_000_000, new Date('2026-08-08T06:00:00Z'));
	assert.equal(neutralResult.targetMultiplier, 0);
	assert.equal(neutralResult.neutralMultiplier, 1);
	assert.equal(neutralResult.transfers, 0);
	assert.equal(neutralResult.rows.find(row => row.name === 'Framework').optimizer2Crew, 101);

	const midpointResult = context.computePlan(rows, metrics, 20_000_000_000, 2_000_000, new Date('2026-08-08T14:30:00Z'));
	assert.ok(Math.abs(midpointResult.targetMultiplier - 0.84375) < 1e-12);
	assert.ok(Math.abs(midpointResult.neutralMultiplier - 0.15625) < 1e-12);
	assert.equal(midpointResult.transfers, 85);
	assert.equal(midpointResult.rows.find(row => row.name === 'Framework').optimizer2Crew, 16);

	const result = context.computePlan(rows, metrics, 20_000_000_000, 2_000_000, new Date('2026-08-08T23:00:00Z'));
	assert.equal(result.targetMultiplier, 1);
	assert.equal(result.neutralMultiplier, 0);
	assert.ok(result.sourcePoolCount > 0);
	assert.ok(result.destPoolCount > 0);
	assert.ok(result.transfers > 0);
	const framework = result.rows.find(row => row.name === 'Framework');
	const electronics = result.rows.find(row => row.name === 'Electronics');
	const electromagnet = result.rows.find(row => row.name === 'Electromagnet');
	assert.equal(framework.optimizer2Source, true);
	assert.equal(result.sourcePoolMass, Math.sqrt(framework.inventoryPhantom) * framework.optimizer2NetAtlasPerSecond);
	assert.equal(electronics.optimizer2Destination, true);
	assert.equal(electromagnet.optimizer2Destination, true);
	assert.equal(framework.optimizer2Crew, 0);
	assert.equal(electronics.optimizer2Crew + electromagnet.optimizer2Crew, 141);
	assert.ok(electromagnet.optimizer2Crew > electronics.optimizer2Crew);
	assert.ok(Math.abs((electromagnet.optimizer2Crew - 20) - (electronics.optimizer2Crew - 20)) <= 1);
});

test('LP Control omits O1-era summaries and selector', () => {
	const sectionStart = source.indexOf("openSection('lp-auto-control')");
	const sectionEnd = source.indexOf("content += closeSection;", sectionStart);
	const section = source.slice(sectionStart, sectionEnd);
	assert.doesNotMatch(section, /LP Target Now Hourly/);
	assert.doesNotMatch(section, /Aggr\. \(rel\.\)/);
	assert.doesNotMatch(section, /Aggr\. \(abs\.\)/);
	assert.doesNotMatch(section, />Aggr\.</);
	assert.doesNotMatch(section, /Optimizer Selector/);
	assert.doesNotMatch(section, /Optimizer 1 \(fallback\)/);
	assert.doesNotMatch(section, />Neutral LP Target</);
	assert.doesNotMatch(section, />Requested LP Target</);
	assert.doesNotMatch(section, />Optimizer LP Target</);
});

test('Optimizer 2 is immediately after LP Control and Optimizer 1 section is gone', () => {
	const control = source.indexOf("openSection('lp-auto-control')");
	const optimizer2 = source.indexOf("openSection('lp-auto-optimizer-2')");
	assert.ok(control < optimizer2);
	assert.equal(source.indexOf("openSection('lp-auto-components')"), -1);
	assert.doesNotMatch(source, /<b>Optimizer 1<br>Component<\/b>/);
});

test('Performance Metrics orders value periods and derives daily per-crew profit', () => {
	const sectionStart = source.indexOf("openSection('lp-auto-performance-metrics')");
	const sectionEnd = source.indexOf("content += closeSection;", sectionStart);
	const section = source.slice(sectionStart, sectionEnd);
	const headers = [
		'<b>Performance Metrics<br>Component</b>',
		'<b>Installed 14d</b>',
		'<b>ATLAS Value 14d</b>',
		'<b>Installed yday</b>',
		'<b>ATLAS Value yday</b>',
		'<b>GM Price</b>',
		'<b>Net Profit / Crew / Day<br>(14d)</b>',
		'<b>Net Profit / Crew / Day<br>(yday)</b>'
	];
	let previous = -1;
	for (const header of headers) {
		const position = section.indexOf(header);
		assert.ok(position > previous, `missing or misordered header: ${header}`);
		previous = position;
	}
	assert.match(section, /\(Number\(metric\.averageValue\) - Number\(metric\.priceGm\)\) \* 86400 \/ secondsPerUnit/);
	assert.match(section, /\(Number\(metric\.averageValueYday\) - Number\(metric\.priceGm\)\) \* 86400 \/ secondsPerUnit/);
	assert.match(section, /minimumFractionDigits: 1, maximumFractionDigits: 1/);
	assert.match(section, /color:#80ff80/);
	assert.match(section, /color:#ff8080/);
	assert.match(section, /colspan="8"/);
	assert.doesNotMatch(section, /min-width:/);
	assert.match(source, /\.lp-auto-performance-metrics \.lp-auto-summary-table \{ width: 100%; table-layout: fixed; \}/);
	assert.match(source, /\.lp-auto-performance-metrics \.lp-auto-summary-table td \{ min-width: 0 !important;/);
	assert.match(source, /\.lp-auto-performance-metrics \.lp-auto-summary-table td:nth-child\(3\).*width: 11% !important/);
	assert.match(source, /\.lp-auto-performance-metrics \.lp-auto-summary-table td:nth-child\(5\).*width: 11% !important/);
});

test('Optimizer 2 panel displays daily net profit with O1-style active and warning colors', () => {
	const sectionStart = source.indexOf("openSection('lp-auto-optimizer-2')");
	const sectionEnd = source.indexOf("content += closeSection;", sectionStart);
	const section = source.slice(sectionStart, sectionEnd);
	assert.match(section, /<b>GM Price<\/b>/);
	assert.match(section, /Net Profit \(ATLAS\)<br>\/ Crew \/ Day/);
	assert.match(section, /Number\(row\.optimizer2NetAtlasPerSecond\) \* 86400/);
	assert.match(section, /minimumFractionDigits: 1, maximumFractionDigits: 1/);
	assert.match(section, /const highlightNeutral = !nextCycleTarget/);
	assert.match(section, /background:rgba\(80,200,120,0\.16\)/);
	assert.match(section, /color:#ffb366/);
	assert.match(section, /color:#ff8080/);
	assert.match(section, /Neutral multiplier ×/);
	assert.match(section, /Target multiplier ×/);
	assert.doesNotMatch(section, /Upgrading<br>\/ Hour/);
});
