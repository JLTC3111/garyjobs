import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as vacancyOptions from '../dist/jobs-vacancy-options.js';
import {createClient} from '@supabase/supabase-js';
import {createDiscoveryHandler,readVacancyIndex} from '../api/discovery.js';
import {createVacancyHandler,readPublishedVacancy} from '../api/vacancy.js';
import {createJobsPublicClient} from '../dist/jobs-public-data.js';
import {mountSquishSwitches} from '../dist/squish-switch.js';

const row={
  id:'fixture-job',kind:'vacancy',slug:'teacher',published_at:'2026-11-04T08:00:00Z',expires_on:'2099-11-30',
  title_en:'English teacher',body_en:'Teach English at a local school.',
  title_vi:'Giáo viên tiếng Anh',body_vi:'Dạy tiếng Anh tại địa phương. </script><img>',
  seo_title_en:'English teaching opportunity',
  data:{employer_name_en:'Example School',location_slug:'hanoi',street_address:'School street'},
};
async function request(handler,url,method='GET',headers={}){
  const res={writeHead(status,headers){Object.assign(this,{status,headers});return this;},end(body){this.body=body;}};
  await handler({url,method,headers},res);
  return res;
}

test('the Jobs homepage and sitemap expose active vacancy links in the response',async()=>{
  const handler=createDiscoveryHandler(async()=>[row,{...row,slug:'english-only',title_vi:'',body_vi:''}]);
  const home=await request(handler,'/');
  assert.match(home.body,/<a href="\/jobs\/teacher">English teacher<\/a>/);
  assert.doesNotMatch(home.body,/JobPosting/);
  const sitemap=await request(handler,'/sitemap.xml');
  const {window}=new JSDOM(sitemap.body,{contentType:'application/xml'});
  try{
    assert.deepEqual([...window.document.querySelectorAll('loc')].map(node=>node.textContent),[
      'https://jobs.garyhome.vn/','https://jobs.garyhome.vn/jobs/teacher','https://jobs.garyhome.vn/jobs/teacher?lang=vi','https://jobs.garyhome.vn/jobs/english-only',
    ]);
  }finally{window.close();}
  assert.equal((await request(handler,'/sitemap.xml','HEAD')).body,undefined);
  const failed=createDiscoveryHandler(async()=>{throw Error('offline');});
  assert.equal((await request(failed,'/sitemap.xml')).status,503);
  assert.match((await request(failed,'/')).body,/temporarily unavailable/);
});

test('the public HTTP handlers fetch the current snapshot on every request without forwarding a session',async()=>{
  let live=null, reads=0;
  const client=createJobsPublicClient(createClient,async(input,options)=>{
    reads++;
    const {pathname,searchParams}=new URL(input),headers=new Headers(options.headers);
    assert.equal(pathname,'/rest/v1/jobs_public_content');
    assert.equal(searchParams.get('kind'),'eq.vacancy');
    assert.equal(options.cache,'no-store');
    assert.equal(headers.has('cookie'),false);
    const authorization=headers.get('authorization');
    assert.ok(authorization===null||authorization===`Bearer ${headers.get('apikey')}`);
    const slug=searchParams.get('slug');
    const rows=live&&(!slug||slug===`eq.${live.slug}`)?[live]:[];
    return Response.json(rows,{headers:{'Content-Range':rows.length?'0-0/1':'*/0'}});
  });
  const discovery=createDiscoveryHandler(sitemap=>readVacancyIndex(client,sitemap));
  const vacancy=createVacancyHandler(slug=>readPublishedVacancy(slug,client));
  const check=async(headers, expected)=>{
    const home=await request(discovery,'/','GET',headers);
    const sitemap=await request(discovery,'/sitemap.xml','GET',headers);
    const detail=await request(vacancy,'/jobs/teacher','GET',headers);
    for(const res of [home,sitemap,detail])assert.equal(res.headers['Cache-Control'],'no-store');
    assert.equal(home.status,200);
    assert.equal(sitemap.status,200);
    assert.equal(detail.status,expected?200:404);
    if(expected){
      assert.ok(home.body.includes(expected.title_en));
      assert.match(sitemap.body,/jobs\/teacher/);
      assert.ok(detail.body.includes(expected.seo_title_en));
      assert.ok(detail.body.includes(expected.body_en));
      assert.match(detail.body,/JobPosting/);
    }else{
      assert.doesNotMatch(home.body,/href="\/jobs\/teacher"/);
      assert.doesNotMatch(sitemap.body,/jobs\/teacher/);
      assert.doesNotMatch(detail.body,/JobPosting|data-vacancy-alternate|rel="canonical"/);
      assert.match(detail.body,/noindex,follow/);
    }
  };
  const candidate={authorization:'Bearer fixture-candidate'};
  const staff={authorization:'Bearer fixture-staff',cookie:'jobs-session=fixture-staff'};
  await check({},null);
  await check(candidate,null);
  live=row;
  await check({},row);
  await check(staff,row);
  live={...row,title_en:'Newly published title',seo_title_en:'Newly published SEO',body_en:'Newly published body.'};
  await check(candidate,live);
  live=null;
  await check(staff,null); // Unpublish
  live=row;
  await check(staff,row);
  live=null;
  await check(candidate,null); // Delete
  assert.equal(reads,24);
});

test('translated vacancies expose self canonicals, reciprocal alternates and escaped JobPosting',async()=>{
  const handler=createVacancyHandler(async()=>row);
  for(const variant of ['', '?lang=vi']){
    const res=await request(handler,'/jobs/teacher'+variant);
    const {window}=new JSDOM(res.body);
    try{
      const doc=window.document;
      assert.equal(doc.querySelector('link[rel=canonical]').href,'https://jobs.garyhome.vn/jobs/teacher'+variant);
      assert.equal(doc.querySelector('link[hreflang=vi]').href,'https://jobs.garyhome.vn/jobs/teacher?lang=vi');
      assert.equal(doc.querySelector('link[hreflang=en]').href,'https://jobs.garyhome.vn/jobs/teacher');
      const posting=JSON.parse(doc.querySelector('script[data-vacancy-schema]').textContent);
      assert.equal(posting['@type'],'JobPosting');
      assert.equal(posting.title,variant?row.title_vi:row.title_en);
      assert.equal(posting.datePosted,'2026-11-04');
      assert.equal(posting.validThrough,'2099-11-30T23:59:59Z');
      assert.equal(posting.hiringOrganization.name,'Example School');
      assert.equal(posting.jobLocation.address.addressCountry,'VN');
      assert.equal(doc.querySelector('#main img'),null);
      if(variant)assert.match(doc.title,/^Giáo viên tiếng Anh/);
    }finally{window.close();}
  }
});

test('server-rendered vacancy prefers the explicitly selected Flexible Hours label',async()=>{
  for(const storedHours of [null,0,60]){
    const handler=createVacancyHandler(async()=>({...row,data:{...row.data,hours:storedHours,flexible_hours:true}}));
    for(const [query,label] of [['','Flexible Hours'],['?lang=vi','Giờ làm việc linh hoạt']]){
      const res=await request(handler,'/jobs/teacher'+query);
      const {window}=new JSDOM(res.body);
      try{
        const hours=window.document.querySelector('.vacancy-hours');
        assert.equal(hours.textContent,label);
        assert.ok(hours.querySelector('svg[aria-hidden=true]'));
      }finally{window.close();}
    }
  }
  const legacy=await request(createVacancyHandler(async()=>({...row,data:{...row.data,hours:0}})),'/jobs/teacher');
  assert.doesNotMatch(legacy.body,/Flexible Hours/);
});

test('direct vacancy HTML renders the approved details in both languages before JavaScript loads',async()=>{
  const approved={
    ...row,summary_en:'Approved summary',summary_vi:'Tóm tắt đã duyệt',
    body_en:'First approved paragraph.\n\nSecond approved paragraph.',
    body_vi:'Đoạn đầu đã duyệt.\n\nĐoạn sau đã duyệt.',
    data:{
      ...row.data,hours:'72.5',salary_en:'USD 2,000',salary_vi:'2.000 USD',
      benefits_en:'Housing support',benefits_vi:'Hỗ trợ nhà ở',
      requirements_en:'Degree\nTEFL <certificate>',requirements_vi:'Bằng cấp\nChứng chỉ TEFL',
      vacancy_image:{id:'10000000-0000-4000-8000-000000000003',width:800,height:450,alt_en:'Classroom',alt_vi:'Lớp học'},
    },
  };
  const handler=createVacancyHandler(async()=>approved);
  for(const language of ['en','vi']){
    const response=await request(handler,'/jobs/teacher?lang='+language);
    assert.equal(response.status,200);
    const {window}=new JSDOM(response.body);
    try{
      const main=window.document.querySelector('main[data-published-vacancy="teacher"]');
      assert.equal(main.querySelector('h1').textContent,approved['title_'+language]);
      for(const value of [approved['summary_'+language],...approved['body_'+language].split('\n\n'),
        approved.data['salary_'+language],approved.data['benefits_'+language]])assert.ok(main.textContent.includes(value),value);
      assert.deepEqual([...main.querySelectorAll('li')].map(li=>li.textContent),approved.data['requirements_'+language].split('\n'));
      assert.equal(main.querySelector('certificate'),null);
      assert.equal(main.querySelector('img').alt,approved.data.vacancy_image['alt_'+language]);
      assert.equal(main.querySelector('.vacancy-hours').textContent,language==='vi'?'72.5 giờ / tháng':'72.5 hours / month');
      const apply=new URL(main.querySelector('a[href^="/portal.html"]').getAttribute('href'),'https://jobs.garyhome.vn');
      assert.equal(apply.searchParams.get('vacancy'),approved.id);
    }finally{window.close();}
  }
});

test('Squish Switch follows both bilingual vacancy URLs from the server-rendered page',async()=>{
  const handler=createVacancyHandler(async()=>row);
  for(const vi of [false,true]){
    const path='/jobs/teacher'+(vi?'?lang=vi':'');
    const res=await request(handler,path);
    const {window}=new JSDOM(res.body,{url:`https://jobs.garyhome.vn${path}`});
    const doc=window.document;
    const nav=doc.querySelector('#main [data-squish-key=jobs-vacancy-page-language]');
    const alternate=nav.querySelector(vi?'a[hreflang=en]':'a[hreflang=vi]');
    assert.equal(alternate.hidden,false);
    const switches=mountSquishSwitches(doc);
    try{
      const button=nav.querySelector('[role=switch]');
      assert.equal(button.getAttribute('aria-checked'),String(vi));
      assert.equal(alternate.hidden,true);
      let destination;
      alternate.addEventListener('click',event=>{
        event.preventDefault();
        destination=event.currentTarget.pathname+event.currentTarget.search;
      });
      button.click();
      assert.equal(destination,vi?'/jobs/teacher':'/jobs/teacher?lang=vi');
    }finally{switches.destroy();window.close();}
  }
});

test('expired jobs emit no posting and an English-only job keeps one canonical URL',async()=>{
  const expired=await request(createVacancyHandler(async()=>({...row,expires_on:'2000-01-01'})),'/jobs/teacher');
  assert.equal(expired.status,404);
  assert.doesNotMatch(expired.body,/JobPosting/);
  const english=await request(createVacancyHandler(async()=>({...row,title_vi:'',body_vi:''})),'/jobs/teacher?lang=vi');
  assert.match(english.body,/<html lang="en"/);
  assert.match(english.body,/rel="canonical" href="https:\/\/jobs.garyhome.vn\/jobs\/teacher"/);
  assert.doesNotMatch(english.body,/hreflang="vi"/);
});

test('the public catalogue matches discovery under a smaller server cap and without totals',async()=>{
 const source=(await readFile(new URL('../dist/jobs-backend.js',import.meta.url),'utf8')).replace(/^import .*$/gm,'').replace(/^export /gm,'');
 const rows=Array.from({length:205},(_,i)=>({slug:'post-'+String(i).padStart(3,'0'),title_en:'Teaching role'}));
 for(const legacy of [false,true]){
  const starts=[];
  const client=createJobsPublicClient(createClient,async input=>{
   const {pathname,searchParams}=new URL(input);
   if(legacy&&pathname.endsWith('jobs_public_catalogue'))return Response.json({code:'PGRST205'},{status:404});
   const from=Number(searchParams.get('offset')||0),page=rows.slice(from,from+100);
   starts.push(from);
   return Response.json(page,{headers:legacy?{}:{'Content-Range':from+'-'+(from+page.length-1)+'/'+rows.length}});
  });
  const context=vm.createContext({AbortSignal,createClient:()=>({}),createJobsPublicClient:()=>client,jobsConfig:{},...vacancyOptions});
  vm.runInContext(source,context);
  const catalogue=await context.publicContent();
  assert.deepEqual(starts,legacy?[0,100,200,205]:[0,100,200]);
  assert.deepEqual(Array.from(catalogue,r=>r.slug),(await readVacancyIndex(client,false)).map(r=>r.slug));
  assert.equal(catalogue.length,205);
 }
});

test('a returning tab checks a few columns and downloads the list again only after a change',async()=>{
 const source=(await readFile(new URL('../dist/jobs-backend.js',import.meta.url),'utf8')).replace(/^import .*$/gm,'').replace(/^export /gm,'');
 const row=n=>({id:'id-'+n,kind:'vacancy',title_en:'Role '+n,data:{hours:n},version:1,updated_at:'2026-12-0'+n,expires_on:'2027-02-01',vacancy_position:n});
 let rows=[row(1),row(2),row(3)],reads=[],refuseCheck=false;
 const client=createJobsPublicClient(createClient,async input=>{
  const columns=new URL(input).searchParams.get('select');reads.push(columns==='*'?'list':'check');
  if(columns!=='*'&&refuseCheck)return Response.json({code:'42703'},{status:400});
  const page=columns==='*'?rows:rows.map(item=>Object.fromEntries(columns.split(',').map(name=>[name,item[name]])));
  return Response.json(page,{headers:{'Content-Range':'0-'+(page.length-1)+'/'+page.length}});
 });
 const open=sessionStorage=>{const context=vm.createContext({AbortSignal,createClient:()=>({}),createJobsPublicClient:()=>client,jobsConfig:{},...vacancyOptions,...(sessionStorage?{sessionStorage}:{})});vm.runInContext(source,context);return context;};
 const saved=new Map(),storage={getItem:key=>saved.get(key)??null,setItem:(key,value)=>saved.set(key,value)};
 const load=async page=>{reads=[];return JSON.stringify(await page.publicContent());};

 let page=open(storage);
 assert.equal(await load(page),JSON.stringify(rows));assert.deepEqual(reads,['list']);
 assert.equal(await load(page),JSON.stringify(rows),'the same text, so the page is not drawn again');assert.deepEqual(reads,['check']);
 page=open(storage);await load(page);assert.deepEqual(reads,['check'],'a reload in the same tab keeps the list');

 for(const change of [
  ()=>{rows[1]={...rows[1],title_en:'Edited',version:2,updated_at:'2026-12-09'};},
  ()=>{rows[1]={...rows[1],data:{},updated_at:'2026-12-10'};},
  ()=>{rows[0]={...rows[0],expires_on:'2027-01-01'};},
  ()=>{rows=[{...rows[1],vacancy_position:1},{...rows[0],vacancy_position:2},rows[2]];},
  ()=>{rows=rows.slice(1);},
  ()=>{rows=[...rows,row(4)];},
  ()=>{rows=[];},
 ]){
  change();
  assert.equal(await load(page),JSON.stringify(rows));assert.deepEqual(reads,['check','list'],change.toString());
  await load(page);assert.deepEqual(reads,['check']);
 }

 refuseCheck=true;assert.equal(await load(page),JSON.stringify(rows));assert.deepEqual(reads,['check','list'],'a refused check falls back to the list');
 const full={getItem:()=>null,setItem(){throw new Error('QuotaExceededError');}};
 for(const blocked of [undefined,full]){page=open(blocked);await load(page);await load(page);assert.deepEqual(reads,['list']);}
});
