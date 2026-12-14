import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('one enrolled capture has separate native and policy receipts under current authority',async()=>{
  const result=await runOwned('native');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
