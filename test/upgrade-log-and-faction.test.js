'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(path.join(__dirname, '../electron-app/main.js'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '../SLY_Assistant.user.js'), 'utf8');

function functions(source, names) {
  return names.map(name => {
    const match = source.match(new RegExp('^([ \\t]*)(?:async )?function ' + name + '\\(.*?^\\1}', 'ms'));
    assert.ok(match, name);
    return match[0];
  }).join('\n');
}

function logFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slya-log-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir,'upgrade-automation.log');
  const append = vm.runInNewContext(functions(main,['appendBoundedUpgradeLog']) + '\nappendBoundedUpgradeLog', {fs, Buffer});
  return {dir, file, append};
}

test('rotation bounds UTF-8 bytes and retains newest four archives in order', t => {
  const {dir,file,append} = logFixture(t);
  for (let i=0; i<10; i++) append(file, i + 'ä'.repeat(45), 128);
  assert.equal(fs.readdirSync(dir).length,5);
  for (let i=0; i<5; i++) {
    const target = i ? file+'.'+i : file;
    assert.ok(fs.statSync(target).size <= 128);
    assert.ok(fs.readFileSync(target,'utf8').endsWith((9-i)+'ä'.repeat(45)+'\n'));
  }
  append(file,'x'.repeat(300),128);
  assert.match(fs.readFileSync(file,'utf8'), /Oversized/);
  assert.ok(fs.statSync(file).size <= 128);
});

test('legacy file is preserved separately and logging resumes', t => {
  const {file,dir,append} = logFixture(t);
  fs.writeFileSync(file, 'older log'.repeat(100));
  append(file,'new log',128);
  const old = fs.readdirSync(dir).find(name => name.includes('.legacy-'));
  assert.equal(fs.readFileSync(path.join(dir,old),'utf8'),'older log'.repeat(100));
  assert.match(fs.readFileSync(file,'utf8'),/new log/);
});

function lp(settings) {
  const ctx = vm.createContext({globalSettings:settings, influxEscape:String});
  const config = script.match(/const UPGRADE_AUTOMATION_FACTION_CONFIG = [^;]+;/)[0];
  vm.runInContext(config+'\n'+functions(script,[
    'normalizeUpgradeAutomationLpInstance','getUpgradeAutomationInfluxFactionTag','getSlyaInfluxInstanceTag',
    'getUpgradeAutomationLpPerProfileFactions','formatUpgradeAutomationLpPerProfileInfluxLine'
  ]),ctx);
  return ctx;
}

test('generic SLYA instance emits UST snapshots with the EOD query identity', () => {
  const ctx = lp({slyInstanceName:'SLYA',upgradeAutomationLpInstance:'UST'});
  const selected = ctx.getUpgradeAutomationLpPerProfileFactions();
  assert.equal(selected.length,1);
  assert.equal(selected[0].starbaseCoords.join(';'),'28,21');
  assert.equal(selected[0].lpInstance,3);
  assert.equal(selected[0].faction,ctx.getUpgradeAutomationInfluxFactionTag());
  const line = ctx.formatUpgradeAutomationLpPerProfileInfluxLine({test:{Framework:{
    processCount:1,lp:1,quantity:1,lpPerUnit:1,lpByEod:1,quantityByEod:1,durationSeconds:1,
    inFlightCompletionsByEod:1,expectedCompletionsByEod:1,expectedLpByEod:42,repeatLpByEod:1,expectedQuantityByEod:1
  }}}, selected[0].faction, new Date());
  assert.match(line,/faction=UST,instance=SLYA,.*source=active .*expectedLpByEod=42,/);
});

test('explicit names win and generic names fall back to the selected faction', () => {
  for (const [name,panel,expected] of [
    ['USTUR2','MUD','UST'],['SLYA - ONI','UST','ONI'],['MUD','ONI','MUD'],
    ['SLYA','ONI','ONI'],['custom','MUD','MUD'],['','USTUR','UST'],['SLYA','unknown','']
  ]) {
    const ctx = lp({slyInstanceName:name,upgradeAutomationLpInstance:panel});
    assert.equal(ctx.getUpgradeAutomationLpPerProfileFactions().map(x=>x.faction).join(','),expected);
  }
});
