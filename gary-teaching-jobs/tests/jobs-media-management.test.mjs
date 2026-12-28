import {staffPortal} from './helpers/jobs-staff-portal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';
import {mountJobsMediaManagement} from '../dist/jobs-media-management.js';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';
import {confirmAction} from './helpers/hold-to-confirm.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const buckets=['garyjobs-r2-vacancy-images','garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos','garyjobs-r2-deletion'].map(bucket=>({provider:'r2',bucket,registered:1,pending:0,bytes:100,missing:0,quarantined:0}));

test('the storage page has full inventory and scan controls; cleanup and item actions follow the server permission',async t=>{
  const dom=new JSDOM('<main></main>',{url:'https://jobs.example.test/',pretendToBeVisual:true});
  bindFeedbackDom(dom.window);t.after(()=>dom.window.close());
  const root=dom.window.document.querySelector('main'),calls=[];
  let owner=false;
  const report=()=>({items:[{id:'fixture-id',provider:'r2',bucket:buckets[3].bucket,kind:'candidate',size_bytes:100,status:'quarantined',created_at:'2026-01-01T00:00:00Z'}],total:1,buckets,canCleanup:owner,config:{vacancy:'r2',candidate:true,avatar:true}});
  const db={functions:{async invoke(name,options){
    calls.push({name,data:options.body});
    return {data:options.body.action==='catalogue'?report():{processed:1,pending:0,observed:1}};
  }}};
  const panel=mountJobsMediaManagement(root,{db,owner:true});await panel.ready;
  const page=selector=>root.querySelector('.jobs-media-files '+selector);
  const control=label=>[...root.querySelectorAll('.jobs-media-section button')].find(button=>button.textContent===label);
  assert.match(root.textContent,/Storage & Media Management/);
  assert.equal(root.querySelectorAll('.jobs-storage-stat').length,buckets.length);
  assert.equal(page('[data-hold-to-confirm="cleanup"]'),null);
  assert.equal(page('[data-hold-to-confirm="delete"]'),null);
  control('Scan all R2 buckets').click();await tick();await tick();
  assert.equal(calls.filter(call=>call.data.action==='scan').length,buckets.length);
  control('Deletion history').click();await tick();
  assert.equal(calls.at(-1).data.view,'history');
  const filter=page('select');filter.value=buckets[3].bucket;filter.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await tick();
  assert.equal(calls.at(-1).data.bucket,buckets[3].bucket);
  owner=true;control('Inventory').click();await tick();
  assert.ok(page('[data-hold-to-confirm="cleanup"]'));
  assert.ok(page('[data-hold-to-confirm="delete"]'));
  confirmAction(page('[data-hold-to-confirm="delete"]'));await tick();await tick();
  assert.ok(calls.some(call=>call.data.action==='expire_now'&&call.data.id==='fixture-id'&&call.data.confirm===true));
  panel.setLanguage('vi');assert.match(root.textContent,/Quản lý kho lưu trữ/);
  panel.destroy();assert.equal(root.children.length,0);
});


test('every staff role finds Storage under Administration and reads that it is off-limits; only a Jobs owner gets the tools',async()=>{
 const requests=[],notice=/This section is off-limits to all staff roles\. ?It covers every stored file on the site.*Only a Jobs owner can open it\./;
 const media=async(name,options)=>{requests.push(options.body.action);return {data:{items:[],buckets,total:0,canCleanup:true,config:{vacancy:'r2'}}};};
 for(const caps of [
  {role:'editor',read:true,edit:true},
  {role:'publisher',read:true,edit:true,publish:true},
  {role:'recruiter',recruit:true},
  {role:'admin',read:true,edit:true,publish:true,recruit:true,manage_staff:true},
 ]){
  const staff=await staffPortal({caps:{...caps,view_staff:true},media});
  try{
   await staff.click('[data-jobs-nav-group=administration] [data-view=storage]');
   const page=staff.doc.querySelector('#workspace-view');
   assert.equal(page.querySelector('h1').textContent,'Storage & Media Management');
   assert.match(page.textContent,notice,caps.role);
   assert.ok(page.querySelector('.jobs-cleanup-flow'));
   assert.equal(page.querySelector('button, input, select'),null,caps.role+' gets no storage controls');
   await staff.click('#portal-language');
   assert.match(page.textContent,/không mở cho bất kỳ vai trò nhân viên nào.*Chỉ chủ sở hữu Jobs mới có thể mở/);
  }finally{await staff.close();}
 }
 assert.deepEqual(requests,[],'the message needs no storage request');
 const owner=await staffPortal({caps:{role:'admin',read:true,edit:true,publish:true,recruit:true,media:true,view_staff:true,manage_staff:true,manage_admins:true},media});
 try{
  assert.equal(owner.doc.querySelector('#workspace-view .jobs-storage-panel'),null,'Vacancies no longer holds the storage panel');
  await owner.click('[data-view=storage]');
  const page=owner.doc.querySelector('#workspace-view');
  assert.equal(owner.doc.querySelector('[data-view=storage]').getAttribute('aria-current'),'page');
  assert.match(page.textContent,notice);
  assert.deepEqual(requests,['catalogue']);
  assert.deepEqual([...page.querySelectorAll('.jobs-storage-panel>summary')].map(item=>item.textContent),['Existing Supabase storage','Vacancy Storage & Media Management','How cleanup works']);
  assert.ok(page.querySelector('.jobs-media-files [data-hold-to-confirm="cleanup"]'));
  assert.equal(page.querySelector('.jobs-media-providers').textContent,'Vacancy image · R2');
 }finally{await owner.close();}
});

test('the cleanup chart lists the steps in order and stays open while the page updates',async t=>{
 const dom=new JSDOM('<main></main>',{url:'https://jobs.example.test/',pretendToBeVisual:true});
 bindFeedbackDom(dom.window);t.after(()=>dom.window.close());
 const root=dom.window.document.querySelector('main');
 const db={functions:{invoke:async()=>({data:{items:[],total:0,buckets,canCleanup:true,config:{}}})}};
 const panel=mountJobsMediaManagement(root,{db,owner:true});await panel.ready;
 const flow=()=>root.querySelector('.jobs-cleanup-flow'),titles=()=>[...flow().querySelectorAll('strong')].map(item=>item.textContent);
 assert.equal(flow().open,false);
 assert.deepEqual(titles(),['Manual cleanup','Scheduled cleanup','Cleanup workers','Usage checks','Kept','Held for 7 days','Permanent deletion','Needs review','Deletion history']);
 const sprite=await readFile(new URL('../dist/assets/staff-nav-icons.svg',import.meta.url),'utf8');
 for(const icon of flow().querySelectorAll('use'))assert.ok(sprite.includes('<symbol id="'+icon.getAttribute('href').split('#')[1]+'"'),icon.getAttribute('href'));
 flow().open=true;
 root.querySelector('.jobs-media-heading button').click();await tick();await tick();
 assert.equal(flow().open,true);
 panel.setLanguage('vi');
 assert.equal(flow().open,true);
 assert.deepEqual(titles().slice(4),['Được giữ lại','Lưu giữ 7 ngày','Xóa vĩnh viễn','Cần rà soát','Lịch sử xóa']);
 panel.destroy();assert.equal(root.children.length,0);
});

test('the hold-to-delete fill stands out from the held button in both themes',async()=>{
 const css=await readFile(new URL('../dist/action-buttons.css',import.meta.url),'utf8');
 const rule=start=>Object.fromEntries([...css.slice(css.indexOf(start)).match(/\{([^}]*)\}/)[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([,name,value])=>[name,value]));
 const luminance=color=>color.map(value=>value/255).map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
 const contrast=(one,two)=>{const [low,high]=[one,two].map(luminance).sort((a,b)=>a-b);return (high+.05)/(low+.05);};
 // :where keeps this rule below the high-contrast colours later in the file.
 const held=rule('[data-button-variant="danger"]:where([data-hold-to-confirm="delete"], [data-hold-to-confirm="cleanup"])');
 for(const theme of [{},rule('html[data-jobs-theme="dark"]')]){
  const tokens={...rule(':root'),...theme};
  const color=value=>{
   const [,first,share,second]=value.match(/^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/)||[];
   if(share){const [one,two]=[color(first),color(second)];return one.map((channel,index)=>(channel*share+two[index]*(100-share))/100);}
   const name=value.match(/^var\((--[\w-]+)\)$/)?.[1];
   return name?color(tokens[name]):value==='#fff'?[255,255,255]:[1,3,5].map(at=>parseInt(value.slice(at,at+2),16));
  };
  const button=color(held['--action-hover']),fill=color(held['--hold-confirm-fill']);
  assert.ok(contrast(fill,button)>2,'fill '+contrast(fill,button).toFixed(2));
  assert.ok(contrast(color(held['--action-hover-ink']),button)>=4.5);
  assert.ok(contrast(color('var(--action-white)'),fill)>=4.5);
 }
});
