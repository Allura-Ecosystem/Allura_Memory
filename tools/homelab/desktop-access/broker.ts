// Isolated issuer process. Only the trusted dashboard has the private socket mount.
import {SQL} from 'bun';
import {lstatSync,readFileSync} from 'node:fs';
import {authorize, checkBinding, operate, type Binding, type Command} from './issuer.ts';

const directory = '/run/allura-desktop';
export function broker(binding: Binding, key: string, database: SQL) {
  checkBinding(binding);
  if (key.length < 16) throw new Error('missing issuer key');
  return async (request: Request) => {
    const reply = (body: unknown, status = 200) => Response.json(body, {
      status, headers:{'Cache-Control':'no-store'},
    });
    try {
      if (new URL(request.url).pathname !== '/v1' || request.method !== 'POST' ||
          request.headers.get('Content-Type') !== 'application/json') return reply({},403);
      const input = await request.json() as Command;
      authorize(binding,input);
      const result = await database.begin(async tx => {
        await tx`SET LOCAL statement_timeout = '2500ms'`;
        await tx`SET LOCAL lock_timeout = '1000ms'`;
        const [identity] = await tx`SELECT current_database() AS db, current_user AS actor
          FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls`;
        if (identity?.db !== 'allura_local' || identity.actor !== 'allura_app') throw new Error('denied');
        return operate(async (statement, args=[]) => {
          request.signal.throwIfAborted();
          return await tx.unsafe(statement,args);
        },binding,input,key);
      });
      return reply(result);
    } catch (e) {
      const code = e instanceof Error ? e.message : '';
      return reply({},code==='conflict'?409:code==='denied'?403:503);
    }
  };
}
if (import.meta.main) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid?.())
    throw new Error('private issuer directory required');
  process.umask(0o077);
  const binding = JSON.parse(readFileSync('/run/secrets/desktop-binding.json','utf8'));
  const key = readFileSync('/run/secrets/desktop-mcp-key','utf8');
  const url = new URL(readFileSync('/run/secrets/desktop-database-url','utf8').trim());
  if (!['postgresql:','postgres:'].includes(url.protocol) || url.pathname!=='/allura_local' ||
      url.username!=='allura_app' || url.search || url.hash) throw new Error('invalid issuer database');
  const database = new SQL(url.href,{max:2,connectionTimeout:3});
  Bun.serve({unix:directory+'/issuer.sock',development:false,maxRequestBodySize:2048,
    fetch:broker(binding,key,database),error:()=>new Response(null,{status:503})});
}
