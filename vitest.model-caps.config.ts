import { defineConfig } from 'vitest/config';
import { backendAlias } from './vitest.config';
import { resolve } from 'node:path';
import { appendFileSync } from 'node:fs';
const compiled = process.env.DMRX_CAPS_COMPILED === '1';
const alias = compiled ? {
 ...backendAlias,
 '@dmr-x/core': resolve('packages/core/dist/index.js'),
 '@dmr-x/router': resolve('services/router/dist/index.js'),
 '@dmr-x/adapters': resolve('services/adapters/dist/index.js'),
 '@dmr-x/quota': resolve('services/quota/dist/index.js'),
} : backendAlias;
const fixtureAliases = compiled ? [
 { find: /^\.\.\/\.\.\/apps\/gateway\/src\/lib\/(adapter-executor|model-output-limit)\.js$/, replacement: resolve('apps/gateway/dist/lib/$1.js') },
 { find: '../../services/router/src/fallback/fallback-executor.js', replacement: resolve('services/router/dist/fallback/fallback-executor.js') },
 { find: /^\.\.\/\.\.\/services\/quota\/src\/(capacity-manager|quota-vector)\.js$/, replacement: resolve('services/quota/dist/$1.js') },
 { find: '../../services/mcp-server/src/server.js', replacement: resolve('services/mcp-server/dist/server.js') },
] : [];
export default defineConfig({
 cacheDir: process.env.DMRX_CAPS_CACHE_DIR ?? 'node_modules/.cache/model-caps',
 resolve: { alias: [...fixtureAliases,...Object.entries(alias).map(([find,replacement])=>({find,replacement}))] },
 plugins: compiled ? [{name:'assert-compiled-caps-boundaries',enforce:'pre',load(id){
   const p=id.replaceAll('\\','/').split('?')[0]!;
   const protectedPath=['/packages/core/','/services/router/','/services/adapters/','/services/quota/'].some(s=>p.includes(s)) ||
    /\/apps\/gateway\/(src|dist)\/lib\/(adapter-executor|model-output-limit)\./.test(p) || /\/services\/mcp-server\/(src|dist)\/server\./.test(p);
   if(protectedPath){
     if(process.env.DMRX_CAPS_RECEIPT)appendFileSync(process.env.DMRX_CAPS_RECEIPT+'.modules',JSON.stringify({id:p})+'\n');
     if(p.includes('/src/'))throw new Error('Compiled cap proof resolved a protected source boundary: '+p);
   }
   return null;
 }}] : [],
 test: { env: { NODE_ENV: 'test' }, globals: true, environment: 'node',
 include: ['tests/unit/selected-model-output-*.test.ts'], pool: 'threads', maxWorkers: 1, fileParallelism: false,
 testTimeout: 10000, hookTimeout: 20000 },
});
