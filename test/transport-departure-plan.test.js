'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const source = fs.readFileSync('SLY_Assistant.user.js', 'utf8');
function fn(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  let end = source.indexOf('{', start), depth = 0;
  for (; end < source.length; end++) { if(source[end] === '{') depth++; if(source[end] === '}' && --depth === 0) break; }
  return (source.slice(start - 6, start) === 'async ' ? 'async ' : '') + source.slice(start, end + 1);
}
const manifest = [{res:'electronics',amt:30000,cargoTotal:true},{res:'framework',amt:60000,cargoTotal:true}];
const sizes = {electronics:2,framework:1,inbound:1};
function context(extra = {}) {
  const c = vm.createContext(extra);
  for(const name of ['getTransportRequiredLoadWait','isTransportPriorityFull','simulateTransportRequiredLoad']) vm.runInContext(fn(name),c);
  return c;
}
test('already aboard capacity-limited Electronics resolves the same gate as newly loaded Electronics', () => {
  const c = context();
  const result = c.simulateTransportRequiredLoad(manifest,{electronics:25357},1,sizes,{});
  assert.equal(result.ready,true);
  assert.equal(result.plannedAmount,0);
  assert.equal(c.getTransportRequiredLoadWait(manifest,{electronics:25357},1,sizes),null);
});
test('one keep-one Electronics residue does not make a hold filled with unrelated cargo priority-full', () => {
  const c=context();
  assert.notEqual(c.getTransportRequiredLoadWait(manifest,{electronics:1,inbound:50712},1,sizes),null);
});
function parsed(amounts) { return {value:Object.entries(amounts).map(([mint,amount])=>({pubkey:mint,account:{data:{parsed:{info:{mint,tokenAmount:{uiAmount:amount}}}}}}))}; }
for(const [name,aboard,stock,waiting] of [
  ['already loaded',{electronics:25357},{},''],
  ['newly loaded',{}, {electronics:60000},''],
  ['checked absent',{}, {},'Electronics, Framework'],
  ['later checked alternative',{}, {framework:60000},''],
]) test(`production loader: ${name}`,async()=>{
  const transfers=[];
  const fleet={label:'Phantom',cargoCapacity:50715,cargoHold:{toBuffer:()=>Buffer.alloc(0)},state:'Idle'};
  const c=context({userFleets:[fleet],globalSettings:{},sageGameAcct:{account:{mints:{ammo:'ammo'}}},
    solanaReadConnection:{getParsedTokenAccountsByOwner:async()=>parsed(aboard)},tokenProgramPK:{toBuffer:()=>Buffer.alloc(0)},programPK:{},
    BrowserAnchor:{anchor:{web3:{PublicKey:{findProgramAddressSync:()=>['ata']}}}},solanaWeb3:{PublicKey:class { toBuffer(){return Buffer.alloc(0);} }},
    cargoItems:[{token:'electronics',name:'Electronics',size:2},{token:'framework',name:'Framework',size:1}],cargoTypes:[],
    cLog(){},FleetTimeStamp:()=>'',updateFleetState:(f,s)=>{f.state=s;},recordTransportLoadDiagnostic(){},
    execCargoFromStarbaseToFleet:async(...args)=>{const mint=args[3],amount=Math.min(args[6],stock[mint]||0);if(amount)transfers.push([mint,amount]);return amount?{amount,transactions:[{mint,amount}]}:{name:'NotEnoughResource'};},
    hasUsefulTransportCargoForManifest:(_m,a)=>Object.values(a).some(x=>x>1),
  });
  vm.runInContext(fn('buildTransportRequiredLoadThresholds'),c);
  vm.runInContext(fn('handleTransportLoading'),c);
  const result=await c.handleTransportLoading(0,'0,0',manifest,true,0);
  assert.equal(result.waitingResource,waiting);
  assert.equal(result.success,true);
  if(name==='already loaded') assert.equal(transfers.length,0);
  if(name==='newly loaded') assert.deepEqual(transfers,[['electronics',25357]]);
  if(name==='later checked alternative') assert.deepEqual(transfers,[['framework',50715]]);
});
test('dedicated fuel satisfies a checked alternative without a cargo-hold load', async()=>{
  const fleet={label:'Phantom',cargoCapacity:20000,cargoHold:{toBuffer:()=>Buffer.alloc(0)},state:'Idle'};
  const c=context({userFleets:[fleet],globalSettings:{},sageGameAcct:{account:{mints:{ammo:'ammo',fuel:'fuel'}}},
    solanaReadConnection:{getParsedTokenAccountsByOwner:async()=>parsed({})},tokenProgramPK:{toBuffer:()=>Buffer.alloc(0)},programPK:{},
    BrowserAnchor:{anchor:{web3:{PublicKey:{findProgramAddressSync:()=>['ata']}}}},solanaWeb3:{PublicKey:class { toBuffer(){return Buffer.alloc(0);} }},
    cargoItems:[{token:'cargo',name:'Cargo',size:1},{token:'fuel',name:'Fuel',size:1}],cargoTypes:[],
    cLog(){},FleetTimeStamp:()=>'',updateFleetState:(f,s)=>{f.state=s;},recordTransportLoadDiagnostic(){},
    execCargoFromStarbaseToFleet:async()=>({name:'NotEnoughResource'}),
    hasUsefulTransportCargoForManifest:(_manifest,amounts)=>Object.values(amounts).some(amount=>amount>1),
  });
  vm.runInContext(fn('buildTransportRequiredLoadThresholds'),c);
  vm.runInContext(fn('handleTransportLoading'),c);
  // The fuel amount is zero after refueling credited the transport portion to the tank.
  const manifest=[{res:'cargo',amt:1000,cargoTotal:false},{res:'fuel',amt:0,cargoTotal:true}];
  const result=await c.handleTransportLoading(0,'0,0',manifest,true,0,0,{fuel:100});
  assert.equal(result.success,true,'a satisfied checked fuel alternative must not produce No cargo loaded');
  assert.equal(fleet.state.includes('ERROR: No cargo loaded'),false);
  assert.equal(result.waitingResource,'');
});

test('Supply Chain Warp Continuous departs empty only for optional cargo and stops on a loading error', async () => {
  for (const { mode, checked, loadError, expectedWait, expectedDeparture } of [
    { mode: 'warp-continuous', checked: false, expectedDeparture: true },
    { mode: 'warp-continuous', checked: true, expectedWait: 'Electronics', expectedDeparture: false },
    { mode: 'warp-continuous', checked: false, loadError: true, expectedDeparture: false },
    { mode: 'warp', checked: false, expectedDeparture: false },
  ]) {
    const fleet = { state: 'Idle', label: 'Hauler', cargoCapacity: 100, cargoHold: { toBuffer: () => Buffer.alloc(0) } };
    const departures = [];
    const waits = [];
    const c = context({
      userFleets: [fleet], globalSettings: {}, cargoTypes: [],
      sageGameAcct: { account: { mints: { ammo: 'ammo', fuel: 'fuel' } } },
      solanaReadConnection: {
        getParsedTokenAccountsByOwner: async () => parsed({}),
        getAccountInfoAndContext: async () => ({}),
      },
      tokenProgramPK: { toBuffer: () => Buffer.alloc(0) }, programPK: {},
      BrowserAnchor: { anchor: { web3: { PublicKey: { findProgramAddressSync: () => ['ata'] } } } },
      solanaWeb3: { PublicKey: class { toBuffer() { return Buffer.alloc(0); } } },
      cargoItems: [{ token: 'electronics', name: 'Electronics', size: 2 }],
      ConvertCoords: coord => coord.split(',').map(Number),
      getFleetFuelData: async f => {
        assert.equal(f.moveType, 'warp');
        return { capacity: 100, amount: 100, fuelNeeded: 10 };
      },
      handleTransportRefueling: async () => ({ status: 1 }),
      getTransportDedicatedCargoAmounts: () => ({}),
      execDock: async () => ({}), execUndock: async () => ({ slot: 1 }),
      execCargoFromStarbaseToFleet: async () => {
        if (loadError) fleet.state = 'ERROR: Cargo transfer failed';
        return { name: 'NotEnoughResource' };
      },
      applyTransportLoadedTotals() {}, persistTransportPlusRouteManifestTotals() {},
      cLog() {}, FleetTimeStamp: () => '', recordTransportLoadDiagnostic() {}, logTransportCrewDecision() {},
      updateFleetState: (_fleet, state) => { fleet.state = state; },
      clearTransportLoadRetry() {}, scheduleTransportLoadRetry: (_fleet, resource) => waits.push(resource),
      persistFleetTransportRouteState: async (_index, effective, target, route, configured) =>
        departures.push({ effective, target, route, configured }),
    });
    for (const name of [
      'handleTransportStop', 'handleTransportLoading', 'checkCargo', 'prepareTransportDepartureFuel',
      'resolveFixedTransportMoveType', 'cloneTransportManifest', 'applyTransportTotalRemaining', 'markTransportRequiredFuelAmounts',
      'hasTransportManifest', 'buildTransportRequiredLoadThresholds', 'hasUsefulTransportCargoForManifest',
    ]) vm.runInContext(fn(name), c);

    const requestedCargo = [{ res: 'electronics', amt: 10, cargoTotal: checked }];
    const ready = await c.handleTransportStop(0, '0,0', '1,0', [{}], requestedCargo, mode, true, 0);
    assert.equal(ready, expectedDeparture);
    assert.deepEqual(waits, expectedWait ? [expectedWait] : []);
    assert.deepEqual(departures, expectedDeparture ? [{ effective: 'warp', target: '1,0', route: 0, configured: mode }] : []);
    if (loadError) assert.equal(fleet.state, 'ERROR: Cargo transfer failed');
    if (mode === 'warp') assert.equal(fleet.state, 'ERROR: No cargo loaded');
  }
});

test('preflight subtracts inbound unload before deciding whether departure cargo fills the hold', async()=>{
 const fleet={cargoHold:'fleet',cargoCapacity:50715};
 const c=context({globalSettings:{transportKeep1:true},cargoItems:Object.entries(sizes).map(([token,size])=>({token,name:token,size})),
  solanaReadConnection:{getParsedTokenAccountsByOwner:async()=>parsed({inbound:50715})},tokenProgramPK:{},sageGameAcct:{account:{mints:{ammo:'ammo',fuel:'fuel'}}},
  readTransportStarbaseUsableCargoAmounts:async()=>({}),recordTransportLoadDiagnostic(){},getTransportRequiredLoadLabel:()=> 'Electronics, Framework',
 });
 if(source.includes('function planTransportCargoUnload(')) vm.runInContext(fn('planTransportCargoUnload'),c);
 vm.runInContext(fn('preflightTransportRequiredLoadRetry'),c);
 const result=await c.preflightTransportRequiredLoadRetry(fleet,'0,0',manifest,[{res:'inbound',amt:50715}]);
 assert.equal(result.ready,false,'inbound cargo must not falsely release departure gate');
});
for(const mode of ['warp','warp-continuous','subwarp']) test(`production stop retry: ${mode} stays read-only, then already-loaded cargo departs`, async()=>{
  let aboard={};
  let stocks={};
  const moves=[], tx=[];
  const fleet={label:'Phantom',publicKey:'fleet',cargoHold:'hold',cargoCapacity:50715,crewCount:0,requiredCrew:0,passengerCapacity:0,transportLoadRetryResource:'Electronics, Framework'};
  const c=context({userFleets:[fleet],globalSettings:{},cargoItems:Object.entries(sizes).map(([token,size])=>({token,name:token,size})),
    ConvertCoords:s=>s.split(',').map(Number),
    cloneTransportManifest:m=>m.map(x=>({...x})),applyTransportTotalRemaining:m=>m,
    hasTransportManifest:m=>m.some(x=>x.res&&x.amt>0),
    checkCargo:async(a,b)=>({currentManifest:a,destinationManifest:b,needToLoad:true,needToUnload:false}),
    logTransportCrewDecision(){},getFleetFuelData:async()=>({fuelNeeded:0,capacity:100,amount:100}),
    sageGameAcct:{account:{mints:{ammo:'ammo',fuel:'fuel'}}},
    solanaReadConnection:{getParsedTokenAccountsByOwner:async()=>parsed(aboard)},tokenProgramPK:{},
    readTransportStarbaseUsableCargoAmounts:async()=>({...stocks}),recordTransportLoadDiagnostic(){},
    getTransportRequiredLoadLabel:()=> 'Electronics, Framework',
    scheduleTransportLoadRetry:(f,label)=>{f.state='Waiting for '+label;},
    clearTransportLoadRetry:f=>{f.transportLoadRetryResource='';},
    persistFleetTransportRouteState:async(_i,effective)=>moves.push(effective),cLog(){},FleetTimeStamp:()=>'',
    execDock:async()=>{tx.push('dock');throw Error('Unexpected paid work');},
  });
  for(const name of ['resolveFixedTransportMoveType','planTransportCargoUnload','markTransportRequiredFuelAmounts','preflightTransportRequiredLoadRetry','prepareTransportDepartureFuel','handleTransportStop']) vm.runInContext(fn(name),c);
  for(let n=0;n<3;n++) {
    stocks={electronics:n?10000:0};
    assert.equal(await c.handleTransportStop(0,'0,0','1,1',[{res:'inbound',amt:50000}],manifest,mode,true),false);
    assert.equal(fleet.resupplying,false);
  }
  assert.deepEqual(tx,[]);
  assert.deepEqual(moves,[]);
  aboard={electronics:25357};stocks={};
  assert.equal(await c.handleTransportStop(0,'0,0','1,1',[{res:'inbound',amt:50000}],manifest,mode,true),true);
  assert.deepEqual(tx,[],'ready onboard cargo must not trigger dock/unload/load');
  assert.deepEqual(moves,[mode==='warp-continuous'?'warp':mode]);
  assert.equal(fleet.transportLoadRetryResource,'');
});
test('unload planner merges duplicate entries and applies hold/bank keep-one consistently',()=>{
 const c=context();vm.runInContext(fn('planTransportCargoUnload'),c);
 const result=c.planTransportCargoUnload([{res:'ammo',amt:100},{res:'ammo',amt:50},{res:'electronics',amt:5,extra:true}],{ammo:20,electronics:10},200,'ammo',true);
 assert.equal(result.entries[0].amount,19);
 assert.equal(result.entries[0].deficit,131);
 assert.equal(result.ammoToUnload,130);
 assert.equal(result.entries[1].amount,4);
});
test('preflight read failure remains a waiting result, never authorizes paid work',async()=>{
 const c=context({cargoItems:[],getTransportRequiredLoadLabel:()=> 'Electronics',
  solanaReadConnection:{getParsedTokenAccountsByOwner:async()=>{throw Error('RPC unavailable');}},tokenProgramPK:{},recordTransportLoadDiagnostic(){}});
 vm.runInContext(fn('preflightTransportRequiredLoadRetry'),c);
 const result=await c.preflightTransportRequiredLoadRetry({cargoHold:'fleet'},'0,0',manifest,[]);
 assert.equal(result.ready,false);assert.equal(result.readFailed,true);assert.equal(result.waitingLabel,'Electronics');
});

for (const { name, capacity, roundTrip, expectedMode, reserve, startingFuel = 10 } of [
  { name: 'fits only on Subwarp', capacity: 90, roundTrip: true, expectedMode: 'subwarp', reserve: 40 },
  { name: 'already has enough fuel for a Warp outbound hop', capacity: 90, roundTrip: true, expectedMode: 'subwarp', reserve: 40, startingFuel: 90 },
  { name: 'fits a Warp outbound and Subwarp return', capacity: 110, roundTrip: true, expectedMode: 'warp', reserve: 100 },
  { name: 'fits the full Warp reserve', capacity: 160, roundTrip: true, expectedMode: 'warp', reserve: 160 },
  { name: 'fits only on a one-way Subwarp', capacity: 60, roundTrip: false, expectedMode: 'subwarp', reserve: 20 },
  { name: 'cannot fit either round trip', capacity: 30, roundTrip: true, expectedMode: null, reserve: 40 },
]) test(`Automated transport fuel preflight ${name}`, async () => {
  const fleet = {
    label: 'Hauler', fuelTank: 'tank', state: 'Idle', fuelCapacity: capacity, exitSubwarpWillBurnFuel: 0,
  };
  const events = [];
  let tank = startingFuel;
  let saved;
  const c = context({
    userFleets: [fleet], globalSettings: {},
    sageGameAcct: { account: { mints: { fuel: 'fuel', ammo: 'ammo' } } },
    tokenProgramPK: 'token',
    solanaReadConnection: {
      getParsedTokenAccountsByOwner: async () => parsed({ fuel: tank }),
      getAccountInfoAndContext: async () => ({}),
    },
    ConvertCoords: value => value.split(',').map(Number),
    calculateMovementDistance: () => 4,
    calcWarpFuelReq: () => 80,
    calculateSubwarpFuelBurn: () => 20,
    checkCargo: async (currentManifest, destinationManifest) => ({ currentManifest, destinationManifest }),
    execDock: async () => { events.push('dock'); },
    fuelFleet: async (_fleet, _coord, _account, amount) => {
      events.push(amount);
      tank += amount;
      return { amount };
    },
    execUndock: async () => { events.push('undock'); return { slot: 1 }; },
    persistFleetTransportRouteState: async (_index, effectiveMode, _destination, _route, configuredMode) => {
      saved = { effectiveMode, configuredMode };
    },
    resolveAutomatedTravelMode: async (_fleet, _manifest, context) => {
      events.push('forecast');
      return context.forcedMoveType || 'warp';
    },
    updateFleetState: (_fleet, state) => { fleet.state = state; },
    applyTransportLoadedTotals() {}, persistTransportPlusRouteManifestTotals() {},
    logTransportCrewDecision() {}, clearTransportLoadRetry() {}, cLog() {}, FleetTimeStamp: () => '',
  });
  for (const name of [
    'validateTransportLegFuel', 'getTransportFuelPolicy', 'getFleetFuelData', 'prepareTransportDepartureFuel',
    'handleTransportRefueling', 'handleTransportStop', 'resolveFixedTransportMoveType',
    'cloneTransportManifest', 'applyTransportTotalRemaining', 'markTransportRequiredFuelAmounts', 'hasTransportManifest',
  ]) vm.runInContext(fn(name), c);

  const validation = c.validateTransportLegFuel(fleet, [0, 0], [4, 0], 'automated', roundTrip);
  assert.equal(validation.valid, Boolean(expectedMode));
  assert.equal(validation.moveType, 'automated');

  const ready = await c.handleTransportStop(0, '0,0', '4,0', [{}], [{}], 'automated', roundTrip, 0);
  assert.equal(ready, Boolean(expectedMode));
  assert.equal(fleet.resupplying, false);
  if (!expectedMode) {
    assert.match(fleet.state, /Fuel tank too small/);
    assert.deepEqual(events, []);
    assert.equal(saved, undefined);
    return;
  }
  if (startingFuel < reserve) {
    assert.deepEqual(events.slice(0, 3), ['dock', reserve - startingFuel, 'undock']);
  } else {
    assert.deepEqual(events, ['forecast']);
  }
  assert.equal(tank, Math.max(startingFuel, reserve));
  assert.equal(events.includes('forecast'), true);
  assert.deepEqual(saved, { effectiveMode: expectedMode, configuredMode: 'automated' });
});
