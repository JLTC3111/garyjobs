import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {bindFeedbackDom} from './helpers/feedback-dom.mjs';
import {staffPortal} from './helpers/jobs-staff-portal.mjs';
import { vacancyCard, vacancySlug, escapeText, safeLink } from '../dist/jobs-public-content.js';
import * as jobsSeo from '../dist/jobs-seo.js';
import {mountJobsPublicAccount} from '../dist/jobs-public-account.js';
import {mountSquishSwitches} from '../dist/squish-switch.js';
import {createHoloBackground} from '../dist/jobs-hero-background.js';
const html = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
const init = await readFile(new URL('../dist/jobs-theme-init.js', import.meta.url), 'utf8');
const app = (await readFile(new URL('../dist/app.js', import.meta.url), 'utf8')).split('\n').filter(line => !line.startsWith('import ')).join('\n');
const holoSwitch = '[data-squish-key="jobs-public-holographic"] > .squish-switch';
async function page({ stored = {}, dark = false, hour = 12, squish = false, path = '/', loadMosaic, records = [{kind:'location',slug:'hanoi',title_en:'Hanoi',title_vi:'Hà Nội'}] } = {}) {
  const dom = new JSDOM(html, { url: `https://jobs.garyhome.vn${path}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, query = {
    matches: dark,
    listeners: [],
    addEventListener(_, fn) { this.listeners.push(fn); },
    removeEventListener(_, fn) { this.listeners = this.listeners.filter(listener => listener !== fn); },
  };
  bindFeedbackDom(dom.window);
  // Unmount the animated counter while the fixture still owns the DOM globals.
  const close = w.close;
  w.close = () => {
    w.clearCounterValues(w.document, ['job-count-value']);
    close();
  };

  for (const [key,value] of Object.entries(stored)) w.localStorage.setItem(key,value);
  const motion = { ...query, matches: false, listeners: [] };
  w.matchMedia = name => name.includes('reduced-motion') ? motion : query;
  if (loadMosaic) w.createHoloBackground = () => createHoloBackground(loadMosaic);
  w.IntersectionObserver = class { observe() {} disconnect() {} };
  w.HTMLElement.prototype.scrollIntoView = function() {};
  w.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  w.HTMLDialogElement.prototype.close = function() { this.open = false; };
  Object.assign(w,jobsSeo);
 Object.assign(w, { mountGaryApps: element => { element.innerHTML='<details class="gary-apps-menu"><summary>Shared platforms</summary><a href="https://garyhome.vn/">Gary Home</a></details>';return { unmount() {} }; }, mountPhotoGallery: () => ({ unmount() {} }), mountGlassHero: () => ({ unmount() {}, update() {} }), vacancyCard, vacancySlug, escapeText, safeLink, publicContent: async () => records });
  w.Date.prototype.getHours = () => hour;
  w.eval(init);
  const switches=squish?mountSquishSwitches(w.document):null;
  vm.runInContext(app,dom.getInternalVMContext());
  mountJobsPublicAccount(w.document,{onAuthStateChange:callback=>callback('INITIAL_SESSION',null)});
  await new Promise(resolve=>setTimeout(resolve,10));
  return {dom,w,d:w.document,query,motion,switches};
}
test('Language and Holographic Background share one row and keep their state across translation', async () => {
  const h=await page({squish:true}),{d,w}=h;
  try {
    d.querySelector('#keyword').value='science';
    d.querySelector('#location').value='hanoi';
    d.querySelector('#jobs-preferences-trigger').click();
    const row=d.querySelector('#jobs-preferences-panel .jobs-preferences-switches');
    const [button,holographic]=row.querySelectorAll('button.squish-switch');
    assert.equal(button.parentElement.dataset.squishKey,'jobs-public-language');
    assert.equal(holographic,d.querySelector(holoSwitch));
    assert.equal(row.querySelector('[role=radiogroup]'),null);
    assert.equal(row.nextElementSibling.querySelector('[role=radiogroup]').getAttribute('aria-label'),'Appearance, Auto, currently light');
    assert.equal(d.activeElement,button);
    assert.equal(holographic.getAttribute('aria-label'),'Iridescent Background');
    holographic.click();
    assert.equal(holographic.getAttribute('aria-checked'),'false');
    button.focus();
    assert.equal(button.getAttribute('aria-checked'),'false');
    button.click();
    assert.equal(d.documentElement.lang,'vi');
    assert.equal(w.localStorage.getItem('gary-language'),'"vi"');
    assert.equal(d.querySelector('#jobs-preferences-panel').hidden,false);
    assert.equal(d.querySelector('#jobs-preferences-panel [role=switch]'),button);
    assert.equal(d.activeElement,button);
    assert.equal(button.getAttribute('aria-label'),'Dùng tiếng Việt');
    assert.equal(button.getAttribute('aria-checked'),'true');
    assert.equal(d.querySelector('.jobs-preferences-switches '+holoSwitch),holographic);
    assert.equal(holographic.getAttribute('aria-label'),'Quang Phổ');
    assert.equal(holographic.getAttribute('aria-checked'),'false');
    assert.equal(d.querySelector('#keyword').value,'science');
    assert.equal(d.querySelector('#location').value,'hanoi');
  } finally {h.switches.destroy();h.dom.window.close();}
});
test('the compact vacancy header shares Site Preferences, focus, and a separate reading style', async () => {
  const path='/jobs/science-teacher';
  let loads=0;
  const h=await page({squish:true,path,loadMosaic:async()=>{loads++;},records:[{kind:'vacancy',id:'fixture',slug:'science-teacher',title_en:'Science Teacher',title_vi:'Giáo viên khoa học',body_en:'Teach science.',body_vi:'Dạy khoa học.'}]}),{d,w}=h;
  try {
    const header=d.querySelector('#detail-dialog[open] #vacancy-public-header .site-header');
    assert.ok(header);
    assert.equal(d.querySelectorAll('.site-header').length,1);
    assert.ok(header.querySelector('.jobs-logo-light'));
    assert.ok(header.querySelector('.desktop-nav a[href="#opportunities"]'));
    assert.ok(header.querySelector('#public-account a[href="portal.html?access=staff"]'));
    assert.ok(d.querySelector('#detail-dialog [data-action=vacancy-listings]'));
    assert.equal(d.querySelector('.vacancy-workspace-header [data-squish-key]'),null);
    assert.equal(d.querySelector('#vacancy-theme'),null);
    header.querySelector('#jobs-preferences-trigger').click();
    const button=d.querySelector('#jobs-preferences-panel [data-squish-key="jobs-public-language"] [role=switch]');
    assert.ok(button);
    const style=d.querySelector('#vacancy-style');
    style.value='modern-slate';
    style.dispatchEvent(new w.Event('change',{bubbles:true}));
    button.focus();
    button.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
    assert.equal(w.location.pathname,path);
    assert.equal(d.querySelector('#dialog-title').textContent,'Giáo viên khoa học');
    assert.equal(d.querySelector('#vacancy-style').value,'modern-slate');
    assert.ok(d.querySelector('#detail-dialog[open] #jobs-preferences-panel').contains(button));
    assert.equal(d.activeElement,button);
    assert.equal(button.getAttribute('aria-checked'),'true');
    const appearance=d.querySelector('#detail-dialog[open] [role=radiogroup]');
    assert.equal(appearance.getAttribute('aria-label'),'Giao diện, Tự động, đang sáng');
    appearance.focus();
    appearance.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));
    assert.equal(w.location.pathname,path);
    assert.equal(w.garyJobsTheme.preference,'dark');
    assert.equal(d.querySelector('#vacancy-style').value,'modern-slate');
    assert.equal(button.getAttribute('aria-checked'),'true');
    assert.equal(d.activeElement,appearance);
    const holographic=d.querySelector(holoSwitch);
    assert.equal(holographic.getAttribute('aria-label'),'Quang Phổ');
    holographic.focus();
    holographic.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));
    assert.equal(holographic.getAttribute('aria-checked'),'false');
    assert.equal(w.localStorage.getItem('gary-jobs-holographic-background'),'false');
    assert.equal(loads,0);
  } finally {h.switches.destroy();h.dom.window.close();}
});
test('homepage Holo selects the two presets, persists Off, and yields to reduced motion', async () => {
  const changes=[];
  const key='gary-jobs-holographic-background';
  const loadMosaic=async()=>({
    mountHoloMosaic(host, props){
      assert.equal(host.id,'jobs-hero-mosaic');
      changes.push(['mount',props]);
      return {update: next=>changes.push(['update',next]),destroy:()=>changes.push(['destroy'])};
    }
  });
  const h=await page({squish:true,loadMosaic,records:[{kind:'vacancy',id:'fixture',slug:'science-teacher',title_en:'Science Teacher',body_en:'Teach science.'}]}),{w,d}=h;
  let offPreference;
  try {
    assert.deepEqual(changes,[['mount',{color:'#f4f6fb',metalColor:'#b9c8e2',spectrum:'full',lightMode:true}]]);
    w.setGaryJobsTheme('dark');
    assert.deepEqual(changes.at(-1),['update',{}]);
    d.querySelector('#job-grid [data-action=job]').click();
    assert.equal(w.location.pathname,'/jobs/science-teacher');
    assert.deepEqual(changes.at(-1),['destroy']);
    const returnedHome=new Promise(resolve=>w.addEventListener('popstate',resolve,{once:true}));
    d.querySelector('[data-action=vacancy-listings]').click();
    await returnedHome;
    assert.equal(w.location.pathname,'/');
    assert.deepEqual(changes.at(-1),['mount',{}]);
    d.querySelector('#jobs-preferences-trigger').click();
    const toggle=d.querySelector(holoSwitch);
    assert.equal(toggle.getAttribute('aria-label'),'Iridescent Background');
    toggle.click();
    assert.equal(toggle.getAttribute('aria-checked'),'false');
    offPreference=w.localStorage.getItem(key);
    assert.equal(offPreference,'false');
    assert.deepEqual(changes.at(-1),['destroy']);
    const count=changes.length;
    h.query.matches=false;
    w.setGaryJobsTheme('automatic');
    assert.equal(changes.length,count);
    toggle.click();
    await Promise.resolve();
    assert.equal(toggle.getAttribute('aria-checked'),'true');
    assert.equal(changes.at(-1)[0],'mount');
    h.motion.matches=true;
    h.motion.listeners.forEach(fn=>fn());
    assert.deepEqual(changes.at(-1),['destroy']);
    assert.equal(w.localStorage.getItem(key),'true');
  } finally {h.switches.destroy();h.dom.window.close();}
  const count=changes.length;
  const afterReload=await page({stored:{[key]:offPreference},loadMosaic});
  try {
    assert.equal(afterReload.d.querySelector('[data-action="holo-background"]').getAttribute('aria-checked'),'false');
    assert.equal(changes.length,count);
  } finally {afterReload.dom.window.close();}
});

test('Flexible Hours renders with a clock on vacancy cards and the detail view', async () => {
  const records=[
    {id:'flex',kind:'vacancy',slug:'flexible-teacher',title_en:'Flexible teacher',title_vi:'Giáo viên linh hoạt',body_en:'Teach English.',body_vi:'Dạy tiếng Anh.',data:{flexible_hours:true,hours:null}},
    {id:'fixed',kind:'vacancy',slug:'fixed-teacher',title_en:'Fixed teacher',data:{hours:60}},
    {id:'legacy',kind:'vacancy',slug:'legacy-teacher',title_en:'Legacy teacher',data:{hours:0}}
  ];
  const home=await page({records});
  const detail=await page({path:'/jobs/flexible-teacher?lang=vi',records});
  try {
    const [flex,fixed,legacy]=home.d.querySelectorAll('#job-grid .job-card');
    assert.equal(flex.querySelector('.job-tags span').textContent,'Flexible Hours');
    assert.ok(flex.querySelector('.job-tags span svg'));
    assert.equal(fixed.querySelector('.job-tags span').textContent,'60 hrs / month');
    assert.doesNotMatch(legacy.querySelector('.job-tags').textContent,/Flexible Hours|0 hrs/);
    const hours=detail.d.querySelector('.vacancy-hours');
    assert.equal(hours.textContent,'Giờ làm việc linh hoạt');
    assert.ok(hours.querySelector('svg[aria-hidden=true]'));
  } finally {detail.dom.window.close();home.dom.window.close();}
});

test('homepage category filters preserve the saved public vacancy sequence', async () => {
  const records = [
    ['fixture-third','Third vacancy','public'],
    ['fixture-second','Second vacancy','universities'],
    ['fixture-first','First vacancy','public'],
  ].map(([slug,title_en,category_slug],index)=>({
    id:slug,kind:'vacancy',slug,title_en,body_en:'Teach English.',
    vacancy_position:index+1,data:{category_slug,location_slug:'hanoi'},
  }));
  const h=await page({records});
  const titles=()=>[...h.d.querySelectorAll('#job-grid h3')].map(node=>node.textContent);
  try {
    assert.deepEqual(titles(),['Third vacancy','Second vacancy','First vacancy']);
    h.d.querySelector('#job-tabs [data-id=public]').click();
    assert.deepEqual(titles(),['Third vacancy','First vacancy']);
  } finally {h.dom.window.close();}
});

test('Jobs mounts the dashboard Squish Switch for signed-in staff and candidates', async () => {
  for (const access of ['staff','candidate']) {
    const h=await staffPortal({access,view:access==='staff'?'cms':'mine'});
    try {
      const selector='.jobs-portal-header #portal-language[role=switch]';
      const button=h.doc.querySelector(selector),route=h.w.location.search;
      assert.equal(h.doc.querySelector('#signed-panel').hidden,false);
      assert.equal(button.disabled,false);
      assert.equal(button.getAttribute('aria-checked'),'false');
      button.focus();
      await h.click(selector);
      assert.equal(h.doc.documentElement.lang,'vi');
      assert.equal(h.w.localStorage.getItem('gary-language'),'"vi"');
      assert.equal(button.getAttribute('aria-checked'),'true');
      assert.equal(button.getAttribute('aria-label'),'Dùng tiếng Việt');
      assert.equal(h.doc.activeElement,button);
      assert.equal(h.w.location.search,route);
    } finally {await h.close();}
  }
});
test('sliders open Site Preferences and the language control owns the globe', async () => {
  const h=await page(),{d,w}=h;
  try {
    assert.equal(d.querySelectorAll('#jobs-preferences-trigger').length,1);
    assert.equal(d.querySelectorAll('#gary-apps-header').length,1);
    assert.equal(d.querySelectorAll('#gary-apps-mobile').length,0);
    assert.equal(d.querySelectorAll('.language-button,[data-jobs-theme-select]').length,0);
    assert.equal(d.querySelectorAll('.jobs-preferences-panel fieldset').length,3);
    const trigger=d.querySelector('#jobs-preferences-trigger'),panel=d.querySelector('#jobs-preferences-panel');
    assert.equal(trigger.getAttribute('aria-controls'),panel.id);assert.equal(trigger.getAttribute('aria-haspopup'),'dialog');
    assert.equal(trigger.title,'Website preferences');
    assert.equal(trigger.getAttribute('aria-label'),trigger.title);
    assert.ok(trigger.querySelector('.jobs-preferences-icon[aria-hidden=true]'));
    assert.equal(trigger.querySelector('.jobs-language-icon'),null);
    const language=panel.querySelector('.jobs-language-icon').closest('legend');
    assert.equal(language.title,'Change language');
    assert.equal(language.textContent.trim(),'Language');
    assert.equal(panel.hidden,true);
    d.querySelector('.jobs-login-menu').open=true;d.querySelector('.gary-apps-menu').open=true;
    trigger.click();
    assert.equal(panel.hidden,false);assert.equal(trigger.getAttribute('aria-expanded'),'true');
    assert.equal(d.activeElement.dataset.language,'en');
    assert.equal(d.querySelector('.jobs-login-menu').open,false);assert.equal(d.querySelector('.gary-apps-menu').open,false);
    d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    assert.equal(panel.hidden,true);assert.equal(d.activeElement,trigger);
    trigger.click();d.querySelector('[data-action=close-preferences]').click();
    assert.equal(panel.hidden,true);assert.equal(d.activeElement,trigger);
    trigger.click();d.querySelector('[data-language=vi]').click();
    const translated=d.querySelector('#jobs-preferences-trigger');
    assert.equal(translated.title,'Tùy chọn website');
    assert.equal(translated.getAttribute('aria-label'),translated.title);
    assert.equal(d.querySelector('.jobs-language-icon').closest('legend').title,'Đổi ngôn ngữ');
  } finally {h.dom.window.close();}
});
test('outside pointer and Tab focus dismiss without stealing focus; inside choices remain usable', async () => {
  const h=await page(),{d,w}=h;
  try {
    const trigger=d.querySelector('#jobs-preferences-trigger'),panel=d.querySelector('#jobs-preferences-panel');trigger.click();
    d.querySelector('[data-jobs-theme-choice=dark]').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(panel.hidden,false);
    d.querySelector('[data-jobs-theme-choice=dark]').click();assert.equal(panel.hidden,false);
    d.querySelector('#keyword').focus();assert.equal(panel.hidden,true);assert.equal(d.activeElement.id,'keyword');
    trigger.click();d.querySelector('#main').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(panel.hidden,true);
    trigger.click();d.querySelector('[data-action=menu]').click();assert.equal(panel.hidden,true);assert.equal(d.querySelector('#mobile-nav').hidden,false);
  } finally {h.dom.window.close();}
});
test('mobile navigation keeps its menu icon mounted, destinations intact, and both calls to action full width', async () => {
  const h=await page({records:null}),{d,w}=h;
  try {
    const trigger=d.querySelector('.menu-toggle'),nav=d.querySelector('#mobile-nav');
    const menuIcon=trigger.querySelector('.jobs-menu-icon');
    assert.deepEqual([...menuIcon.querySelectorAll('path')].map(path=>path.getAttribute('d')),[
      'M7 5L17 5','M4 12L20 12','M7 19L17 19',
    ]);
    assert.equal(nav.hidden,true);
    assert.equal(nav.hasAttribute('inert'),true);
    trigger.click();
    assert.equal(nav.hidden,false);
    assert.equal(nav.inert,false);
    assert.equal(trigger.getAttribute('aria-expanded'),'true');
    assert.equal(trigger.querySelector('.jobs-menu-icon'),menuIcon);
    const links=[...nav.querySelectorAll('a')];
    assert.deepEqual(links.map(link=>link.getAttribute('href')),[
      '#opportunities','#questions','#life','https://visa.garyhome.vn/','#contact',
    ]);
    assert.ok(links.every(link=>link.querySelector('svg[aria-hidden=true]')&&link.textContent.trim()));
    assert.equal(links[3].target,'_blank');
    const [contact,apply]=nav.querySelectorAll('.mobile-nav-wide');
    assert.equal(contact,links[4]);
    assert.equal(apply.dataset.action,'apply');
    links[0].focus();
    links[0].dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    assert.equal(nav.hidden,true);
    assert.equal(nav.inert,true);
    assert.equal(d.activeElement,trigger);
    assert.equal(trigger.querySelector('.jobs-menu-icon'),menuIcon);
    assert.equal(trigger.getAttribute('aria-expanded'),'false');
    const sharedApps=d.querySelector('#gary-apps-header details');
    sharedApps.querySelector('summary').click();
    assert.equal(sharedApps.open,true);
    assert.ok(sharedApps.querySelector('a[href="https://garyhome.vn/"]'));
    trigger.click();
    apply.click();
    assert.equal(nav.hidden,true);
    assert.ok(d.querySelector('#detail-dialog[open] #application-form'));
  } finally {h.dom.window.close();}
});
test('public header menus open on mouse entry and close after the pointer leaves both surfaces', {timeout:3000}, async () => {
  const {w,d} = await page(), slot = d.querySelector('#gary-apps-header');
  let sharedApps;
  try {
    const bundle = await build({entryPoints:['dist/photo-gallery.js'],bundle:true,write:false,format:'iife',globalName:'jobsIslands',platform:'browser'});
    w.eval(`${bundle.outputFiles[0].text}\nwindow.jobsIslands = jobsIslands;`);
    slot.replaceChildren();
    await new Promise(resolve => {
      const observer = new w.MutationObserver(() => {
        if (!slot.querySelector('summary')) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(slot, {childList:true,subtree:true});
      sharedApps = w.jobsIslands.mountGaryApps(slot, {language:'en',className:'gary-apps-menu--header'});
    });
    const nextFrame = () => new Promise(resolve => w.requestAnimationFrame(resolve));
    const outside = d.querySelector('.desktop-nav');
    const timers = new Map();
    let serial = 0;
    w.setTimeout = callback => { const id = ++serial; timers.set(id, callback); return id; };
    w.clearTimeout = id => timers.delete(id);
    const pointer = (node, type, relatedTarget, pointerType = 'mouse') => {
      node.dispatchEvent(Object.assign(new w.MouseEvent(type, {relatedTarget}), {pointerType}));
    };
    for (const [button, content] of [
      ['#gary-apps-header summary', '#gary-apps-header .gary-apps-menu-panel'],
      ['#public-account summary', '#public-account .jobs-login-options'],
      ['#jobs-preferences-trigger', '#jobs-preferences-panel'],
      ['.menu-toggle', '#mobile-nav'],
    ]) {
      const trigger = d.querySelector(button), panel = d.querySelector(content);
      assert.ok(trigger && panel, button);
      const details = trigger.closest('details');
      const isOpen = () => details ? details.open : !panel.hidden;
      pointer(trigger, 'pointerenter', outside, 'touch');
      assert.equal(isOpen(), false, button);
      pointer(trigger, 'pointerenter', outside);
      assert.equal(isOpen(), true, button);
      assert.equal(d.activeElement, d.body, button);
      if (trigger.hasAttribute('aria-expanded')) {
        await nextFrame();
        assert.equal(trigger.getAttribute('aria-expanded'), 'true', button);
      }
      pointer(trigger, 'pointerleave', outside);
      assert.equal(timers.size, 1, button);
      pointer(panel, 'pointerenter', outside);
      assert.equal(timers.size, 0, button);
      pointer(panel, 'pointerleave', trigger);
      assert.equal(timers.size, 0, button);
      pointer(panel, 'pointerleave', outside);
      assert.equal(isOpen(), true, button);
      assert.equal(timers.size, 1, button);
      for (const close of timers.values()) close();
      timers.clear();
      assert.equal(isOpen(), false, button);
      pointer(trigger, 'pointerenter', outside);
      outside.dispatchEvent(new w.KeyboardEvent('keydown', {key:'Escape',bubbles:true}));
      assert.equal(isOpen(), false, button);
      assert.equal(d.activeElement, d.body, button);
    }
  } finally { sharedApps?.unmount(); w.close(); }
});

test('language changes retain open preferences, search state, theme and active focus', async () => {
  const h=await page(),{d,w}=h;
  try {
    d.querySelector('#keyword').value='science';d.querySelector('#location').value='hanoi';
    d.querySelector('#jobs-preferences-trigger').click();d.querySelector('[data-jobs-theme-choice=dark]').click();
    d.querySelector('[data-language=vi]').click();
    assert.equal(d.documentElement.lang,'vi');assert.equal(w.localStorage.getItem('gary-language'),'"vi"');
    assert.equal(d.querySelector('#jobs-preferences-panel').hidden,false);
    assert.equal(d.querySelector('#jobs-preferences-title').textContent,'Tùy chọn website');
    assert.equal(d.activeElement.dataset.language,'vi');
    assert.equal(d.querySelector('#keyword').value,'science');assert.equal(d.querySelector('#location').value,'hanoi');
    assert.equal(d.querySelector('[data-jobs-theme-choice=dark]').getAttribute('aria-pressed'),'true');
    assert.equal(d.querySelectorAll('#jobs-glass-hero').length,1);
    assert.ok(d.querySelector('a[href="portal.html?access=candidate"]'));assert.ok(d.querySelector('a[href="portal.html?access=staff"]'));
  } finally {h.dom.window.close();}
});
test('all language and appearance combinations persist independently across a fresh page', async () => {
  for (const language of ['en','vi']) for (const theme of ['light','dark','automatic']) {
    const h=await page({dark:true}),{d,w}=h;
    d.querySelector('#jobs-preferences-trigger').click();d.querySelector(`[data-language=${language}]`).click();d.querySelector(`[data-jobs-theme-choice=${theme}]`).click();
    const stored={'gary-language':w.localStorage.getItem('gary-language'),'gary-jobs-theme':w.localStorage.getItem('gary-jobs-theme')};
    const reloaded=await page({stored,dark:true});
    assert.equal(reloaded.d.documentElement.lang,language);
    assert.equal(reloaded.w.garyJobsTheme.preference,theme);
    assert.equal(reloaded.d.documentElement.dataset.jobsTheme,theme==='automatic'?'light':theme);
    assert.equal(reloaded.d.querySelector(`[data-jobs-theme-choice=${theme}]`).getAttribute('aria-pressed'),'true');
    assert.equal(reloaded.d.querySelector('#jobs-preferences-panel').hidden,true);
    h.dom.window.close();reloaded.dom.window.close();
  }
});
test('the preselected theme exposes the correct transparent logo variant immediately through CSS', async () => {
  const css=await readFile(new URL('../dist/jobs-public-theme.css',import.meta.url),'utf8');
  for (const theme of ['light','dark']) {
    const h=await page({stored:{'gary-jobs-theme':theme},dark:theme==='light'});
    try {
      const style=h.d.createElement('style');style.textContent=css;h.d.head.append(style);
      const light=h.d.querySelector('.jobs-logo-light'),dark=h.d.querySelector('.jobs-logo-dark');
      assert.equal(h.w.getComputedStyle(light).display,theme==='light'?'block':'none');
      assert.equal(h.w.getComputedStyle(dark).display,theme==='dark'?'block':'none');
      assert.equal(h.w.getComputedStyle(h.d.querySelector('.brand')).backgroundColor,'rgba(0, 0, 0, 0)');
      assert.equal(h.d.querySelector('.jobs-preferences-trigger').getAttribute('aria-label'),'Website preferences');
    } finally {h.dom.window.close();}
  }
});
test('theme Squish Switch offers three choices and migrates the legacy setting before rendering', async () => {
  const h=await page({squish:true,hour:22,stored:{'gary-jobs-theme':'system'}}),{d,w}=h;
  try {
    const theme=d.querySelector('#jobs-preferences-panel [role=radiogroup]');
    assert.equal(d.querySelectorAll('#jobs-preferences-panel [role=radiogroup]').length,1);
    assert.equal(theme.dataset.choice,'automatic');
    assert.equal(w.localStorage.getItem('gary-jobs-theme'),'automatic');
    assert.equal(theme.dataset.resolved,'dark');
    assert.equal(theme.getAttribute('aria-label'),'Appearance, Auto, currently dark');
    assert.equal(Number(theme.style.getPropertyValue('--ss-position')),1);
    assert.deepEqual([...theme.querySelectorAll('[role=radio]')].map(node=>node.textContent),['Light','Dark','Auto']);
    theme.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));
    assert.equal(w.localStorage.getItem('gary-jobs-theme'),'dark');
    assert.equal(theme.dataset.choice,'dark');
    assert.equal(d.querySelector('[data-jobs-theme-choice=dark]').getAttribute('aria-pressed'),'true');
    w.Date.prototype.getHours=()=>12;
    w.dispatchEvent(new w.Event('pageshow'));
    assert.equal(d.documentElement.dataset.jobsTheme,'dark');
    assert.equal(theme.dataset.choice,'dark');
    theme.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
    assert.equal(w.garyJobsTheme.preference,'automatic');
    assert.equal(d.documentElement.dataset.jobsTheme,'light');
    assert.equal(theme.dataset.resolved,'light');
    assert.equal(theme.getAttribute('aria-label'),'Appearance, Auto, currently light');
    d.documentElement.lang='vi';
    d.dispatchEvent(new w.CustomEvent('jobs:public-render'));
    assert.equal(theme.getAttribute('aria-label'),'Giao diện, Tự động, đang sáng');
    theme.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}));
    assert.equal(w.garyJobsTheme.preference,'light');
    w.Date.prototype.getHours=()=>22;
    w.dispatchEvent(new w.Event('pageshow'));
    assert.equal(d.documentElement.dataset.jobsTheme,'light');
    assert.equal(theme.dataset.choice,'light');
    w.Date.prototype.getHours=()=>12;
    theme.dispatchEvent(new w.KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
    assert.deepEqual([w.garyJobsTheme.preference,w.garyJobsTheme.resolved],['automatic','light']);
    assert.equal(theme.dataset.choice,'automatic');
    assert.equal(d.getElementById(theme.getAttribute('aria-activedescendant')).textContent,'Tự động');
    assert.equal(w.localStorage.getItem('gary-jobs-theme'),'automatic');
    w.Date.prototype.getHours=()=>18;
    w.dispatchEvent(new w.Event('pageshow'));
    assert.equal(w.garyJobsTheme.resolved,'dark');
  } finally {h.switches.destroy();h.dom.window.close();}
});

test('Squish Switch mirrors its glass, stretches further across two stops and restores the matte thumb', async () => {
  const h = await page({squish:true});
  try {
    const theme = h.d.querySelector('[data-squish-mode="theme"] [role="radiogroup"]');
    theme.querySelector('.squish-switch__track').getBoundingClientRect = () => ({ width: 248, height: 38 });
    let frame;
    h.w.requestAnimationFrame = callback => { frame = callback; return 1; };
    h.w.cancelAnimationFrame = () => { frame = null; };
    const measure = (key, side, destination) => {
      theme.dispatchEvent(new h.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      let elapsed = 0, peak = 1, recoil = 1;
      while (frame && elapsed < 480) {
        const tick = frame;
        frame = null;
        tick(elapsed);
        if (elapsed === 96) assert.equal(theme.dataset.glass, side);
        const scale = Number(theme.style.getPropertyValue('--ss-squish'));
        peak = Math.max(peak, scale);
        recoil = Math.min(recoil, scale);
        elapsed += 16;
      }
      assert.ok(elapsed - 16 >= 350 && elapsed - 16 <= 450);
      assert.ok(peak >= 1.2 && peak <= 1.35 && recoil < 1 && recoil >= .95);
      assert.equal(theme.dataset.glass, undefined);
      assert.equal(theme.style.getPropertyValue('--ss-squish'), '1');
      assert.equal(Number(theme.style.getPropertyValue('--ss-position')), destination);
      return peak;
    };
    const short = measure('ArrowLeft', 'left', .5);
    measure('End', 'right', 1);
    assert.ok(measure('Home', 'left', 0) > short);
  } finally { h.switches.destroy(); h.dom.window.close(); }
});
