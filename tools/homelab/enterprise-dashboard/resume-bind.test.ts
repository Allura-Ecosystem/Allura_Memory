import {test,expect} from 'bun:test';
import {runOwned} from './resume-owned.ts';

test('Verified app consent governs owner and unattended machine access',async()=>{
  const result=await runOwned('bind');
  expect(result.exit).toBe(0);
  expect(result.checks).toBeGreaterThan(0);
},120_000);
