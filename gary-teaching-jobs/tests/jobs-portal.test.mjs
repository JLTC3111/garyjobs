import {createCandidateMediaAdapter,mountCandidateMedia,openPrivateMedia} from '../dist/jobs-candidate-media.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';
import {mountJobsAccountMenu} from '../dist/jobs-account-menu.js';
import {mountJobsProfileAvatar} from '../dist/jobs-profile-avatar.js';
import {mountPortalAppearance} from '../dist/jobs-portal-appearance.js';
import {mountSquishSwitches} from '../dist/squish-switch.js';
const settle=()=>new Promise(r=>setTimeout(r,15));
async function portal({caps={},view='mine',canLeave=()=>true,listApplications,stats={}}={}){
 const dom=new JSDOM(await readFile(new URL('../dist/portal.html',import.meta.url),'utf8'),{url:'https://jobs.garyhome.vn/portal.html?view='+view,runScripts:'outside-only',pretendToBeVisual:true});const w=dom.window;
  bindFeedbackDom(dom.window);
 Object.assign(w,{createCandidateMediaAdapter,mountCandidateMedia,openPrivateMedia});
 w.mountJobsAccountMenu=mountJobsAccountMenu;
 w.mountJobsProfileAvatar=mountJobsProfileAvatar;

 let currentUser={id:'10000000-0000-4000-8000-000000000001',email:'candidate@example.test'};const calls={submissions:[],cms:[],destroy:[]};
 w.HTMLElement.prototype.scrollIntoView=function(){};w.errorText=e=>e.message;w.unwrap=r=>{if(r.error)throw r.error;return r.data;};w.capabilities=async()=>caps;w.collections=[];w.createCmsAdapter=()=>({});w.STAGES=['submitted','screening'];w.STAGE_LABELS={submitted:['Submitted','Đã nộp'],screening:['Screening','Sàng lọc']};w.jobsConfig={cvBucket:'jobs-cv'};
 w.db={auth:{getUser:async()=>({data:{user:currentUser}}),signOut:async()=>{currentUser=null;return {data:{}};},onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},from:()=>({select(){return this;},eq(){return this;},maybeSingle:async()=>({data:null})}),rpc:async()=>({data:[]})};
 w.mountCms=(root,options)=>{calls.cms.push(options);return {canLeave,destroy:value=>calls.destroy.push(value),setLanguage(){}};};
 w.applicationList=listApplications|| (async()=>({records:[],total:0}));w.uploadCv=async()=>{};w.transitionApplication=async()=>{};
 const originalFrom=w.db.from;
 w.db.from=table=>{
  const query=originalFrom(table);
  let filter, countRequested;
  return {
   select(fields,options){countRequested=options?.head;query.select(fields);return this;},
   eq(key,value){filter=value;query.eq(key,value);return this;},
   maybeSingle:()=>query.maybeSingle(),
   then(resolve,reject){return Promise.resolve({data:null,count:countRequested?stats[filter||table]:null}).then(resolve,reject);}
  };
 };
 w.submitApplication=async value=>{calls.submissions.push(value);return {id:'app-1',candidate_id:currentUser.id,receipt_code:'GJ-TEST-RECEIPT'};};
 const source=(await readFile(new URL('../dist/jobs-portal.js',import.meta.url),'utf8')).split('\n').filter(l=>!l.startsWith('import ')).join('\n');vm.runInContext(source,dom.getInternalVMContext());await settle();return {dom,w,calls};
}
test('candidate account never receives a CMS mount without Jobs read capability',async()=>{
 const h=await portal({view:'cms'});try{assert.equal(h.calls.cms.length,0);assert.match(h.w.document.querySelector('#workspace-view').textContent,/Staff access not assigned/);assert.equal(h.w.document.querySelector('[data-view="cms"]'),null);}finally{h.dom.window.close();}
});
test('candidate submission displays durable backend receipt and includes consent/idempotency identity',async()=>{
 const h=await portal({view:'apply'});try{const f=h.w.document.querySelector('#persistent-application');f.elements.full_name.value='Test Candidate';f.elements.message.value='Teaching experience';f.elements.consent.checked=true;f.dispatchEvent(new h.w.Event('submit',{bubbles:true,cancelable:true}));await settle();assert.equal(h.calls.submissions.length,1);const s=h.calls.submissions[0];assert.equal(s.profile.full_name,'Test Candidate');assert.equal(s.profile.consent,true);assert.match(s.requestId,/^[0-9a-f-]{36}$/);assert.match(h.w.document.querySelector('[data-success-message]').textContent,/GJ-TEST-RECEIPT/);assert.match(h.w.document.querySelector('#workspace-view').textContent,/My applications/);}finally{h.dom.window.close();}
});
test('signout destroys shared CMS private state forcibly and removes application workspace',async()=>{
 const h=await portal({view:'cms',caps:{read:true,edit:true,publish:true}});try{assert.equal(h.calls.cms.length,1);h.w.document.querySelector('#sign-out').click();await settle();assert.ok(h.calls.destroy.some(c=>c?.force===true));assert.equal(h.w.document.querySelector('#signed-panel').hidden,true);assert.equal(h.w.document.querySelector('#workspace-view').textContent,'');assert.match(h.w.document.querySelector('#auth-panel').textContent,/Sign in/);}finally{h.dom.window.close();}
});
test('account links and browser history honor the CMS dirty guard',async()=>{
 let allow=false;
 const h=await portal({view:'cms',caps:{read:true,edit:true},canLeave:()=>allow});
 try{
  const link=h.w.document.querySelector('#portal-account a[href="portal.html?access=candidate"]');
  const click=new h.w.MouseEvent('click',{bubbles:true,cancelable:true});
  link.dispatchEvent(click);
  assert.equal(click.defaultPrevented,true);
  h.w.history.pushState({},'','/portal.html?view=mine');h.w.dispatchEvent(new h.w.PopStateEvent('popstate'));await settle();
  assert.equal(new URL(h.w.location.href).searchParams.get('view'),'cms','Cancelled history navigation restores the current workspace URL');
  assert.equal(h.calls.cms.length,1);assert.equal(h.calls.destroy.length,0,'Cancelled departure keeps the live draft/controller');
  allow=true;h.w.history.pushState({},'','/portal.html?view=mine');h.w.dispatchEvent(new h.w.PopStateEvent('popstate'));await settle();
  assert.ok(h.calls.destroy.some(value=>value?.force===true),'Confirmed departure removes the old private editor and its leave guard');
  assert.match(h.w.document.querySelector('#workspace-view').textContent,/My applications/);
 }finally{h.dom.window.close();}
});

test('mobile staff preferences arrange and reuse the header controls with the existing portal route guard',async()=>{
 let allow=false;
 const h=await portal({view:'cms',caps:{read:true,edit:true},canLeave:()=>allow});
 h.w.innerWidth=900;
 const doc=h.w.document,switcher=doc.getElementById('portal-access'),home=switcher.parentElement;
 h.w.Date.prototype.getHours=()=>12;
 h.w.eval(await readFile(new URL('../dist/jobs-theme-init.js',import.meta.url),'utf8'));
 const preferences=mountPortalAppearance(doc);
 const switches=mountSquishSwitches(doc);
 try{
  const panel=doc.getElementById('portal-preferences-panel'),trigger=doc.getElementById('portal-preferences-trigger');
  const row=panel.querySelector('.jobs-portal-preference-row'),language=doc.getElementById('portal-language');
  const account=doc.getElementById('portal-account'),menu=doc.getElementById('jobs-mobile-nav-trigger');
  const logo=home.querySelector('.jobs-portal-brand');
  const headerControls=()=>[...home.querySelectorAll('.jobs-portal-brand,#portal-account,#portal-preferences-trigger,#jobs-mobile-nav-trigger')];
  assert.deepEqual(headerControls(),[logo,account,trigger,menu]);
  assert.ok(account.querySelector('summary .jobs-account-avatar'));
  assert.ok(menu.querySelector('.jobs-menu-icon'));
  assert.equal(home.querySelector('#gary-apps-header,.gary-apps-menu'),null);
  assert.deepEqual([...row.children].map(child=>child.firstElementChild.textContent),['Language','Portal']);
  assert.ok(row.firstElementChild.contains(language));
  assert.ok(row.lastElementChild.contains(switcher));
  assert.ok(row.nextElementSibling.matches('.jobs-preferences-appearance'));
  assert.ok(panel.contains(switcher));
  assert.equal(doc.querySelectorAll('#portal-access').length,1);
  assert.equal(doc.querySelector('.jobs-portal-header > #portal-access'),null);
  trigger.click();
  assert.equal(doc.activeElement,language);
  h.w.innerWidth=901;h.w.dispatchEvent(new h.w.Event('resize'));
  assert.deepEqual(headerControls(),[logo,trigger,account,menu]);
  assert.equal(switcher.parentElement,home);
  assert.equal(doc.activeElement,language);
  assert.equal(panel.contains(language),false);
  assert.equal(panel.hidden,true);
  h.w.innerWidth=390;h.w.dispatchEvent(new h.w.Event('resize'));
  assert.equal(doc.activeElement,trigger);
  trigger.click();
  assert.equal(panel.hidden,false);
  assert.equal(switcher.querySelector('[aria-current=page]').dataset.access,'staff');
  language.click();await settle();
  assert.equal(doc.activeElement,language);
  assert.equal(row.firstElementChild.firstElementChild.textContent,'Ngôn ngữ');
  assert.equal(doc.getElementById('jobs-preferences-portal-title').textContent,'Cổng thông tin');
  assert.deepEqual([...switcher.querySelectorAll('button')].map(button=>button.textContent),['Ứng viên','Nhân viên']);
  const appearance=panel.querySelector('.jobs-preferences-appearance [role=radiogroup]');
  assert.deepEqual([...appearance.querySelectorAll('[role=radio]')].map(option=>option.textContent),['Sáng','Tối','Tự động']);
  appearance.focus();
  for(const [key,mode] of [['ArrowLeft','dark'],['ArrowLeft','light'],['End','automatic']]){
   appearance.dispatchEvent(new h.w.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
   assert.equal(h.w.localStorage.getItem('gary-jobs-theme'),mode);
   assert.equal(panel.hidden,false);
  }
  switcher.querySelector('[data-access=candidate]').click();
  assert.equal(panel.hidden,false);
  assert.equal(switcher.querySelector('[aria-current=page]').dataset.access,'staff');
  allow=true;switcher.querySelector('[data-access=candidate]').click();await settle();
  assert.equal(new URL(h.w.location.href).searchParams.get('access'),'candidate');
  assert.equal(switcher.querySelector('[aria-current=page]').dataset.access,'candidate');
  assert.equal(panel.hidden,true);
  assert.equal(doc.activeElement,trigger);
  assert.equal(panel.contains(language),false);
  h.w.innerWidth=1024;h.w.dispatchEvent(new h.w.Event('resize'));
  assert.equal(switcher.parentElement,home);
  assert.equal(panel.querySelector('.jobs-preferences-portal').hidden,true);
 }finally{switches.destroy();preferences.destroy();h.dom.window.close();}
});

test('application confirmation is visible while the subsequent list read is pending',async()=>{
  let release, reading=false;
  const list=new Promise(resolve=>{release=resolve;});
  const h=await portal({view:'apply',listApplications:()=>{reading=true;return list;}});
  try {
    const form=h.w.document.querySelector('#persistent-application');
    form.elements.full_name.value='Test Candidate';
    form.elements.consent.checked=true;
    form.dispatchEvent(new h.w.Event('submit',{bubbles:true,cancelable:true}));
    await settle();
    assert.equal(reading,true);
    assert.match(h.w.document.querySelector('[data-success-message]').textContent,/GJ-TEST-RECEIPT/);
    release({records:[],total:0});
    await settle();
  } finally { release({records:[],total:0}); h.dom.window.close(); }
});

test('recruitment KPIs use confirmed totals independent of the application list',async()=>{
  const h=await portal({view:'applications',caps:{recruit:true},stats:{vacancy:12,jobs_applications:57,jobs_candidates:42,hired:5}});
  try {
    const doc=h.w.document;
    assert.deepEqual([...doc.querySelectorAll('.jobs-recruitment-stats dd')].map(node=>node.textContent),['12','57','42','5']);
    assert.match(doc.querySelector('#page-count').textContent,/0 applications/);
  } finally { h.dom.window.close(); }
});

test('slower recruitment responses cannot replace rows for the latest filter',async()=>{
 const pending=[];
 const h=await portal({view:'applications',caps:{recruit:true},listApplications:options=>{
  if(!options.stage)return Promise.resolve({records:[],total:0});
  return new Promise(resolve=>pending.push({stage:options.stage,resolve}));
 }});
 const doc=h.w.document;
 const answer=(stage,title)=>({records:[{id:stage,vacancy_title:title,stage,created_at:'2026-11-24T00:00:00Z'}],total:1});
 try{
  const filter=doc.getElementById('application-filters');
  const submit=stage=>{filter.elements.stage.value=stage;filter.dispatchEvent(new h.w.Event('submit',{bubbles:true,cancelable:true}));};
  submit('screening');await settle();
  // Pagination and filtering can overlap because they use different controls.
  const go=()=>vm.runInContext('loadApplications()',h.dom.getInternalVMContext());
  vm.runInContext("filterValues={stage:'submitted'}",h.dom.getInternalVMContext());
  const latest=go();
  assert.deepEqual(pending.map(entry=>entry.stage),['screening','submitted']);
  pending[1].resolve(answer('submitted','New result'));await latest;
  pending[0].resolve(answer('screening','Old result'));await settle();
  assert.match(doc.getElementById('applications-list').textContent,/New result/);
  assert.doesNotMatch(doc.getElementById('applications-list').textContent,/Old result/);
 }finally{h.dom.window.close();}
});

test('a language change preserves the live application, consent and selected CV in both directions',async t=>{
 const {dom,w}=await portal({view:'apply'});t.after(()=>dom.window.close());
 const doc=w.document,form=doc.querySelector('#persistent-application'),fields=form.elements;
 const entries={full_name:'Example Teacher',phone:'0123456789',current_location:'Hanoi',message:'Experience in teaching'};
 for(const [key,value]of Object.entries(entries))fields[key].value=value;
 fields.consent.checked=true;
 const cv=new w.File(['fixture'],'cv.pdf',{type:'application/pdf'});
 Object.defineProperty(fields.cv,'files',{value:[cv]});
 for(const [language,heading]of [['vi','Ứng tuyển thuận tiện'],['en','Apply with confidence']]){
  doc.getElementById('portal-language').click();await settle();
  assert.equal(doc.documentElement.lang,language);
  assert.equal(doc.querySelector('#workspace-view h1').textContent,heading);
  assert.equal(doc.querySelector('#persistent-application'),form);
  for(const [key,value]of Object.entries(entries))assert.equal(fields[key].value,value);
  assert.equal(fields.consent.checked,true);
  assert.equal(fields.cv.files[0],cv);
 }
});

test('only the latest application click can replace the detail form or report a read error',async t=>{
 const records=['A','B'].map(id=>({id,stage:'submitted',vacancy_title:'Role '+id,receipt_code:'Receipt '+id,created_at:'2026-10-01',jobs_candidates:{full_name:'Example'}}));
 const {dom,w}=await portal({view:'applications',caps:{recruit:true},listApplications:async()=>({records,total:2})});
 t.after(()=>dom.window.close());
 const pending={},q=selector=>w.document.querySelector(selector);
 w.db.from=()=>({
  select(){return this},eq(key,id){this.id=id;return this},order(){return this},limit(){return {data:[]}},
  single(){return new Promise((resolve,reject)=>{pending[this.id]={resolve:()=>resolve({data:records.find(r=>r.id===this.id)}),reject}})}
 });
 for(const outcome of ['resolve','reject']){
  for(const id of ['A','B'])q('[data-action="open-application"][data-id="'+id+'"]').click();
  pending.B.resolve();await settle();
  assert.equal(q('#application-detail h2').textContent,'Receipt B');
  const draft=q('#note-form textarea');draft.value='Note for B';
  pending.A[outcome](new Error('obsolete read'));await settle();
  assert.equal(q('#application-detail h2').textContent,'Receipt B');
  assert.equal(q('#note-form textarea'),draft);assert.equal(draft.value,'Note for B');
  assert.doesNotMatch(q('#portal-status').textContent,/obsolete read/);
 }
});
