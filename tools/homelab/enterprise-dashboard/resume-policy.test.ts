import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('Signed-in changes govern future client decisions only',async()=>{
  const result=await runOwned('policy');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
