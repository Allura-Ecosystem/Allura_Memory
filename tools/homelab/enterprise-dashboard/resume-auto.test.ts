import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('explicit enrollment permits two unattended decisions and fresh authorized recall',async()=>{
  const result=await runOwned('auto');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
