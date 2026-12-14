import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('SOC 2 delivers only independently reviewed, current evidence',async()=>{
  const result=await runOwned('soc');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
