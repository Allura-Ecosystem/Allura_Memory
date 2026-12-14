import {expect,test} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('isolated owner and application consent survives reconnect and contention',async()=>{
  const result=await runOwned('consent');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
