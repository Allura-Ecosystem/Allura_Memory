import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('scoped journal persists across worker restarts and verifies cleanup',async()=>{
  const result=await runOwned('journal');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
