import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('one permanent registration, fresh process Auto recall and durable app withdrawal',async()=>{
  const result=await runOwned('permanent');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
