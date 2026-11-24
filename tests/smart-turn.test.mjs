import assert from 'node:assert/strict';
import {importTs} from './helpers/runtime.mjs';

const {SmartTurnDetector, smartTurnMode}=await importTs('src/lib/smart-turn.ts');
assert.equal(smartTurnMode({}, 'test-tenant'),undefined);
assert.equal(smartTurnMode({SMART_TURN_TENANT:'test-tenant',SMART_TURN_MODE:'assist'},'other'),undefined);
assert.equal(smartTurnMode({SMART_TURN_TENANT:'test-tenant',SMART_TURN_MODE:'invalid'},'test-tenant'),undefined);
assert.equal(smartTurnMode({SMART_TURN_TENANT:'test-tenant',SMART_TURN_MODE:'shadow'},'test-tenant'),'shadow');

const frame=new Uint8Array(640); // 20 ms of 16 kHz mono PCM
const complete={is_complete:true,probability:.97};
const incomplete={is_complete:false,probability:.08};

function pause(detector) {
  for(let i=0;i<6;i++) assert.equal(detector.accept(frame,.08),undefined);
  for(let i=0;i<7;i++) assert.equal(detector.accept(frame,0),undefined);
  return detector.accept(frame,0);
}

for(const [mode,prediction,expected] of [
  ['shadow',complete,'complete'],['assist',complete,'assisted'],
  ['assist',incomplete,'incomplete'],['assist',{is_complete:true,probability:.72},'complete'],
  ['assist',{},'error'],
]){
  let finalized=0;
  const results=[];
  const detector=new SmartTurnDetector(mode,async audio=>{
    const wav=Buffer.from(audio,'base64');
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.readUInt32LE(24),16000);
    assert.equal(wav.readUInt32LE(40),14*frame.length);
    return prediction;
  },()=>{finalized++;return true;},result=>results.push(result));
  for(let i=0;i<20;i++) assert.equal(detector.accept(frame,0),undefined,'silence alone must not be sent');
  await pause(detector);
  assert.deepEqual(results.map(result=>result.outcome),[expected]);
  assert.equal(finalized,expected==='assisted'?1:0);
  assert.equal(detector.accept(frame,0),undefined,'at most one classification per pause');
}

for(const invalidate of [detector=>detector.accept(frame,.1),detector=>detector.reset()]){
  let resolve;
  const prediction=new Promise(done=>{resolve=done;});
  const results=[];
  const detector=new SmartTurnDetector('assist',()=>prediction,()=>assert.fail('stale audio must not finalize'),result=>results.push(result));
  const waiting=pause(detector);
  invalidate(detector);
  resolve(complete);
  await waiting;
  assert.equal(results[0].outcome,'stale');
  assert.equal(results[0].isComplete,true);
}

let outcome;
const failing=new SmartTurnDetector('assist',async()=>{throw Error('Workers AI unavailable');},
  ()=>assert.fail('failed inference must not finalize'),result=>{outcome=result.outcome;});
await pause(failing);
assert.equal(outcome,'error');

let now=1000;
const originalNow=Date.now;
try {
  Date.now=()=>now;
  const slow=new SmartTurnDetector('assist',async audio=>{
    assert.equal(Buffer.from(audio,'base64').readUInt32LE(40),96000,'at most three seconds of audio');
    now+=251;
    return complete;
  },()=>assert.fail('a slow inference must not finalize'),result=>{outcome=result.outcome;});
  for(let i=0;i<200;i++) slow.accept(frame,.1);
  await pause(slow);
  assert.equal(outcome,'stale');
} finally {
  Date.now=originalNow;
}
console.log('PASS Smart Turn WAV contract, shadow and assist behavior, stale predictions and fallback');
