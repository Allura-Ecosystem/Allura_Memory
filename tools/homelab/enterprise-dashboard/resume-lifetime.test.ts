import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('native instance lifetime and populated offline transition',async()=>{
  const result=await runOwned('lifetime');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
