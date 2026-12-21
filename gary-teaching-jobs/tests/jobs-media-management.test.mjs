import {staffPortal} from './helpers/jobs-staff-portal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {mountJobsMediaManagement} from '../dist/jobs-media-management.js';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';
import {confirmAction} from './helpers/hold-to-confirm.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const buckets=['garyjobs-r2-vacancy-images','garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos','garyjobs-r2-jobs-media','garyjobs-r2-deletion'].map(bucket=>({provider:'r2',bucket,registered:1,pending:0,bytes:100,missing:0,quarantined:0}));

test('Jobs administrators get full inventory and scan controls; the Owner gets confirmed cleanup and item actions',async t=>{
  const dom=new JSDOM('<main></main>',{url:'https://jobs.example.test/',pretendToBeVisual:true});
  bindFeedbackDom(dom.window);t.after(()=>dom.window.close());
  const root=dom.window.document.querySelector('main'),calls=[];
  let owner=false;
  const report=()=>({items:[{id:'fixture-id',provider:'r2',bucket:buckets[3].bucket,kind:'cms',size_bytes:100,status:'active',created_at:'2026-01-01T00:00:00Z'}],total:1,buckets,canCleanup:owner,config:{vacancy:'r2',candidate:true,cms:true,avatar:true}});
  const db={functions:{async invoke(name,options){
    calls.push({name,data:options.body});
    return {data:options.body.action==='catalogue'?report():{processed:1,pending:0,observed:1}};
  }}};
  const panel=mountJobsMediaManagement(root,{db});await panel.ready;
  const control=label=>[...root.querySelectorAll('button')].find(button=>button.textContent===label);
  assert.match(root.textContent,/Storage & Media Management/);
  assert.equal(root.querySelectorAll('.jobs-storage-stat').length,5);
  assert.equal(root.querySelector('[data-hold-to-confirm="cleanup"]'),null);
  assert.equal(root.querySelector('[data-hold-to-confirm="delete"]'),null);
  control('Scan all R2 buckets').click();await tick();await tick();
  assert.equal(calls.filter(call=>call.data.action==='scan').length,5);
  control('Deletion history').click();await tick();
  assert.equal(calls.at(-1).data.view,'history');
  const filter=root.querySelector('select');filter.value=buckets[3].bucket;filter.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await tick();
  assert.equal(calls.at(-1).data.bucket,buckets[3].bucket);
  owner=true;control('Inventory').click();await tick();
  assert.ok(root.querySelector('[data-hold-to-confirm="cleanup"]'));
  assert.ok(root.querySelector('[data-hold-to-confirm="delete"]'));
  confirmAction(root.querySelector('[data-hold-to-confirm="delete"]'));await tick();await tick();
  assert.ok(calls.some(call=>call.data.action==='cms_delete'&&call.data.id==='fixture-id'&&call.data.confirm===true));
  panel.setLanguage('vi');assert.match(root.textContent,/Quản lý kho lưu trữ/);
  panel.destroy();assert.equal(root.children.length,0);
});


test('storage management is reachable from the Jobs Administrator navigation and denied to recruiters',async()=>{
 const report={items:[],buckets,total:0,canCleanup:false,config:{}};
 const admin=await staffPortal({caps:{role:'admin',read:true,edit:true,recruit:true},media:async()=>({data:report})});
 try{
  await admin.click('[data-view=storage]');
  assert.match(admin.doc.querySelector('#workspace-view h1').textContent,/Storage & Media Management/);
  assert.equal(admin.doc.querySelector('[data-view=storage]').getAttribute('aria-current'),'page');
 }finally{await admin.close();}
 const recruiter=await staffPortal({caps:{role:'recruiter',recruit:true},view:'storage'});
 try{
  assert.equal(recruiter.doc.querySelector('[data-view=storage]'),null);
  assert.doesNotMatch(recruiter.doc.querySelector('#workspace-view').textContent,/Storage & Media Management/);
 }finally{await recruiter.close();}
});
