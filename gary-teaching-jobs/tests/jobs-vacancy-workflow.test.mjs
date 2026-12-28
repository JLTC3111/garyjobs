import { confirmAction } from './helpers/hold-to-confirm.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';
import {PGlite} from '@electric-sql/pglite';
import {mountCms} from '../dist/cms-foundation/index.js';
import {createJobsPublishingAdapter} from '../dist/jobs-publishing-adapter.js';
import {emptyEntry,validateEntry} from '../dist/cms-foundation/content.js';
import {mountVacancyImageEditor} from '../dist/jobs-vacancy-image.js';
import {vacancyCard} from '../dist/jobs-public-content.js';
import {vacancyImageHandler} from '../supabase/functions/jobs-vacancy-image/handler.mjs';
import {inspectImage} from '../supabase/functions/jobs-vacancy-image/image.mjs';
import {createStorage, StorageOperationError} from '../supabase/functions/_shared/storage/index.mjs';

const admin='41000000-0000-4000-8000-000000000001';
const settle=async()=>{for(let i=0;i<12;i++)await new Promise(resolve=>setImmediate(resolve));};
async function until(predicate, message) {
  for(let attempt=0;attempt<300;attempt++) {
    if(await predicate()) return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail(message);
}
async function actualCollections() {
  const options=await import('../dist/jobs-vacancy-options.js');
  const source=(await readFile(new URL('../dist/jobs-backend.js',import.meta.url),'utf8')).replace(/^import .*$/gm,'').replace(/^export /gm,'');
  const context=vm.createContext({createClient:()=>({}),jobsConfig:{},...options});
  vm.runInContext(source+'\nglobalThis.result = collections;',context);
  return context.result;
}
function supabaseShape(pg,calls,reads,{failPublication}={}) {
  const errorResult=error=>({error:{code:error.code,message:error.message,details:error.detail}});
  return {
    from(table) {
      assert.ok(['jobs_cms_entries','jobs_public_content'].includes(table),table);
      let columns='*',filters=[],orders=[],offset=0,limit=null;
      const identifier=field=>{assert.match(field,/^[a-z_]+$/);return '"'+field+'"';};
      async function run(single=false) {
        reads.push({table,filters:structuredClone(filters)});
        if(filters.some(([field,,value])=>field==='kind'&&['employer','category','location'].includes(value))) {
          return {error:{code:'503',message:'Independent profile and taxonomy services are unavailable'}};
        }
        const values=[],where=filters.map(([field,operator,value])=>{values.push(value);return `${identifier(field)} ${operator} $${values.length}`;});
        const selection=columns==='*'?'*':columns.split(',').map(identifier).join(',');
        let sql=`select ${selection} from public.${table}`;
        if(where.length)sql+=' where '+where.join(' and ');
        if(orders.length)sql+=' order by '+orders.map(identifier).join(',');
        if(limit!==null){values.push(limit);sql+=' limit $'+values.length;}
        if(offset){values.push(offset);sql+=' offset $'+values.length;}
        try {
          const result=await pg.query(sql,values);
          if(single&&result.rows.length!==1)return {error:{code:'PGRST116',message:'Expected one row'}};
          return {data:single?result.rows[0]:result.rows};
        }catch(error){return errorResult(error);}
      }
      const builder={select(value='*'){columns=value;return builder;},eq(field,value){filters.push([field,'=',value]);return builder;},like(field,value){filters.push([field,'like',value]);return builder;},order(field){orders.push(field);return builder;},range(from,to){offset=from;limit=to-from+1;return builder;},single(){return run(true);},then(resolve,reject){return run().then(resolve,reject);}};
      return builder;
    },
    async rpc(name,args={}) {
      calls.push({name,args:structuredClone(args)});
      const failed=failPublication?.(name,args);if(failed)return {error:failed};
      try {
        if(name==='jobs_capabilities')return {data:(await pg.query('select public.jobs_capabilities() as caps')).rows[0].caps};
        if(name==='jobs_cms_save')return {data:(await pg.query('select * from public.jobs_cms_save($1,$2)',[args.p_record,args.p_expected_version])).rows[0]};
        if(name==='jobs_cms_save_delete_vacancy_photos')return {data:(await pg.query('select * from public.jobs_cms_save_delete_vacancy_photos($1,$2,$3)',[args.p_record,args.p_expected_version,args.p_image_ids])).rows[0]};
        if(name==='jobs_cms_transition')return {data:(await pg.query('select * from public.jobs_cms_transition($1,$2,$3)',[args.p_id,args.p_status,args.p_expected_version])).rows[0]};
        throw Error('Unexpected RPC '+name);
      }catch(error){return errorResult(error);}
    },
  };
}
async function setup({language='en',legacy=false,legacySchedule={hours:60},failPublication,prepare,mountVacancyImage,settleVacancyPhotos,staffEligibility=true,protectedAdmin=false}={}) {
  const pg=new PGlite();
  await pg.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create schema storage;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
      deleted_at timestamptz,is_anonymous boolean default false,banned_until timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
    grant usage on schema auth,storage to anon,authenticated;grant execute on function auth.uid() to anon,authenticated;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,user_metadata jsonb);
    alter table storage.objects enable row level security;grant select,insert,update,delete on storage.objects to anon,authenticated;`);
  await pg.query('insert into auth.users values($1,$2,now())',[admin,'vacancy-publisher@example.test']);
  const staffMigrations=['20261117202945_staff_eligibility_assignment.sql','20261125182549_jobs_staff_visibility_and_media_ownership.sql','20261220180150_jobs_candidate_media_r2.sql','20261220184826_jobs_media_management.sql','20261224082100_jobs_intake_emails.sql','20261228055041_jobs_media_library_removal.sql'];
  const migrations=(await readdir(new URL('../supabase/migrations/',import.meta.url))).filter(file=>file.endsWith('.sql')&&(staffEligibility||!staffMigrations.includes(file))).sort();
  await pg.exec(await readFile(new URL('../supabase/migrations/'+migrations[0],import.meta.url),'utf8'));
  await pg.query("insert into jobs_private.staff_members(user_id,role) values($1,'admin')",[admin]);
  const as=async (signedIn,user=admin)=>{await pg.exec('reset role');await pg.query("select set_config('request.jwt.claim.sub',$1,false)",[signedIn?user:'']);await pg.exec('set role '+(signedIn?'authenticated':'anon'));};
  await as(true);
  const one=async(sql,params=[])=>(await pg.query(sql,params)).rows[0];
  let original;
  if(legacy) {
    const publish=async record=>{
      let result=await one('select * from public.jobs_cms_save($1,null)',[record]);
      result=await one("select * from public.jobs_cms_transition($1,'review',$2)",[result.id,result.version]);
      return one("select * from public.jobs_cms_transition($1,'published',$2)",[result.id,result.version]);
    };
    const oldRecord=(kind,slug,data={})=>({...emptyEntry(kind),slug,title_en:'Legacy '+kind,title_vi:'Nội dung '+kind,summary_en:'Original English summary.',summary_vi:'Tóm tắt tiếng Việt ban đầu.',body_en:'Original detailed English content for this legacy record.',body_vi:'Nội dung tiếng Việt đầy đủ cho bản ghi ban đầu này.',data});
    for(const kind of ['employer','category','location'])await publish(oldRecord(kind,'legacy-'+kind));
    original=await publish(oldRecord('vacancy','legacy-teacher',{employer_slug:'legacy-employer',category_slug:'legacy-category',location_slug:'legacy-location',contact_email:'legacy@example.test',closes_on:'2099-12-31',...legacySchedule}));
  }
  await pg.exec('reset role');
  try {
    for(const filename of migrations.slice(1))await pg.exec(await readFile(new URL('../supabase/migrations/'+filename,import.meta.url),'utf8'));
    if(protectedAdmin)await pg.query('update jobs_private.staff_members set protected=true where user_id=$1',[admin]);
  }catch(error){await pg.close();throw error;}
  await as(true);
  const collections=await actualCollections(),calls=[],reads=[],db=supabaseShape(pg,calls,reads,{failPublication});
  const publishing=createJobsPublishingAdapter(db,{collections});
  const adapter={...publishing,mountVacancyImage,settleVacancyPhotos,
    deleteVacancy:async(id,version)=>(await one('select public.jobs_cms_delete_vacancy($1,$2) result',[id,version])).result,...(prepare?{prepare:record=>prepare(record,publishing.prepare)}:{}),capabilities:async()=>(await db.rpc('jobs_capabilities')).data,list:async({kind})=>{const records=(await pg.query('select * from public.jobs_cms_entries where kind=$1 order by updated_at desc',[kind])).rows;return {records,total:records.length};},revisions:async()=>[]};
  const dom=new JSDOM('<main></main>',{url:'https://jobs.garyhome.vn/portal.html',pretendToBeVisual:true}),root=dom.window.document.querySelector('main');
  bindFeedbackDom(dom.window);

  dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;};dom.window.HTMLElement.prototype.scrollIntoView=function(){};dom.window.confirm=()=>true;
  const controller=mountCms(root,{appId:'jobs',collections,language,adapter});
  await controller.ready;
  const input=(key,value)=>{const control=root.querySelector(`[name="${key}"]`);assert.ok(control,key);control.value=value;control.dispatchEvent(new dom.window.Event(control.tagName==='SELECT'?'change':'input',{bubbles:true}));return control;};
  const click=async action=>{const control=root.querySelector(`[data-action="${action}"]`);assert.ok(control,action);assert.equal(control.disabled,false,`${action} must be enabled`);confirmAction(control);await settle();};
  const fill=(hours='60')=>{
    input('title_en','One action teacher');input('body_en','Teach English.');input('data.employer_name_en','Independent English School');
    for(const key of ['category_slug','location_slug']) {
      const select=root.querySelector(`[name="data.${key}"]`);assert.ok(select,key);
      const choice=[...select.options].find(option=>option.value&&!option.disabled);assert.ok(choice,key+' predefined choices');input('data.'+key,choice.value);
    }
    input('data.contact_email','recruiter@example.test');input('data.closes_on','2099-12-31');input('data.hours',hours);
  };
  return {pg,root,dom,controller,adapter,collections,calls,reads,one,as,input,click,fill,original,async close(){controller.destroy({force:true});dom.window.close();await pg.close();}};
}

for(const language of ['en','vi'])test(`end-to-end ${language}: one Publish creates a public vacancy without independent profile or taxonomy publishing`,async()=>{
  const h=await setup({language});try {
    await h.click('new');
    assert.equal(h.root.querySelector('[data-cms-editor] button[type=submit]').dataset.buttonVariant,'save-draft');
    assert.equal(h.root.querySelector('[data-cms-editor] button[data-action=publish]').dataset.buttonVariant,'publish');
    assert.equal(h.root.querySelector('[data-cms-editor] button[data-action=archive]').dataset.buttonVariant,'archive');
    assert.equal(h.root.querySelector('[data-cms-editor] button[data-action=close]').dataset.buttonVariant,'cancel');
    const dialog=h.root.querySelector('dialog');
    for(const selector of ['[data-reference-search]','[data-action="reference-refresh"]','[data-reference-create]'])assert.equal(dialog.querySelector(selector),null,selector);
    const marker=key=>dialog.querySelector(`[name="${key}"]`).closest('label').querySelector('span small')?.textContent||'';
    const requiredMark=language==='vi'?'(Bắt buộc)':'(Required)',optionalMark=language==='vi'?'(Không bắt buộc)':'(Optional)';
    for(const key of ['title_en','body_en','data.employer_name_en','data.category_slug','data.location_slug','data.contact_email','data.closes_on'])assert.equal(marker(key),requiredMark,key+' required label');
    for(const key of ['title_vi','body_vi','summary_en','summary_vi'])assert.equal(marker(key),optionalMark,key+' optional label');
    for(const key of ['data.employer_name_vi','data.workplace_name','data.street_address'])assert.equal(marker(key),'',key+' must stay optional');
    h.fill();h.input('data.workplace_name','West branch');h.input('data.street_address','123 Example Street');
    await h.click('publish');
    await until(async()=>(await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n===1,dialog.textContent);
    const live=await h.one("select * from public.jobs_public_content where kind='vacancy'");
    assert.equal(live.title_en,'One action teacher');assert.equal(live.body_en,'Teach English.');
    assert.equal(live.title_vi,'');assert.equal(live.summary_en,'');assert.equal(live.summary_vi,'');assert.equal(live.body_vi,'');
    assert.equal(live.data.employer_name_en,'Independent English School');assert.equal(live.data.workplace_name,'West branch');assert.equal(live.data.street_address,'123 Example Street');
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind<>'vacancy'")).n,0);
    assert.equal(h.calls.filter(call=>call.name==='jobs_cms_save').length,1);
    assert.equal(h.calls.filter(call=>call.name==='jobs_cms_transition'&&call.args.p_status==='published').length,1);
    assert.equal(h.reads.some(read=>read.filters.some(([field,,kind])=>field==='kind'&&['employer','category','location'].includes(kind))),false,'Profile/taxonomy lookups must not run');
    await h.as(false);assert.equal((await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n,1,'Anonymous visitors can read the complete vacancy');
  }finally{await h.close();}
});

test('end-to-end: invalid publication focuses exact fields, keeps entered text and publishes after correction',async()=>{
  const h=await setup();try {
    await h.click('new');h.fill();h.input('data.contact_email','invalid-email');h.input('data.employer_name_en','   ');
    await h.click('publish');
    assert.equal((await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n,0);
    for(const key of ['data.contact_email','data.employer_name_en']) {
      assert.equal(h.root.querySelector(`[name="${key}"]`).getAttribute('aria-invalid'),'true',key);
      assert.ok(h.root.querySelector(`[data-error-for="${key}"]`).textContent.trim(),key+' error text');
    }
    assert.ok(['data.employer_name_en','data.contact_email'].includes(h.dom.window.document.activeElement.name));
    assert.equal(h.root.querySelector('[name="body_en"]').value,'Teach English.');
    h.input('data.employer_name_en','Independent School');h.input('data.contact_email','correct@example.test');
    await h.click('publish');
    await until(async()=>(await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n===1,h.root.querySelector('dialog').textContent);
  }finally{await h.close();}
});

test('Monthly hours block invalid drafts and publications, and Flexible Hours clears the error and persists null',async()=>{
  const h=await setup();
  try{
    const toggle=()=>h.root.querySelector('[name="data.flexible_hours"]');
    const hours=()=>h.root.querySelector('[name="data.hours"]');
    const save=()=>h.root.querySelector('button[type="submit"]').click();
    const error=()=>hours().nextElementSibling.textContent;
    const preview=()=>h.root.querySelector('[data-cms-preview]');
    const message='Enter a valid number of monthly hours or select Flexible Hours.';
    await h.click('new');
    h.fill('');
    assert.equal(toggle().checked,false);
    assert.equal(toggle().disabled,false);
    let scrolled;
    h.dom.window.HTMLElement.prototype.scrollIntoView=function(options){scrolled={field:this.name,options};};
    for(const value of ['', '0', '-1', 'several', '1e400']) {
      h.input('data.hours',value);
      save();
      assert.equal(error(),message,value);
      await h.click('publish');
      assert.equal(error(),message,value);
      assert.equal(hours().getAttribute('aria-invalid'),'true');
      assert.equal(h.dom.window.document.activeElement,hours());
      assert.deepEqual(scrolled,{field:'data.hours',options:{block:'center'}});
    }
    assert.equal(h.calls.filter(call=>['jobs_cms_save','jobs_cms_transition'].includes(call.name)).length,0);

    h.input('data.hours','60.5');
    assert.equal(error(),'');
    assert.equal(hours().hasAttribute('aria-invalid'),false);
    save();
    await until(async()=>Boolean(await h.one("select id from public.jobs_cms_entries where kind='vacancy'")),'Save a fixed-hours draft');
    const draft=await h.one("select id,data,version from public.jobs_cms_entries where kind='vacancy'");
    assert.equal(draft.data.hours,60.5);
    await until(()=>!hours().disabled,'Finish saving the fixed-hours draft');
    await h.click('close');
    await h.click('edit');
    assert.equal(hours().value,'60.5');
    assert.equal(toggle().disabled,false);
    toggle().click();
    assert.equal(toggle().checked,true);
    assert.equal(hours().disabled,true);
    assert.equal(hours().value,'');
    assert.match(preview().querySelector('article[lang="vi"]').textContent,/Giờ làm việc linh hoạt/);
    assert.match(preview().querySelector('article[lang="en"]').textContent,/Flexible Hours/);
    save();
    await until(async()=>(await h.one('select version from public.jobs_cms_entries where id=$1',[draft.id])).version>draft.version,'Save the flexible-hours edit');
    const flexible=await h.one('select data from public.jobs_cms_entries where id=$1',[draft.id]);
    assert.equal(flexible.data.flexible_hours,true);
    assert.equal(flexible.data.hours,null);
    await until(()=>!toggle().disabled,'Finish saving the flexible-hours draft');
    await h.click('close');
    await h.click('edit');
    assert.equal(toggle().checked,true);
    assert.equal(hours().disabled,true);
    toggle().click();
    assert.equal(toggle().checked,false);
    assert.equal(hours().disabled,false);
    assert.doesNotMatch(preview().textContent,/Flexible Hours/);
    const transitions=h.calls.filter(call=>call.name==='jobs_cms_transition').length;
    await h.click('publish');
    assert.equal(error(),message);
    assert.equal(h.calls.filter(call=>call.name==='jobs_cms_transition').length,transitions);
    toggle().click();
    assert.equal(error(),'');
    assert.equal(hours().hasAttribute('aria-invalid'),false);
    await h.click('publish');
    await until(async()=>Boolean(await h.one('select id from public.jobs_public_content where id=$1',[draft.id])),'Publish the flexible vacancy');
    await h.as(false);
    const live=await h.one('select * from public.jobs_public_content where id=$1',[draft.id]);
    assert.equal(live.data.flexible_hours,true);
    assert.equal(live.data.hours,null);
    assert.equal(vacancyCard(live,0,[live]).flexibleHours,true);
    assert.equal(vacancyCard(live,0,[live]).hours,null);
  }finally{await h.close();}
});

test('Vacancy RPCs reject invalid hours and normalize flexible hours in drafts, revisions and published data',async()=>{
  const h=await setup({legacy:true,legacySchedule:{}});
  const save=(record,version=null)=>h.one('select * from public.jobs_cms_save($1,$2)',[record,version]);
  const publish=record=>h.one("select * from public.jobs_cms_transition($1,'published',$2)",[record.id,record.version]);
  const invalidHours=error=>error.code==='23514'&&JSON.parse(error.detail).issues.some(issue=>issue.code==='cms-hours-invalid'&&issue.field==='data.hours');
  const input={...emptyEntry('vacancy'),slug:'rpc-teacher',title_en:'RPC teacher',body_en:'Teach English.',
    data:{employer_name_en:'Independent School',category_slug:'public',location_slug:'hanoi',contact_email:'recruiter@example.test',closes_on:'2099-12-31'}};
  try {
    await assert.rejects(()=>publish(h.original),invalidHours);
    assert.equal((await h.one('select version from public.jobs_public_content where id=$1',[h.original.id])).version,h.original.version);
    // Simulate a draft left by the old editor with Flexible Hours and zero.
    await h.pg.exec('reset role');
    await h.pg.query("update public.jobs_cms_entries set data=data || $2::jsonb where id=$1",[h.original.id,{hours:0,flexible_hours:true}]);
    await h.as(true);
    const republished=await publish(h.original);
    assert.equal(republished.data.hours,null);
    assert.equal((await h.one('select data from public.jobs_public_content where id=$1',[republished.id])).data.hours,null);
    for(const hours of [undefined, null, '', 0, -1, 'many', 'Infinity', '1e400', '0x20', true, [40]]) {
      const record={...input,data:{...input.data,hours,flexible_hours:false}};
      assert.ok(validateEntry(record,h.collections[0]).some(issue=>issue.code==='cms-hours-invalid'));
      await assert.rejects(()=>save(record),invalidHours);
    }
    const fixed=await save({...input,data:{...input.data,hours:'75.25'}});
    assert.equal(fixed.data.hours,75.25);
    await assert.rejects(()=>save({...fixed,data:{...fixed.data,hours:0}},fixed.version),invalidHours);
    const flexible=await save({...fixed,data:{...fixed.data,flexible_hours:true,hours:75.25}},fixed.version);
    assert.equal(flexible.data.hours,null);
    const live=await publish(flexible);
    assert.equal(live.data.hours,null);
    assert.deepEqual((await h.one('select data from public.jobs_public_content where id=$1',[live.id])).data,live.data);
    assert.deepEqual((await h.one('select snapshot from public.jobs_cms_revisions where entry_id=$1 and version=$2',[live.id,live.version])).snapshot.data,live.data);
  }finally{await h.close();}
});

test('end-to-end: editing a published vacancy preserves its public snapshot until a single republish',async()=>{
  const h=await setup();try {
    await h.click('new');h.fill();await h.click('publish');
    await until(async()=>(await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n===1,h.root.querySelector('dialog').textContent);
    const before=await h.one("select * from public.jobs_public_content where kind='vacancy'");
    await until(()=>h.dom.window.document.querySelector('[data-cms-success]')?.isConnected,'Publication should close the editor and show confirmation');
    assert.equal(h.root.querySelector('.cms-dialog').open,false);assert.equal(h.controller.isDirty(),false);
    h.dom.window.document.querySelector('[data-success-close]').click();await settle();
    await h.click('edit');
    h.input('title_en','Updated teacher title');h.input('body_en','Updated English teaching details.');
    assert.equal((await h.one('select title_en from public.jobs_public_content where id=$1',[before.id])).title_en,'One action teacher');
    await h.click('publish');
    await until(async()=>(await h.one('select title_en from public.jobs_public_content where id=$1',[before.id])).title_en==='Updated teacher title',h.root.querySelector('dialog').textContent);
    const live=await h.one('select * from public.jobs_public_content where id=$1',[before.id]);
    assert.equal(live.slug,before.slug);assert.equal(live.id,before.id);assert.equal(live.body_en,'Updated English teaching details.');
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,1);
  }finally{await h.close();}
});

test('featured image migration works without the optional staff eligibility migration',async()=>{
  const h=await setup({staffEligibility:false});
  const uploader='41000000-0000-4000-8000-000000000002';
  try {
    const dependency=await h.one("select to_regprocedure('jobs_private.staff_identity_eligible(uuid)') as helper");
    assert.equal(dependency.helper,null);
    await h.pg.exec('reset role');
    await h.pg.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[uploader,'vacancy-editor@example.test']);
    await h.pg.query("insert into jobs_private.staff_members(user_id,role) values($1,'editor')",[uploader]);
    await h.as(true,uploader);
    const draft=await h.one('select * from public.jobs_cms_save($1,null)',[
      {...emptyEntry('vacancy'),slug:'image-migration-fixture',title_en:'Test vacancy',data:{hours:60}},
    ]);
    const {id}=await h.one("select public.jobs_vacancy_image_reserve($1,'image/png',128,32,32) as id",[draft.id]);
    const finalize='select public.jobs_vacancy_image_ready($1) as ready';
    await assert.rejects(()=>h.one(finalize,[id]),/permission denied/);
    await h.pg.exec("reset role;select set_config('request.jwt.claim.sub','',false)");

    async function ready() {
      await h.pg.exec('set role service_role');
      try {return (await h.one(finalize,[id])).ready;}
      finally {await h.pg.exec('reset role');}
    }
    assert.equal(await ready(),false,'the Storage object must exist');
    await h.pg.query("insert into storage.objects(bucket_id,name) values('jobs-vacancy-images',$1)",[id]);

    for (const [column,blocked,eligible] of [
      ['email_confirmed_at','null','now()'],
      ['deleted_at','now()','null'],
      ['is_anonymous','true','false'],
      ['banned_until',"now()+interval '1 day'",'null'],
    ]) {
      await h.pg.query(`update auth.users set ${column}=${blocked} where id=$1`,[uploader]);
      assert.equal(await ready(),false,`${column} blocks finalization`);
      await h.pg.query(`update auth.users set ${column}=${eligible} where id=$1`,[uploader]);
    }
    await h.pg.query('update jobs_private.staff_members set active=false where user_id=$1',[uploader]);
    assert.equal(await ready(),false,'an inactive staff membership blocks finalization');
    await h.pg.query("update jobs_private.staff_members set active=true,role='recruiter' where user_id=$1",[uploader]);
    assert.equal(await ready(),false,'a recruiter cannot finalize a CMS image');
    await h.pg.query("update jobs_private.staff_members set role='editor' where user_id=$1",[uploader]);
    assert.equal(await ready(),true);
    await h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='r2',bucket='jobs-vacancy-images-r2'");
    await h.as(true,uploader);
    const {asset}=await h.one("select public.jobs_vacancy_image_reserve_managed($1,'image/png',128,32,32) asset",[draft.id]);
    assert.equal(asset.provider,'r2');assert.equal(asset.key,asset.id);
    const finalizeManaged='select public.jobs_vacancy_image_ready_managed($1,$2,$3,$4,$5,$6,$7,$8,$9) ready';
    const proof=[asset.id,asset.provider,asset.bucket,asset.key,'image/png',128,null,null,'opaque-etag'];
    await assert.rejects(()=>h.one(finalizeManaged,proof),/permission denied/);
    await assert.rejects(()=>h.one("select jobs_private.reserve_vacancy_image_for_storage($1,'image/png',128,32,32,'r2','other-bucket')",[draft.id]),/permission denied/);
    await h.pg.exec("reset role;select set_config('request.jwt.claim.sub','',false)");
    const managedReady=async(args=proof)=>{
      await h.pg.exec('set role service_role');
      try{return (await h.one(finalizeManaged,args)).ready;}finally{await h.pg.exec('reset role');}
    };
    for(const [index,value] of [[1,'supabase'],[2,'other-bucket'],[3,id],[4,'image/webp'],[5,129],[8,null]]){
      const altered=[...proof];altered[index]=value;
      assert.equal(await managedReady(altered),false,'the provider, locator, metadata and R2 evidence must match');
    }
    await h.pg.query("update jobs_private.staff_members set active=false where user_id=$1",[uploader]);
    assert.equal(await managedReady(),false,'a revoked editor cannot finalize an R2 reservation');
    await h.pg.query("update jobs_private.staff_members set active=true where user_id=$1",[uploader]);
    assert.equal(await managedReady(),true);
    await h.as(true,uploader);
    assert.equal((await h.one('select public.jobs_vacancy_image_preview_reference($1) asset',[asset.id])).asset.etag,'opaque-etag');
    assert.equal((await h.one('select jobs_private.can_preview_vacancy_image($1) allowed',[asset.id])).allowed,false,'legacy Supabase preview policy excludes R2 references');
  }finally {await h.close();}
});

test('featured vacancy image survives drafts, replacement, archive, republication and removal',async()=>{
  const bucket='jobs-vacancy-images', r2Bucket='jobs-vacancy-images-r2', origin='https://supabase.example.test';
  const signedSeconds=[];
  const supabaseFiles=new Map(), r2Files=new Map(), failRemoval=new Set(), progressSeen=[];
  let interruptFirstUpload=true;
  let h;
  const system=async(role, operation)=>{
    await h.pg.exec('reset role');
    if(role) await h.pg.exec('set role '+role);
    try {return await operation();} finally {await h.as(true);}
  };
  function fixtureAdapter(provider, files) {
    return {
      async upload(ref,body,options){
        assert.equal(ref.provider,provider);
        if(files.has(ref.key))throw new StorageOperationError('conflict');
        const id=provider==='supabase' ? (await system('',()=>h.one('insert into storage.objects(bucket_id,name) values($1,$2) returning id',[bucket,ref.key]))).id : null;
        const etag=`"${provider}-${ref.key}"`;
        files.set(ref.key,{body,id,etag,contentType:options.contentType});
        return provider==='supabase'?{ref,id}:{ref,etag};
      },
      async stat(ref){
        assert.equal(ref.provider,provider);
        const item=files.get(ref.key);
        if(!item)throw new StorageOperationError('not_found');
        return {ref,sizeBytes:item.body.length,contentType:item.contentType,id:item.id,version:null,etag:item.etag};
      },
      async download(ref){
        assert.equal(ref.provider,provider);
        const item=files.get(ref.key);
        if(!item)throw new StorageOperationError('not_found');
        return new Response(item.body).body;
      },
      async signDownload(ref,options){
        signedSeconds.push(options.expiresInSeconds);
        if(!files.has(ref.key))throw new StorageOperationError('not_found');
        return `${origin}/${provider}/${ref.key}`;
      },
      async remove(ref){
        assert.equal(ref.provider,provider);
        if(failRemoval.delete(ref.key))throw new StorageOperationError('provider_error');
        const acknowledged=files.delete(ref.key);
        if(provider==='supabase')await system('',()=>h.pg.query('delete from storage.objects where bucket_id=$1 and name=$2',[bucket,ref.key]));
        return {ref,acknowledged};
      },
    };
  }
  const storage=createStorage({adapters:{supabase:fixtureAdapter('supabase',supabaseFiles),r2:fixtureAdapter('r2',r2Files)},buckets:[
    {provider:'supabase',bucket,publicRead:false},{provider:'r2',bucket:r2Bucket,publicRead:false},
  ]});
  const handler=vacancyImageHandler({
    url:origin,publishableKey:'test-publishable',serviceKey:'test-server',cleanupKey:'test-cleanup',
    storage,previewStorage:authorization=>{assert.equal(authorization,'Bearer test-staff');return storage;},
    async fetcher(url,options){
      const name=url.split('/').pop(), args=options.body&&typeof options.body==='string'?JSON.parse(options.body):{};
      if(name==='jobs_capabilities'){
        assert.equal(options.headers.authorization,'Bearer test-staff');
        const {result}=await h.one('select public.jobs_capabilities() as result');
        return Response.json(result);
      }
      if(name==='jobs_vacancy_image_reserve_managed'){
        assert.equal(options.headers.authorization,'Bearer test-staff');
        const result=await h.one('select public.jobs_vacancy_image_reserve_managed($1,$2,$3,$4,$5) as result',Object.values(args));
        return Response.json(result.result);
      }
      if(name==='jobs_vacancy_image_preview_reference'){
        assert.equal(options.headers.authorization,'Bearer test-staff');
        return Response.json((await h.one('select public.jobs_vacancy_image_preview_reference($1) as result',[args.p_image_id])).result);
      }
      if(name==='jobs_vacancy_image_forget_managed'){
        assert.equal(options.headers.authorization,'Bearer test-staff');
        try {
          const result=await h.one('select public.jobs_vacancy_image_forget_managed($1) as result',[args.p_image_id]);
          return Response.json(result.result);
        } catch (error) {
          const message=String(error.message||'');
          return Response.json({message:message.includes('vacancy_image_in_use')?'jobs.vacancy_image_in_use':'jobs.vacancy_image_invalid'},{status:400});
        }
      }
      if(name==='jobs_vacancy_image_claim_detached'){
        assert.equal(options.headers.authorization,'Bearer test-staff');
        const result=await h.one("select coalesce(jsonb_agg(item),'[]'::jsonb) result from public.jobs_vacancy_image_claim_detached($1,$2) item",[args.p_vacancy_id,args.p_preferred_ids]);
        return Response.json(result.result);
      }
      assert.equal(options.headers.authorization,'Bearer test-server');
      if(url.includes('/rpc/')) {
        const query={
          jobs_vacancy_image_ready_managed:'select public.jobs_vacancy_image_ready_managed($1,$2,$3,$4,$5,$6,$7,$8,$9) as result',
          jobs_vacancy_image_published_reference:'select public.jobs_vacancy_image_published_reference($1) as result',
          jobs_vacancy_image_cleanup_claim_managed:"select coalesce(jsonb_agg(item),'[]'::jsonb) result from public.jobs_vacancy_image_cleanup_claim_managed() item",
          jobs_vacancy_image_cleanup_allowed:'select public.jobs_vacancy_image_cleanup_allowed($1,$2) as result',
          jobs_vacancy_image_cleanup_finish_managed:'select public.jobs_vacancy_image_cleanup_finish_managed($1,$2,$3,$4,$5) as result',
          jobs_vacancy_image_cleanup_retry_managed:'select public.jobs_vacancy_image_cleanup_retry_managed($1,$2) as result',
        }[name];
        assert.ok(query,name);
        const {result}=await system('service_role',()=>h.one(query,Object.values(args)));
        return Response.json(result ?? null);
      }
      throw Error('Unexpected transport '+url);
    },
  });
  const call=(query,options)=>handler(new Request(origin+'/functions/v1/jobs-vacancy-image?'+query,options));
  const send=(id,file)=>call('vacancy='+id,{method:'POST',body:file,headers:{authorization:'Bearer test-staff','content-type':file.type}});
  const settlePhotos=async(id,imageIds=[])=>{
    const result=await call('settle='+id,{method:'POST',headers:{authorization:'Bearer test-staff','content-type':'application/json'},body:JSON.stringify({imageIds})});
    if(!result.ok)throw new Error('settle failed');
    return result.json();
  };
  h=await setup({protectedAdmin:true,settleVacancyPhotos:settlePhotos,mountVacancyImage:(root,options)=>mountVacancyImageEditor(root,{
    ...options,preview:async id=>origin+'/'+id,
    async upload(id,file,reportProgress){
      if(interruptFirstUpload){
        interruptFirstUpload=false;
        assert.ok(id,'a vacancy ID is assigned before the first upload');
        throw new Error('Interrupted first upload');
      }
      reportProgress(.5);progressSeen.push(root.querySelector('progress').value);
      const result=await send(id,file);
      assert.equal(result.status,201);
      return result.json();
    },
    async removed(id){return (await h.pg.query('select * from public.jobs_vacancy_removed_images_managed($1)',[id])).rows;},
    async forget(id){
      const result=await call('forget='+id,{method:'POST',headers:{authorization:'Bearer test-staff'}});
      const body=await result.json().catch(()=>({}));
      if(!result.ok) throw new Error(`jobs.vacancy_image_${body.code||'delete_failed'}`);
      return body;
    },
  })});
  try {
    const win=h.root.ownerDocument.defaultView;
    win.URL.createObjectURL=()=> 'blob:test-selected-image';
    win.URL.revokeObjectURL=()=>{};
    const bytes=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
    const file=new File([bytes],'school.png',{type:'image/png'});
    const entry=()=>h.one("select * from public.jobs_cms_entries where kind='vacancy'");
    const published=async()=>{
      await h.as(false);
      try {return await h.one("select * from public.jobs_public_content where kind='vacancy'");}
      finally {await h.as(true);}
    };
    const photos=async()=>(await entry()).data.vacancy_images;
    const choose=text=>{
      const input=h.root.querySelector('[data-image-file]');
      Object.defineProperty(input,'files',{configurable:true,value:[file]});
      input.dispatchEvent(new win.Event('change',{bubbles:true}));
      assert.equal(h.root.querySelector('[data-image-preview]').getAttribute('src'),'blob:test-selected-image');
      const alt=h.root.querySelector('[data-image-alt="en"]');
      alt.value=text;
      alt.dispatchEvent(new win.Event('input',{bubbles:true}));
      assert.equal(h.root.querySelector('[data-image-preview]').alt,text);
      h.root.querySelector('[data-image-alt="vi"]').value='Lớp học';
    };
    const select=async text=>{
      choose(text);
      h.root.querySelector('[data-image-upload]').click();
      await until(async()=>(await photos())?.some(image=>image.alt_en===text),'vacancy image attached');
      await settle();
      return (await photos()).find(image=>image.alt_en===text).id;
    };
    await h.click('new');
    assert.equal(h.root.querySelector('[data-image-file]').multiple,true);
    assert.equal(h.root.querySelector('[data-image-upload]').disabled,true);
    h.fill();
    choose('First classroom');
    h.root.querySelector('[data-image-upload]').click();
    await until(async()=>Boolean(await entry()) && !h.root.querySelector('[data-image-upload]').disabled,'new draft saved and interrupted upload can be retried');
    const originalDraft=await entry();
    assert.equal(originalDraft.status,'draft');
    assert.equal(h.root.querySelector('[data-image-alt="en"]').value,'First classroom');
    h.root.querySelector('[data-image-upload]').click();
    await until(async()=>(await photos())?.some(image=>image.alt_en==='First classroom'),'vacancy image attached after retry');
    await settle();
    assert.equal((await entry()).id,originalDraft.id);
    assert.equal((await h.one("select count(*)::int count from public.jobs_cms_entries where kind='vacancy'")).count,1);
    const first=(await photos()).find(image=>image.alt_en==='First classroom').id;
    assert.equal((await entry()).data.vacancy_image,undefined);
    assert.equal((await photos())[0].cover,true);
    assert.equal(await published(),undefined);
    assert.equal((await call('image='+first)).status,404,'draft image is private');
    assert.equal((await call('preview='+first,{method:'POST'})).status,401);
    assert.equal((await (await call('preview='+first,{method:'POST',headers:{authorization:'Bearer test-staff'}})).json()).url,`${origin}/supabase/${first}`);
    await h.click('publish');
    await until(async()=>Boolean(await published()),'vacancy published');
    await settle();
    const card=vacancyCard(await published(),0,[],'vi');
    assert.match(card.image.url,new RegExp(first+'$'));
    assert.equal(card.image.alt[1],'Lớp học');
    assert.equal(card.images.length,1);
    const delivered=await call('image='+first);
    assert.equal(delivered.status,200);
    assert.equal(delivered.headers.get('content-type'),'image/webp');
    const stored=new Uint8Array(await delivered.arrayBuffer());
    assert.deepEqual(inspectImage(stored,'image/webp'),{width:32,height:32});
    assert.equal((await call('image='+first,{headers:{'if-none-match':delivered.headers.get('etag')}})).status,304);
    await h.click('edit');
    await system('',()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='r2',bucket=$1 where singleton",[r2Bucket]));
    const second=await select('Second classroom');
    assert.notEqual(first,second);
    assert.deepEqual((await photos()).map(image=>image.id),[first,second]);
    assert.equal((await published()).data.vacancy_images[0].id,first,'live snapshot keeps the published gallery');
    assert.equal((await call('image='+second)).status,404,'a draft photo is not public');
    assert.equal((await (await call('preview='+second,{method:'POST',headers:{authorization:'Bearer test-staff'}})).json()).url,`${origin}/r2/${second}`);
    assert.equal((await system('',()=>h.one('select storage_provider from jobs_private.vacancy_images where id=$1',[second]))).storage_provider,'r2');
    assert.equal((await system('',()=>h.one('select storage_provider from jobs_private.vacancy_images where id=$1',[first]))).storage_provider,'supabase');
    assert.equal((await system('',()=>h.one('select count(*)::int n from storage.objects where name=$1',[second]))).n,0,'R2 readiness uses its verified object and creates no synthetic Supabase row');
    await assert.rejects(()=>system('',()=>h.pg.query("update jobs_private.vacancy_images set storage_provider='supabase',storage_bucket=$2 where id=$1",[second,bucket])),/locator_immutable/);
    await until(()=>h.root.querySelectorAll('[data-image-cover]').length===2,'both photos shown');
    h.root.querySelectorAll('[data-image-cover]')[1].click();
    await until(async()=>(await photos()).find(image=>image.cover).id===second,'cover photo changed');
    await settle();
    assert.equal((await published()).data.vacancy_images[0].id,first);
    await h.click('archive');
    await until(async()=>!await published(),'vacancy unpublished');
    await settle();
    assert.equal((await call('image='+first,{headers:{'if-none-match':delivered.headers.get('etag')}})).status,404);
    assert.deepEqual((await photos()).map(image=>image.id),[first,second]);
    await h.click('publish');
    await until(async()=>Boolean(await published()),'vacancy republished');
    await settle();
    const gallery=vacancyCard(await published(),0,[],'vi');
    assert.deepEqual(gallery.images.map(image=>image.id),[second,first]);
    assert.equal(gallery.image.id,second);
    const linked=await call('image='+second);
    assert.equal(linked.status,302,'an R2 photo is fetched from R2, not through the function');
    assert.equal(linked.headers.get('location'),`${origin}/r2/${second}`);
    assert.deepEqual([...new Set(signedSeconds.slice(0,-1))],[120],'staff previews keep their two-minute links');
    assert.equal(signedSeconds.at(-1),600,'a visitor gets a ten-minute link');
    assert.equal((await call('image='+first)).status,200);
    const secondHead=await call('image='+second,{method:'HEAD'});
    assert.equal(secondHead.status,200);assert.equal(secondHead.headers.get('content-type'),'image/webp');
    assert.equal(Number(secondHead.headers.get('content-length')),r2Files.get(second).body.length);
    assert.equal((await secondHead.arrayBuffer()).byteLength,0);
    assert.equal((await system('service_role',()=>h.one('select public.jobs_vacancy_image_published_mime($1) mime',[second]))).mime,null,'legacy public handlers cannot resolve R2 as Supabase');
    const priorPublication=await published();
    const editorId='41000000-0000-4000-8000-000000000097';
    await system('',async()=>{
      await h.pg.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[editorId,'photo-editor@example.test']);
      await h.pg.query("insert into jobs_private.staff_members(user_id,role) values($1,'editor')",[editorId]);
    });
    const beforeDelete=await entry();
    await h.as(true,editorId);
    await assert.rejects(()=>h.one('select * from public.jobs_cms_save_delete_vacancy_photos($1,$2,$3)',[
      {...beforeDelete,data:{...beforeDelete.data,vacancy_images:beforeDelete.data.vacancy_images.filter(image=>image.id!==first)}},beforeDelete.version,[first],
    ]),/publisher_required/);
    await h.as(true);
    assert.equal(supabaseFiles.has(first),true);
    assert.ok((await entry()).data.vacancy_images.some(image=>image.id===first));
    await h.click('edit');
    h.root.querySelector(`[data-saved-image="${first}"] [data-image-remove]`).click();
    await until(async()=>(await photos()).length===1&&(await photos())[0].id===second,'one photo removed');
    await until(()=>!supabaseFiles.has(first),'removed Supabase photo is physically deleted');
    await settle();
    assert.equal((await published()).data.vacancy_images.length,1,'publisher deletion updates only the live gallery');
    assert.equal((await published()).data.vacancy_images[0].id,second);
    assert.equal((await published()).title_en,priorPublication.title_en);
    assert.equal((await published()).version,priorPublication.version);
    assert.equal(h.root.querySelector('[data-image-restore]'),null);
    await h.click('publish');
    await until(async()=>(await published()).data.vacancy_images?.length===1,'public gallery updated');
    await settle();
    assert.equal((await call('image='+first)).status,404);
    assert.equal((await call('image='+second)).status,302);
    await system('',()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='supabase',bucket=$1 where singleton",[bucket]));
    assert.equal((await call('image='+second)).status,302,'rollback of new uploads preserves existing published R2 images');
    await system('',()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='r2',bucket=$1 where singleton",[r2Bucket]));
    assert.deepEqual(progressSeen,[.5,.5]);

    const saved=await entry();
    await assert.rejects(()=>h.one('select public.jobs_vacancy_image_ready($1)',[first]),/permission/);
    await assert.rejects(()=>h.pg.query('insert into storage.objects(bucket_id,name) values($1,$2)',[bucket,'arbitrary']),/policy/);
    await assert.rejects(()=>h.one('select * from public.jobs_cms_save($1,$2)',[
      {...saved,data:{...saved.data,vacancy_images:null,vacancy_image:{id:second,width:1,height:1,alt_en:'Forged dimensions',alt_vi:''}}},saved.version,
    ]),/vacancy_image_invalid/);
    await assert.rejects(()=>h.one('select * from public.jobs_cms_save($1,0)',[
      {...emptyEntry('vacancy'),slug:'another-draft',title_en:'Another vacancy',data:{hours:60,vacancy_image:{
        id:second,width:32,height:32,alt_en:'Image from another vacancy',alt_vi:'',
      }}},
    ]),/vacancy_image_invalid/);
    const abandoned=await (await send(saved.id,file)).json();
    await system('',()=>h.pg.query("update jobs_private.vacancy_images set created_at=now()-interval '2 days'"));
    assert.deepEqual((await system('service_role',()=>h.pg.query('select * from public.jobs_vacancy_image_cleanup_claim()'))).rows,[],'legacy cleanup cannot claim the abandoned R2 image');
    assert.equal((await call('cleanup=1',{method:'POST'})).status,403);
    assert.deepEqual(await (await call('cleanup=1',{method:'POST',headers:{'x-jobs-cleanup-key':'test-cleanup'}})).json(),{processed:1});
    assert.equal(r2Files.has(abandoned.id),false);
    assert.equal(supabaseFiles.has(first),false);
    assert.equal(r2Files.has(second),true);
    assert.equal(await system('',()=>h.one('select id from jobs_private.vacancy_images where id=$1',[first])),undefined);
    assert.equal((await system('',()=>h.one('select kind from jobs_private.vacancy_image_removals where id=$1',[first]))).kind,'forget');

    const legacy=await h.one('select * from public.jobs_cms_save($1,0)',[
      {...emptyEntry('vacancy'),slug:'legacy-photo',title_en:'Legacy photo',data:{hours:60}},
    ]);
    const legacyUpload=await (await send(legacy.id,file)).json();
    await h.one('select * from public.jobs_cms_save($1,$2)',[{
      ...legacy,data:{...legacy.data,vacancy_image:{...legacyUpload,alt_en:'Legacy room',alt_vi:'Phòng cũ'}},
    },legacy.version]);
    const legacyStored=await h.one('select * from public.jobs_cms_entries where id=$1',[legacy.id]);
    assert.equal(legacyStored.data.vacancy_image,undefined);
    assert.equal(legacyStored.data.vacancy_images[0].id,legacyUpload.id);
    assert.equal(legacyStored.data.vacancy_images[0].cover,true);
    assert.equal(legacyStored.data.vacancy_images[0].alt_en,'Legacy room');
    await h.one('select * from public.jobs_cms_save($1,$2)',[
      {...legacyStored,data:{...legacyStored.data,vacancy_images:[]}},legacyStored.version,
    ]);
    const removedLegacy=await h.one('select * from public.jobs_cms_entries where id=$1',[legacy.id]);
    assert.equal(removedLegacy.data.vacancy_images,undefined);

    await assert.rejects(()=>h.one('select public.jobs_vacancy_image_forget($1)',[legacyUpload.id]),/vacancy_image_invalid/);
    await assert.rejects(()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='supabase' where singleton"),/permission denied/);
    const ordinaryEditor='41000000-0000-4000-8000-000000000099';
    await system('',async()=>{
      await h.pg.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[ordinaryEditor,'editor@example.test']);
      await h.pg.query("insert into jobs_private.staff_members(user_id,role) values($1,'editor')",[ordinaryEditor]);
    });
    await h.as(true,ordinaryEditor);
    await assert.rejects(()=>h.one('select public.jobs_vacancy_image_forget_managed($1)',[legacyUpload.id]),error=>error.code==='42501');
    await assert.rejects(()=>h.one('select public.jobs_vacancy_image_cleanup_claim_managed()'),/permission denied/);
    await h.as(true);

    failRemoval.add(legacyUpload.id);
    const forgetR2=()=>call('forget='+legacyUpload.id,{method:'POST',headers:{authorization:'Bearer test-staff'}});
    assert.equal((await forgetR2()).status,502);
    assert.equal(r2Files.has(legacyUpload.id),true);
    const pending=await system('',()=>h.one('select state,delete_token,delete_kind from jobs_private.vacancy_images where id=$1',[legacyUpload.id]));
    assert.equal(pending.state,'discarding');assert.equal(pending.delete_kind,'forget');
    assert.equal((await h.one('select deleting from public.jobs_vacancy_removed_images_managed($1) where id=$2',[legacy.id,legacyUpload.id])).deleting,true);
    assert.equal((await call('preview='+legacyUpload.id,{method:'POST',headers:{authorization:'Bearer test-staff'}})).status,404);
    await assert.rejects(()=>h.one('select * from public.jobs_cms_save($1,$2)',[{
      ...removedLegacy,data:{...removedLegacy.data,vacancy_images:legacyStored.data.vacancy_images},
    },removedLegacy.version]),/vacancy_image_invalid/);
    await system('service_role',()=>h.one('select public.jobs_vacancy_image_cleanup_finish($1)',[[legacyUpload.id]]));
    assert.ok(await system('',()=>h.one('select id from jobs_private.vacancy_images where id=$1',[legacyUpload.id])),'legacy settlement cannot delete an R2 reservation');
    assert.equal((await system('service_role',()=>h.one('select public.jobs_vacancy_image_cleanup_finish_managed($1,$2,$3,$4,$5) result',[
      legacyUpload.id,pending.delete_token,'supabase',bucket,legacyUpload.id,
    ]))).result,false,'the finish receipt must match the provider');
    assert.equal((await forgetR2()).status,200);
    assert.equal(r2Files.has(legacyUpload.id),false);
    assert.equal(await system('',()=>h.one('select id from jobs_private.vacancy_images where id=$1',[legacyUpload.id])),undefined);

    // Roll back new upload selection while the retained R2 image remains previewable.
    await system('',()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='supabase',bucket=$1 where singleton",[bucket]));
    assert.equal((await (await call('preview='+second,{method:'POST',headers:{authorization:'Bearer test-staff'}})).json()).url,`${origin}/r2/${second}`);

    const current=await h.one('select * from public.jobs_cms_entries where id=$1',[saved.id]);
    const batch=[];
    for(let n=0;n<9;n+=1)batch.push(await (await send(current.id,file)).json());
    assert.equal(supabaseFiles.has(batch[0].id),true);
    const items=batch.map((image,index)=>({...image,alt_en:'Room',alt_vi:'Phòng',cover:index===0}));
    await assert.rejects(()=>h.one('select * from public.jobs_cms_save($1,$2)',[
      {...current,data:{...current.data,vacancy_images:items}},current.version,
    ]),/vacancy_image_gallery_full/);
    await h.one('select * from public.jobs_cms_save($1,$2)',[
      {...current,data:{...current.data,vacancy_images:items.slice(0,8)}},current.version,
    ]);
    const eight=await h.one('select data from public.jobs_cms_entries where id=$1',[current.id]);
    assert.equal(eight.data.vacancy_images.length,8);
    assert.equal(eight.data.vacancy_images.filter(image=>image.cover).length,1);
    const revision=await h.one(`select id,snapshot from public.jobs_cms_revisions where entry_id=$1
      and exists(select 1 from jsonb_array_elements(coalesce(snapshot->'data'->'vacancy_images','[]'::jsonb)) item where item->>'id'=$2)
      and exists(select 1 from jsonb_array_elements(coalesce(snapshot->'data'->'vacancy_images','[]'::jsonb)) item where item->>'id'=$3)
      order by version desc limit 1`,[saved.id,first,second]);
    assert.match(JSON.stringify(revision.snapshot),new RegExp(first));
    const latest=await h.one('select version from public.jobs_cms_entries where id=$1',[saved.id]);
    await h.one('select * from public.jobs_cms_restore($1,$2,$3)',[saved.id,revision.id,latest.version]);
    const skipped=await h.one('select data from public.jobs_cms_entries where id=$1',[saved.id]);
    assert.equal(skipped.data.vacancy_images.some(image=>image.id===first),false);
    assert.equal(skipped.data.vacancy_images.some(image=>image.id===second),true);
    assert.equal(skipped.data.vacancy_images.filter(image=>image.cover).length,1);
    const deletionDraft=await h.one('select * from public.jobs_cms_entries where id=$1',[saved.id]);
    await h.one('select * from public.jobs_cms_save_delete_vacancy_photos($1,$2,$3)',[
      {...deletionDraft,data:{...deletionDraft.data,vacancy_images:[]}},deletionDraft.version,[second],
    ]);
    await settlePhotos(saved.id,[second]);
    assert.equal(r2Files.has(second),false,'ordinary photo removal deletes the R2 object');
    assert.equal(await system('',()=>h.one('select id from jobs_private.vacancy_images where id=$1',[second])),undefined);
  }finally {await h.close();}
});

test('end-to-end: old published vacancies survive migration and remain editable with preserved legacy values',async()=>{
  const h=await setup({legacy:true});try {
    const original=await h.one('select * from public.jobs_public_content where id=$1',[h.original.id]);
    assert.deepEqual(original.data,h.original.data,'Migration must not rewrite the old published snapshot');
    await h.click('edit');h.input('title_en','Edited legacy teaching vacancy');h.input('data.employer_name_en','Legacy School');
    // Legacy values remain stored until an editor deliberately chooses a replacement.
    assert.equal(h.root.querySelector('[name="data.category_slug"]').value,'legacy-category');
    assert.equal(h.root.querySelector('[name="data.location_slug"]').value,'legacy-location');
    h.root.querySelector('form').dispatchEvent(new h.dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    await until(async()=>(await h.one('select title_en from public.jobs_cms_entries where id=$1',[h.original.id])).title_en==='Edited legacy teaching vacancy',h.root.querySelector('dialog').textContent);
    assert.deepEqual((await h.one('select data from public.jobs_public_content where id=$1',[h.original.id])).data,original.data,'Saving an edit must preserve the live snapshot');
    await until(()=>h.root.querySelector('[data-action="publish"]')?.disabled===false,'Legacy publication action should be available');
    await h.click('publish');
    await until(async()=>(await h.one('select title_en from public.jobs_public_content where id=$1',[h.original.id])).title_en==='Edited legacy teaching vacancy',h.root.querySelector('dialog').textContent);
    const live=await h.one('select * from public.jobs_public_content where id=$1',[h.original.id]);
    assert.equal(live.slug,'legacy-teacher');assert.equal(live.data.employer_name_en,'Legacy School');
    assert.equal(live.data.category_slug,'legacy-category');assert.equal(live.data.location_slug,'legacy-location');
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,1);
  }finally{await h.close();}
});

test('end-to-end: server field errors retain the saved draft identity and retry publishes without duplicates',async()=>{
  let failOnce=true;
  const issue={code:'cms-field-required',field:'data.employer_name_en',params:{field:'Employer name (English)'},severity:'critical'};
  const h=await setup({failPublication(name,args){
    if(failOnce&&name==='jobs_cms_transition'&&args.p_status==='published') {
      failOnce=false;
      return {code:'23514',message:'jobs.publication_invalid',details:JSON.stringify({issues:[issue]})};
    }
  }});
  try {
    await h.click('new');h.fill();await h.click('publish');
    await until(()=>h.root.querySelector('[name="data.employer_name_en"]')?.getAttribute('aria-invalid')==='true',h.root.querySelector('dialog').textContent);
    assert.equal(h.dom.window.document.activeElement.name,'data.employer_name_en');
    assert.ok(h.root.querySelector('[data-error-for="data.employer_name_en"]').textContent.trim());
    assert.equal(h.root.querySelector('[name="body_en"]').value,'Teach English.');
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,1);
    const draft=await h.one("select * from public.jobs_cms_entries where kind='vacancy'");
    h.controller.setLanguage('vi');
    assert.equal(h.root.querySelector('[name="data.employer_name_en"]').getAttribute('aria-invalid'),'true');
    h.input('data.employer_name_en','Independent School corrected');await h.click('publish');
    await until(async()=>(await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n===1,h.root.querySelector('dialog').textContent);
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,1,'Retry must reuse the saved draft');
    const live=await h.one("select * from public.jobs_public_content where kind='vacancy'");
    assert.equal(live.id,draft.id);assert.equal(live.data.employer_name_en,'Independent School corrected');
  }finally{await h.close();}
});


test('end-to-end: delayed legacy preparation cannot replace a newer draft after a collection switch',async()=>{
  let finishLegacy,started=false;
  const delayed=new Promise(resolve=>{finishLegacy=resolve;});
  const h=await setup({legacy:true,prepare:async(record,defaultPrepare)=>{
    if(record.id&&record.kind==='vacancy'){started=true;await delayed;}
    return defaultPrepare(record);
  }});
  try {
    await h.click('edit');assert.equal(started,true,'Legacy preparation should be pending');
    const guides=h.root.querySelector('[data-action="collection"][data-kind="guide"]');assert.ok(guides);guides.click();await settle();
    await h.click('new');h.input('title_en','A new guide draft must stay selected');h.input('body_en','Current guide details.');
    finishLegacy();await settle();
    assert.equal(h.root.querySelector('[data-action="collection"][data-kind="guide"]').getAttribute('aria-pressed'),'true');
    assert.equal(h.root.querySelector('dialog').open,true);
    assert.equal(h.root.querySelector('[name="title_en"]').value,'A new guide draft must stay selected');
    assert.equal(h.root.querySelector('[name="body_en"]').value,'Current guide details.');
    assert.equal(h.root.querySelector('[name="data.employer_name_en"]'),null,'Stale vacancy must not reopen over the guide');
    assert.equal(h.controller.isDirty(),true);
  }finally{finishLegacy();await settle();await h.close();}
});

test('end-to-end: an invalid existing category remains saveable as draft but Publish requires its correction',async()=>{
  const h=await setup();try {
    const input={...emptyEntry('vacancy'),title_en:'A vacancy needing category correction',body_en:'Teach English.',data:{hours:60,employer_name_en:'British Council',category_slug:'british-council',location_slug:'hanoi',contact_email:'recruiter@example.test',closes_on:'2099-12-31'}};
    const saved=await h.adapter.save(input,{expectedVersion:0});
    await h.controller.refresh();await h.click('edit');h.input('body_en','The draft can keep its category until it is corrected.');
    h.root.querySelector('form').dispatchEvent(new h.dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    await until(async()=>(await h.one('select body_en from public.jobs_cms_entries where id=$1',[saved.id])).body_en==='The draft can keep its category until it is corrected.',h.root.querySelector('dialog').textContent);
    const draft=await h.one('select * from public.jobs_cms_entries where id=$1',[saved.id]);
    assert.equal(draft.status,'draft');assert.equal(draft.data.category_slug,'british-council');
    await until(()=>h.root.querySelector('[data-action="publish"]')?.disabled===false,'Draft save should finish');
    const before=h.calls.filter(call=>call.name==='jobs_cms_transition').length;await h.click('publish');
    assert.equal(h.root.querySelector('[name="data.category_slug"]').getAttribute('aria-invalid'),'true');
    assert.equal(h.dom.window.document.activeElement.name,'data.category_slug');
    assert.ok(h.root.querySelector('[data-error-for="data.category_slug"]').textContent.trim());
    assert.equal(h.calls.filter(call=>call.name==='jobs_cms_transition').length,before,'Invalid category must stop before publication');
    assert.equal((await h.one('select count(*)::int n from public.jobs_public_content where id=$1',[saved.id])).n,0);
    h.input('data.category_slug','centers');await h.click('publish');
    await until(async()=>(await h.one('select count(*)::int n from public.jobs_public_content where id=$1',[saved.id])).n===1,h.root.querySelector('dialog').textContent);
    assert.equal((await h.one('select data from public.jobs_public_content where id=$1',[saved.id])).data.category_slug,'centers');
    assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,1);
  }finally{await h.close();}
});

test('Jobs readiness migration preserves retry identity, schedules explicit deletion retries and reports missing or unknown objects',async()=>{
 const h=await setup({protectedAdmin:true});
 const bucket='garyjobs-r2-vacancy-images',requestId='42000000-0000-4000-8000-000000000001',sha='a'.repeat(64);
 const operator=async(fn)=>{await h.pg.exec('reset role');try{return await fn();}finally{await h.as(true);}};
 const service=async(fn)=>{await h.pg.exec('reset role;set role service_role');try{return await fn();}finally{await h.as(true);}};
 const rpc=async(name,args)=> (await h.one(`select public.jobs_vacancy_image_${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as result`,args)).result;
 const catalogue=(view,search='')=>h.one('select public.jobs_vacancy_media_catalogue($1,$2,0) as result',[view,search]).then(row=>row.result);
 try{
  const draft=await h.one('select * from public.jobs_cms_save($1,null)',[{...emptyEntry('vacancy'),slug:'r2-readiness',title_en:'R2 readiness',data:{hours:60}}]);
  await operator(()=>h.pg.query("update jobs_private.vacancy_image_storage_settings set provider='r2',bucket=$1 where singleton",[bucket]));
  const reserve=[draft.id,'image/webp',100,32,32,requestId,sha];
  const first=await rpc('reserve_retry',reserve);
  assert.equal(first.provider,'r2');assert.equal(first.bucket,bucket);assert.equal(first.state,'pending');
  assert.equal((await rpc('reserve_retry',reserve)).id,first.id);
  await assert.rejects(()=>rpc('reserve_retry',[...reserve.slice(0,6),'b'.repeat(64)]),error=>error.code==='PT409');
  assert.equal(await service(()=>rpc('ready_managed',[first.id,'r2',bucket,first.id,'image/webp',100,null,null,'"first"'])),true);
  assert.equal((await rpc('reserve_retry',reserve)).state,'ready');
  assert.equal(await service(()=>rpc('ready_managed',[first.id,'r2',bucket,first.id,'image/webp',100,null,null,'"first"'])),true,'matching acknowledgement retries are idempotent');
  await operator(()=>h.pg.query('update jobs_private.vacancy_images set attached_at=now() where id=$1',[first.id]));
  const forgotten=await rpc('forget_managed',[first.id]);
  await service(()=>rpc('cleanup_retry_managed',[first.id,forgotten.claim_token]));
  const claimed=await service(()=>h.one("select coalesce(jsonb_agg(item),'[]') as result from public.jobs_vacancy_image_cleanup_claim_managed() item")).then(row=>row.result);
  assert.equal(claimed[0].id,first.id,'previously attached explicit deletions must be retried');
  const claim=claimed[0].claim_token;
  assert.equal(await service(()=>rpc('cleanup_allowed',[first.id,claim])),true);
  const finish=[first.id,claim,'r2',bucket,first.id];
  assert.equal(await service(()=>rpc('cleanup_finish_managed',finish)),true);
  assert.equal(await service(()=>rpc('cleanup_finish_managed',finish)),true);
  assert.equal(await service(()=>rpc('cleanup_finish_managed',[first.id,requestId,'r2',bucket,first.id])),false);
  await assert.rejects(()=>rpc('reserve_retry',reserve),error=>error.code==='PT409');
  assert.equal((await catalogue('history',first.id)).items[0].status,'deleted');

  const second=await rpc('reserve_retry',[...reserve.slice(0,5),'42000000-0000-4000-8000-000000000002',sha]);
  await operator(()=>h.pg.query("update jobs_private.vacancy_images set created_at=now()-interval '2 days' where id=$1",[second.id]));
  assert.equal((await service(()=>h.one("select count(*) n from public.jobs_vacancy_image_cleanup_claim_managed()"))).n,0,'a retry lease protects even an old reservation');
  assert.equal(await service(()=>rpc('ready_managed',[second.id,'r2',bucket,second.id,'image/webp',100,null,null,'"second"'])),true);
  const later=await rpc('reserve_retry',[...reserve.slice(0,5),'42000000-0000-4000-8000-000000000003',sha]);
  const scan=await service(()=>rpc('inventory_cursor',[bucket]));
  const objects=[{key:'unknown.jpg',sizeBytes:20,etag:'"unknown"',modifiedAt:'2020-01-01T00:00:00Z'},{key:first.id,sizeBytes:100,etag:'"first"',modifiedAt:'2020-01-01T00:00:00Z'}];
  assert.equal(await service(()=>rpc('inventory_page',[bucket,scan.cycle,null,null,JSON.stringify(objects)])),true);
  const review=await catalogue('review');
  assert.deepEqual(new Set(review.items.map(item=>item.status)),new Set(['unregistered','retired_residue']));
  assert.ok(review.items.every(item=>!item.can_forget));
  assert.equal((await catalogue('missing',second.id)).total,1);
  assert.equal(await service(()=>rpc('ready_managed',[later.id,'r2',bucket,later.id,'image/webp',100,null,null,'"later"'])),true);
  assert.equal((await catalogue('missing',later.id)).total,0,'a photo verified after the completed scan is not missing');
  const previous=(await catalogue('inventory')).scans[0].completedAt;
  await operator(()=>h.pg.query("update jobs_private.vacancy_r2_scans set completed_at=now()-interval '31 minutes'"));
  const next=await service(()=>rpc('inventory_cursor',[bucket]));
  await service(()=>rpc('inventory_page',[bucket,next.cycle,null,'old-cursor',JSON.stringify([])]));
  await service(()=>rpc('inventory_failure',[bucket,next.cycle,'old-cursor','invalid_response',true]));
  const failed=(await catalogue('inventory')).scans[0];
  assert.equal(failed.completedAt,previous);assert.ok(failed.failedAt);
  const restarted=await service(()=>rpc('inventory_cursor',[bucket]));assert.equal(restarted.cursor,null);
  assert.notEqual(restarted.cycle,next.cycle);
  const editor='41000000-0000-4000-8000-000000000098';
  await operator(async()=>{
    await h.pg.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[editor,'editor-readiness@example.test']);
    await h.pg.query("insert into jobs_private.staff_members(user_id,role) values($1,'editor')",[editor]);
  });
  await h.as(true,editor);
  await assert.rejects(()=>catalogue('inventory'),error=>error.code==='42501');
  await assert.rejects(()=>rpc('inventory_cursor',[bucket]),/permission denied/);
 }finally{await h.close();}
});

test('moving photos to R2 takes only copies the hourly check confirmed, keeps locations fixed afterwards, and can be undone',async()=>{
 const h=await setup({protectedAdmin:true}),bucket='garyjobs-r2-vacancy-images';
 const script=name=>readFile(new URL('../supabase/ops/'+name+'.sql',import.meta.url),'utf8');
 const move=await script('move-vacancy-photos-to-r2'),undo=await script('undo-move-vacancy-photos-to-r2');
 const photos=async()=>Object.fromEntries((await h.pg.query('select id,storage_provider||coalesce(storage_etag,\'\') as place from jobs_private.vacancy_images')).rows.map(row=>[row.id.slice(-1),row.place]));
 const target=async()=>(await h.one('select provider,bucket from jobs_private.vacancy_image_storage_settings'));
 const id=n=>'43000000-0000-4000-8000-00000000000'+n;
 try{
  const draft=await h.one('select * from public.jobs_cms_save($1,null)',[{...emptyEntry('vacancy'),slug:'r2-move',title_en:'R2 move',data:{hours:60}}]);
  await h.pg.exec('reset role;alter table storage.objects add column metadata jsonb');
  const add=(n,state='ready')=>h.pg.query("insert into jobs_private.vacancy_images(id,vacancy_id,uploaded_by,mime_type,size_bytes,width,height,state,attached_at) values($1,$2,$3,'image/webp',100,32,32,$4,now())",[id(n),draft.id,admin,state]);
  const original=(n,etag)=>h.pg.query("insert into storage.objects(bucket_id,name,metadata) values('jobs-vacancy-images',$1,$2)",[id(n),{eTag:etag,size:100}]);
  const listed=(n,etag,size=100,missing=null)=>h.pg.query('insert into jobs_private.vacancy_r2_inventory(bucket,object_key,size_bytes,etag,modified_at,cycle,missing_at) values($1,$2,$3,$4,now(),gen_random_uuid(),$5)',[bucket,id(n),size,etag,missing]);
  for(const n of [1,2,3,4,5])await add(n);
  await add(6,'discarding');
  for(const n of [1,2,3,4,5,6])await original(n,'"sum-'+n+'"');

  await assert.rejects(()=>h.pg.exec(move),/has not confirmed any copied photo/);await h.pg.exec('rollback');
  assert.equal((await target()).provider,'supabase');assert.ok(Object.values(await photos()).every(place=>place==='supabase'));

  await listed(1,'"sum-1"');await listed(2,'"other"');await listed(3,'"sum-3"',99);await listed(4,'"sum-4"',100,new Date());await listed(6,'"sum-6"');
  await h.pg.query("insert into jobs_private.vacancy_r2_scans(bucket,failed_at,failure_code) values($1,now(),'forbidden')",[bucket]);
  await assert.rejects(()=>h.pg.exec(move),/could not read the photos in R2/);await h.pg.exec('rollback');
  assert.ok(Object.values(await photos()).every(place=>place==='supabase'),'nothing moves while the check is refused');
  await h.pg.exec('update jobs_private.vacancy_r2_scans set failed_at=null,failure_code=null');
  await h.pg.exec(move);
  assert.deepEqual(await photos(),{1:'r2"sum-1"',2:'supabase',3:'supabase',4:'supabase',5:'supabase',6:'supabase'},'wrong checksum, wrong size, missing, never listed and discarded photos stay');
  assert.deepEqual(await target(),{provider:'r2',bucket});
  const {locator}=await h.one('select jobs_private.vacancy_image_locator(i) as locator from jobs_private.vacancy_images i where id=$1',[id(1)]);
  assert.deepEqual([locator.provider,locator.bucket,locator.key,locator.object_id,locator.version,locator.etag],['r2',bucket,id(1),null,null,'"sum-1"'],'the same shape as a photo uploaded to R2');
  await assert.rejects(()=>h.pg.query("update jobs_private.vacancy_images set storage_provider='supabase',storage_bucket='jobs-vacancy-images' where id=$1",[id(1)]),error=>error.code==='23514');

  await h.pg.query("insert into jobs_private.vacancy_images(id,vacancy_id,uploaded_by,mime_type,size_bytes,width,height,state,storage_provider,storage_bucket,storage_etag) values($1,$2,$3,'image/webp',100,32,32,'ready','r2',$4,'\"new\"')",[id(7),draft.id,admin,bucket]);
  await h.pg.exec(undo);
  assert.deepEqual(await photos(),{1:'supabase',2:'supabase',3:'supabase',4:'supabase',5:'supabase',6:'supabase',7:'r2"new"'},'a photo uploaded straight to R2 stays there');
  assert.deepEqual(await target(),{provider:'supabase',bucket:'jobs-vacancy-images'});
  await assert.rejects(()=>h.pg.query("update jobs_private.vacancy_images set storage_provider='r2',storage_bucket=$2 where id=$1",[id(1),bucket]),error=>error.code==='23514');
 }finally{await h.close();}
});

test('Jobs administrator can permanently delete a published vacancy from its editor',async()=>{
 const h=await setup();
 try{
  await h.click('new');h.fill();await h.click('publish');
  await until(()=>h.root.querySelector('.cms-dialog')?.open===false,'Publication should close the editor');
  await until(()=>h.root.querySelector('[data-action=edit]'),'Published vacancy should be listed');
  h.dom.window.document.querySelector('[data-success-close]')?.click();
  await h.click('edit');
  const remove=h.root.querySelector('[data-action=delete]');
  assert.ok(remove);assert.match(remove.textContent,/Delete vacancy/);
  h.dom.window.confirm=()=>false;
  await h.click('delete');
  assert.equal((await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n,1);
  h.dom.window.confirm=()=>true;
  await h.click('delete');
  await until(()=>h.root.querySelector('.cms-dialog')?.open===false,'Deletion should close the editor');
  assert.equal((await h.one("select count(*)::int n from public.jobs_public_content where kind='vacancy'")).n,0);
  assert.equal((await h.one("select count(*)::int n from public.jobs_cms_entries where kind='vacancy'")).n,0);
 }finally{await h.close();}
});
