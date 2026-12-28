import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {mountVacancyStorageManagement} from '../dist/jobs-vacancy-storage.js';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('protected vacancy storage panel loads catalogue views lazily and offers only confirmed cleanup',async t=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'https://jobs.example.test/',pretendToBeVisual:true});
 bindFeedbackDom(dom.window);
 t.after(()=>dom.window.close());
 const root=dom.window.document.getElementById('root'),calls=[];
 const db={auth:{async getSession(){return {data:{session:{access_token:'fixture'}}};}},
  async rpc(name,args){calls.push({name,args});return {data:{items:[],total:0,buckets:[],scans:[],selectedProvider:'supabase',selectedBucket:'jobs-vacancy-images'}};}};
 const api=mountVacancyStorageManagement(root,{db});
 assert.equal(calls.length,0);
 root.querySelector('summary').click();await tick();
 assert.equal(calls[0].name,'jobs_vacancy_media_catalogue');
 assert.equal(calls[0].args.p_view,'inventory');
 const view=()=>[...root.querySelectorAll('button')].find(button=>button.textContent==='Deletion history');
 view().click();await tick();assert.equal(calls.at(-1).args.p_view,'history');
 const field=root.querySelector('input[type="search"]');field.value='example';
 root.querySelector('form').dispatchEvent(new dom.window.Event('submit',{cancelable:true,bubbles:true}));
 await tick();assert.equal(calls.at(-1).args.p_query,'example');
 assert.ok(root.querySelector('[data-hold-to-confirm="cleanup"]'));
 api.setLanguage('vi');assert.match(root.querySelector('summary').textContent,/Quản lý kho ảnh/);
 assert.ok([...root.querySelectorAll('button')].some(button=>button.textContent==='Lịch sử xóa'));
 assert.match(root.textContent,/Ảnh gỡ khỏi tin tuyển dụng sẽ bị xóa vĩnh viễn/);
 api.destroy();assert.equal(root.children.length,0);
});
