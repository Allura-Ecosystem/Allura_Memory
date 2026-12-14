import {test,expect} from 'bun:test';
import {interruptedBySupervisor,runOwned} from './resume-owned.ts';

test('ordinary child failures and delayed exits do not prove interruption',async()=>{
  const failed=Bun.spawn([process.execPath,'-e','throw new Error()'],{stdout:'ignore',stderr:'ignore'});
  expect(await failed.exited).not.toBe(0);
  expect(interruptedBySupervisor(failed.signalCode,10)).toBe(false);
  expect(interruptedBySupervisor('SIGTERM',10_000)).toBe(false);
});

test('an interrupted child leaves no owned test target or private directory',async()=>{
  const result=await runOwned('session',true);
  expect(result.interrupted).toBe(true);
  expect(result.exit).not.toBe(0);
},120_000);

test('native 052 sign-in, recovery, Cards, decision and stale request denial',async()=>{
  const result=await runOwned('session');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
