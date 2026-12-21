import test from 'node:test';
import assert from 'node:assert/strict';
import {jobsDeploymentConfig} from '../scripts/jobs-deployment-config.mjs';
import {jobsConfig} from '../dist/jobs-config.js';

test('production preserves the existing Jobs project and branch builds require isolated public settings',()=>{
 const production=jobsDeploymentConfig({CONTEXT:'production',BRANCH:'main'});
 assert.equal(production.supabaseUrl,jobsConfig.supabaseUrl);
 assert.equal(production.publishableKey,jobsConfig.publishableKey);
 const stage={CONTEXT:'branch-deploy',BRANCH:'R2migration',JOBS_SUPABASE_URL:'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',JOBS_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture'};
 assert.equal(jobsDeploymentConfig(stage).supabaseUrl,stage.JOBS_SUPABASE_URL);
 assert.throws(()=>jobsDeploymentConfig({CONTEXT:'branch-deploy',BRANCH:'R2migration'}),/Set both/);
 assert.throws(()=>jobsDeploymentConfig({...stage,JOBS_SUPABASE_URL:production.supabaseUrl}),/isolated/);
 assert.throws(()=>jobsDeploymentConfig({...stage,JOBS_SUPABASE_PUBLISHABLE_KEY:production.publishableKey}),/isolated/);
 assert.throws(()=>jobsDeploymentConfig({...stage,CONTEXT:'production',BRANCH:'main'}),/production project/);
 assert.throws(()=>jobsDeploymentConfig({...stage,JOBS_SUPABASE_PUBLISHABLE_KEY:'sb_secret_fixture'}),/public API key/);
});

test('a staging build writes only the isolated public configuration for browser and server imports',async t=>{
 const {mkdtemp,rm,readFile}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {pathToFileURL}=await import('node:url');
 const {writeJobsDeploymentConfig}=await import('../scripts/jobs-deployment-config.mjs');
 const dir=await mkdtemp(join(tmpdir(),'jobs-deployment-test-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const output=join(dir,'jobs-config.mjs');
 const env={CONTEXT:'branch-deploy',BRANCH:'r2migration',JOBS_SUPABASE_URL:'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',JOBS_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',JOBS_VACANCY_R2_SECRET_ACCESS_KEY:'private-fixture'};
 await writeJobsDeploymentConfig(env,pathToFileURL(output));
 const source=await readFile(output,'utf8');
 assert.doesNotMatch(source,/private-fixture|duyiihsmaqfgwezmsnjs/);
 assert.deepEqual((await import(pathToFileURL(output))).jobsConfig,jobsDeploymentConfig(env));
});

test('R2migration-specific configuration takes precedence only on that isolated branch',()=>{
 const production=jobsDeploymentConfig({CONTEXT:'production',BRANCH:'main'});
 const env={CONTEXT:'branch-deploy',BRANCH:'R2migration',JOBS_SUPABASE_URL:production.supabaseUrl,
  JOBS_SUPABASE_PUBLISHABLE_KEY:production.publishableKey,JOBS_SUPABASE_URL_R2migration:'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
  JOBS_SUPABASE_PUBLISHABLE_KEY_R2migration:'sb_publishable_fixture'};
 assert.equal(jobsDeploymentConfig(env).supabaseUrl,env.JOBS_SUPABASE_URL_R2migration);
 assert.equal(jobsDeploymentConfig({...env,CONTEXT:'production',BRANCH:'main'}).supabaseUrl,production.supabaseUrl);
 assert.throws(()=>jobsDeploymentConfig({...env,JOBS_SUPABASE_PUBLISHABLE_KEY_R2migration:''}),/both R2migration/);
});
