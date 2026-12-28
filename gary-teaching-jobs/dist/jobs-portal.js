import {mountJobsMediaManagement} from './jobs-media-management.js';
import {createCandidateMediaAdapter,mountCandidateMedia,openPrivateMedia} from './jobs-candidate-media.js';
import {db,capabilities,collections,createCmsAdapter,createStaffAdapter,STAGES,STAGE_LABELS,unwrap,errorText,submitApplication,uploadCv,applicationList,transitionApplication} from './jobs-backend.js';
// Shared code contains no database credentials or cross-application authority.
import {jobsConfig} from './jobs-config.js';
import {mountCms} from './cms-foundation/index.js';
import {mountStaffManagement} from './jobs-staff-management.js';
import {showActionToast} from './action-toast.js';
import {createTalentAdapter} from './jobs-talent-data.js';
import {mountTalentPool} from './jobs-talent-pool.js';
import {mountApplications,forgetApplications} from './jobs-applications.js';
import {staffApplicationList,applicationCounts,applicationTotal} from './jobs-applications-data.js';
import {mountJobsAccountMenu} from './jobs-account-menu.js';
import {mountJobsProfileAvatar} from './jobs-profile-avatar.js';
import {mountLanguageSwitch} from './squish-switch.js';
import {createVacancyOrderWorkspace} from './jobs-vacancy-order-workspace.js';

const $=s=>document.querySelector(s),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function startLattice(target,{pattern,grid,label,cellSize=5,gap=2,fontSize=12,status=false,reserve=false}={}){
 const api=globalThis.garyLattice;if(!api||!target)return ()=>{};
 const slot=document.createElement('div');slot.className='lattice-slot';if(reserve)slot.dataset.reserve='';target.append(slot);
 const cancel=api.showDelayedLattice(slot,{pattern,grid,label,cellSize,gap,fontSize,status});
 return ()=>{cancel();if(slot.isConnected)slot.remove()};
}
function holdLattice(target,label){
 if(!target)return ()=>{};
 const slot=document.createElement('div');slot.className='lattice-slot';slot.dataset.reserve='';slot.dataset.latticeHold='';target.prepend(slot);
 const api=globalThis.garyLattice;if(!api)return ()=>{slot.remove()};
 const cancel=api.showDelayedLattice(slot,{pattern:'ripple',grid:4,label,cellSize:5,gap:2,fontSize:12,status:true});
 return ()=>{cancel();slot.remove()};
}
function workspaceBody(){return document.querySelector('#workspace-view [data-workspace-body]')||$('#workspace-view');}
let stopContentLattice=()=>{};
function holdContent(label){
 stopContentLattice();
 const stop=holdLattice($('#workspace-view'),label);
 let current=true;
 const cancel=()=>{if(!current)return;current=false;stop();if(stopContentLattice===cancel)stopContentLattice=()=>{};};
 stopContentLattice=cancel;return cancel;
}
const locale=()=>{try{return JSON.parse(localStorage.getItem('gary-language'))==='vi'?'vi':'en';}catch{return 'en';}};
const accessFromUrl=url=>url.searchParams.get('access')==='staff'||(!url.searchParams.has('access')&&['cms','vacancy-order','applications','talent','staff','storage'].includes(url.searchParams.get('view')))?'staff':'candidate';
let language=locale(),user=null,caps={},view=new URL(location.href).searchParams.get('view')||'',access=accessFromUrl(new URL(location.href)),page=1,selected=null,cms=null,staffPage=null,recovery=false,roster=[],generation=0,loading=true,capabilityError=false;
let currentViewUrl=location.href, staffCollection=collectionFromUrl(new URL(location.href));
let talentPage=null,applicationsPage=null,vacancyOrder=null;
const recoveryAccessKey='gary-jobs-recovery-access';
const initialAuthUrl=new URL(location.href);
const initialAuthHash=new URLSearchParams(initialAuthUrl.hash.slice(1));
const recoveryLinkType=initialAuthUrl.searchParams.get('type')||initialAuthHash.get('type');
let recoveryVerifying=false;
let pendingRecoveryToken=recoveryLinkType==='recovery'?(initialAuthUrl.searchParams.get('token_hash')||initialAuthHash.get('token_hash')):null;
const initialAuthCode=initialAuthUrl.searchParams.has('code');
const initialAuthError=initialAuthUrl.searchParams.get('error_code')||initialAuthHash.get('error_code');
if(pendingRecoveryToken||initialAuthCode||initialAuthError){
 try{
  const requested=localStorage.getItem(recoveryAccessKey);
  if(!initialAuthUrl.searchParams.has('access')&&['staff','candidate'].includes(requested))access=requested;
 }catch{}
}
function clearAuthLinkParameters(){
 const url=new URL(location.href),hash=new URLSearchParams(url.hash.slice(1));
 const fields=['token_hash','type','code','error','error_code','error_description','sb'];
 for(const field of fields)url.searchParams.delete(field);
 if(hash.has('token_hash')||hash.has('error_code')||hash.has('error')){
  for(const field of fields)hash.delete(field);
  url.hash=hash.toString();
 }
 if(url.href!==location.href)history.replaceState({},'',url);
 currentViewUrl=url.href;
}
if(pendingRecoveryToken)clearAuthLinkParameters();
const t=(en,vi)=>language==='vi'?vi:en;
const stageLabel=s=>STAGE_LABELS[s]?.[language==='vi'?1:0]||s;
function success(message){return showActionToast(document,message,{language});}
function status(message,error=false,retry=false){$('#portal-status').innerHTML=message?`<div class="jobs-alert ${error?'error':''}"><p>${esc(message)}</p>${retry?`<button id="portal-retry" type="button" data-action="retry">${t('Try again','Thử lại')}</button>`:''}</div>`:'';}
function renderChrome(){
 document.documentElement.lang=language;
 document.body.dataset.jobsStaff=String(!!user&&access==='staff'&&!loading&&!recovery&&!pendingRecoveryToken&&(caps.read||caps.recruit));
 document.title=`${access==='staff'?t('Staff portal','Cổng nhân viên'):t('Candidate portal','Cổng ứng viên')} | Vietnam English Teaching Jobs`;
 $('.skip-link').textContent=t('Skip to content','Chuyển đến nội dung');
 updateLanguageSwitch(language);
 profilePhoto.account(loading||recovery?null:user,caps.account);
 updateAccountMenu();
 const context=$('[data-portal-context]');
 if(context)context.textContent=access==='staff'?t('Staff','Nhân viên'):t('Candidate','Ứng viên');
 const portalAccess=$('#portal-access');
 portalAccess.setAttribute('aria-label',t('Choose your portal','Chọn cổng đăng nhập'));
 for(const [id,label] of [['candidate',t('Candidate','Ứng viên')],['staff',t('Staff','Nhân viên')]]){
  const button=portalAccess.querySelector(`[data-access="${id}"]`);
  button.textContent=label;
  if(access===id)button.setAttribute('aria-current','page');
  else button.removeAttribute('aria-current');
 }
 $('#portal-loading').textContent=t('Checking your session…','Đang kiểm tra phiên đăng nhập…');$('#portal-loading').hidden=!loading;
 $('#auth-panel').hidden=loading||!!user&&!recovery&&!pendingRecoveryToken;$('#signed-panel').hidden=loading||!user||recovery||!!pendingRecoveryToken;
 $('#account-summary').textContent=user?`${t('Signed in as','Đã đăng nhập bằng')} ${user.email||''} · ${access==='staff'?t('Staff portal','Cổng nhân viên'):t('Candidate portal','Cổng ứng viên')}`:'';
 $('#workspace-nav').setAttribute('aria-label',t('Workspace','Không gian làm việc'));
 document.dispatchEvent(new CustomEvent('jobs:staff-navigation'));
}
function deadline(promise){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('portal_timeout')),12000);})]).finally(()=>clearTimeout(timer));}
let candidateFilesPage,candidateFilesHost,mediaPage;
function clearWorkspace(keepNavigation=false){mediaPage?.destroy();mediaPage=null;candidateFilesPage?.destroy();candidateFilesPage=null;candidateFilesHost=null;cms?.destroy?.({force:true});cms=null;staffPage?.destroy();staffPage=null;talentPage?.destroy();talentPage=null;applicationsPage?.destroy();applicationsPage=null;vacancyOrder?.destroy();vacancyOrder=null;selected=null;page=1;if(!keepNavigation)$('#workspace-nav').replaceChildren();$('#workspace-view').replaceChildren();}
const mayLeave=()=>(cms?.canLeave?.()??true)&&(talentPage?.canLeave()??true)&&(applicationsPage?.canLeave()??true)&&(candidateFilesPage?.canLeave()??true)&&(mediaPage?.canLeave()??true)&&(vacancyOrder?.canLeave()??true);
function requestKey(vacancy){const key='jobs-request:'+user.id+':'+(vacancy||'general');try{let value=sessionStorage.getItem(key);if(!value){value=crypto.randomUUID();sessionStorage.setItem(key,value);}return value;}catch{return crypto.randomUUID();}}
async function guarded(task){const g=generation;try{return await task();}catch(e){if(g===generation){status(errorText(e,language),true);if(e?.code==='42501'||[401,403].includes(e?.status))schedulePermissionRefresh(true);}throw e;}}
function renderAuth(preserveForm=false){
 const previous=preserveForm?$('#auth-form'):null;
 const draft=previous?{email:previous.elements.email?.value,password:previous.elements.password?.value}:null;
 $('#auth-panel').hidden=loading||!!user&&!recovery&&!pendingRecoveryToken;
 if(!loading&&pendingRecoveryToken){
  $('#auth-panel').innerHTML=`<div class="jobs-auth-card"><h1>${t('Reset your password','Đặt lại mật khẩu')}</h1><p>${t('Confirm this email link to verify your request and choose a new password.','Xác nhận liên kết email để xác minh yêu cầu và chọn mật khẩu mới.')}</p><button class="primary" type="button" data-action="verify-recovery"${recoveryVerifying?' disabled':''}>${t('Continue to set password','Tiếp tục đặt mật khẩu')}</button></div>`;
  return;
 }
 if(user&&!recovery){$('#auth-panel').replaceChildren();return;}
 if(loading)return;
 const staff=access==='staff';
 $('#auth-panel').innerHTML=`<div class="jobs-auth-card"><p class="jobs-meta">${staff?t('FOR ASSIGNED TEAM MEMBERS','DÀNH CHO NHÂN VIÊN ĐƯỢC CẤP QUYỀN'):t('YOUR TEACHING JOURNEY','HÀNH TRÌNH GIẢNG DẠY CỦA BẠN')}</p><h1>${recovery?t('Set your new password','Đặt mật khẩu mới'):staff?t('Staff sign in','Đăng nhập nhân viên'):t('Candidate sign in','Đăng nhập ứng viên')}</h1><p>${recovery?t('Choose a new password of at least 12 characters.','Chọn mật khẩu mới có ít nhất 12 ký tự.'):staff?t('Use your existing Gary account to open your assigned Jobs content or recruitment workspace.','Dùng tài khoản Gary hiện có để mở không gian nội dung hoặc tuyển dụng Jobs được cấp quyền.'):t('Submit applications, keep your receipts and follow your recruitment progress.','Nộp hồ sơ, lưu mã tiếp nhận và theo dõi tiến độ tuyển dụng.')}</p><form id="auth-form">${!recovery?`<label>Email<input name="email" type="email" autocomplete="username" required maxlength="254"></label>`:''}<div class="jobs-password-control"><label for="jobs-auth-password">${recovery?t('New password','Mật khẩu mới'):t('Password','Mật khẩu')}</label><div class="jobs-password-field"><input id="jobs-auth-password" name="password" type="password" autocomplete="${recovery?'new-password':'current-password'}" ${recovery?'minlength="12"':''} maxlength="128" required><button type="button" class="jobs-password-toggle" data-action="password-visibility" aria-controls="jobs-auth-password" aria-pressed="false" aria-label="${t('Show password','Hiện mật khẩu')}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/><path class="jobs-password-slash" d="m3 3 18 18"/></svg></button></div></div><div class="jobs-row-actions"><button type="submit" class="primary"${recovery?' data-button-variant="save"':''}>${recovery?t('Save password','Lưu mật khẩu'):staff?t('Sign in to staff portal','Đăng nhập cổng nhân viên'):t('Sign in','Đăng nhập')}</button>${!recovery?`${!staff?`<button type="button" data-action="register">${t('Create candidate account','Tạo tài khoản ứng viên')}</button>`:''}<button type="button" data-action="reset">${t('Forgot password','Quên mật khẩu')}</button>`:''}</div></form><p class="jobs-meta">${recovery?t('You can sign in with this password after saving.','Bạn có thể đăng nhập bằng mật khẩu này sau khi lưu.'):staff?t('Ask a Jobs administrator to use Staff Management to assign content or recruitment access. New administrator access requires the Jobs owner. Home/Visa roles and candidate registration do not grant Jobs staff access.','Nhờ quản trị viên Jobs cấp quyền nội dung hoặc tuyển dụng trong Quản lý nhân viên. Quyền quản trị mới cần chủ sở hữu Jobs cấp. Quyền Home/Visa và đăng ký ứng viên không cấp quyền nhân viên Jobs.'):t('New accounts must confirm their email before applying. Already part of the team? Choose Staff portal above.','Tài khoản mới cần xác minh email trước khi ứng tuyển. Nếu là nhân viên, hãy chọn Cổng nhân viên ở trên.')}</p></div>`;
 if(draft){const form=$('#auth-form');if(form.elements.email)form.elements.email.value=draft.email||'';form.elements.password.value=draft.password||'';}
}
function collectionFromUrl(url){
 const destination=url.searchParams.get('collection');
 return collections.some(item=>item.kind===destination)?destination:'vacancy';
}
function applicationFromUrl(url=new URL(location.href)){
 const id=url.searchParams.get('application')||'';
 return /^[\w-]{1,64}$/.test(id)?id:'';
}
function writeWorkspaceRoute(method,applicationId=view==='applications'?applicationFromUrl():'',state={}){
 const url=new URL(location.href);
 url.searchParams.set('access',access);
 if(view)url.searchParams.set('view',view);else url.searchParams.delete('view');
 if(view==='cms'&&staffCollection!=='vacancy')url.searchParams.set('collection',staffCollection);
 else url.searchParams.delete('collection');
 if(applicationId)url.searchParams.set('application',applicationId);else url.searchParams.delete('application');
 if(url.href!==location.href)history[method](state,'',url);
 currentViewUrl=url.href;
}
function updateCmsNavigation(next){
 if(next)staffCollection=next.kind;
 vacancyOrder?.setVisible(view==='vacancy-order'||view==='cms'&&staffCollection==='vacancy');
 for(const button of document.querySelectorAll('#workspace-nav [data-action="staff-collection"]')){
  button.setAttribute('aria-current',view==='cms'&&button.dataset.collection===staffCollection?'page':'false');
 }
 for(const button of document.querySelectorAll('#workspace-nav [data-action="view"]'))button.setAttribute('aria-current',button.dataset.view===view?'page':'false');
 document.dispatchEvent(new CustomEvent('jobs:staff-navigation'));
}
function staffNavGroups(){
 const collectionsNav={
  vacancy:['Vacancies','Tin tuyển dụng','file-text'],
  employer:['Employers','Nhà tuyển dụng','building-2'],
  category:['Job Categories','Danh mục việc làm','layout-grid'],
  location:['Locations','Địa điểm','map-pin'],
  guide:['Guides','Cẩm nang','book-open-text'],
  faq:['FAQs','Câu hỏi thường gặp','circle-help']
 };
 const content=(...kinds)=>caps.read?kinds.filter(kind=>collections.some(item=>item.kind===kind)).map(id=>{
  const [en,vi,icon]=collectionsNav[id];
  return {id,collection:true,label:t(en,vi),icon};
 }):[];
 const recruitment=content('vacancy');
 if(!caps.read&&caps.role)recruitment.push({id:'vacancy-order',label:t('Vacancies','Tin tuyển dụng'),icon:'file-text'});
 if(caps.read||caps.recruit)recruitment.push({id:'applications',label:t('Applications','Hồ sơ ứng tuyển'),icon:'clipboard-list'},{id:'talent',label:t('Talent Pool','Nguồn ứng viên'),icon:'user-search'});
 return [
  ['recruitment',t('Recruitment','Tuyển dụng'),'briefcase-business',recruitment],
  ['directory',t('Directories','Danh mục'),'list-tree',content('employer','category','location')],
  ['knowledge',t('Guides & answers','Cẩm nang & giải đáp'),'library-big',content('guide','faq')],
  ['administration',t('Administration','Quản trị'),'shield-check',[...(caps.view_staff?[{id:'staff',label:t('Staff management','Quản lý nhân viên'),icon:'key-round'}]:[]),
   ...(caps.role?[{id:'storage',label:t('Storage & Media Management','Quản lý kho và tư liệu'),icon:'database'}]:[])]]
 ].filter(([, , ,items])=>items.length);
}
function renderStaffNavigation(nav){
 const groups=staffNavGroups();
 const existing=new Map([...nav.querySelectorAll(':scope > [data-jobs-nav-group]')].map(section=>[section.dataset.jobsNavGroup,section]));
 nav.querySelector(':scope > [data-action="view"]')?.remove();
 for(const [name,section] of existing)if(!groups.some(([id])=>id===name))section.remove();
 let previousGroup;
 for(const [name,label,icon,items] of groups){
  let section=existing.get(name);
  if(!section){
   section=document.createElement('section');section.dataset.jobsNavGroup=name;section.className='branched-menu__section';section.dataset.open='true';
   const id='jobs-nav-'+name;
   section.innerHTML='<button type="button" class="jobs-nav-group-toggle branched-menu__head" aria-expanded="true" aria-controls="'+id+'"><span class="branched-menu__label"></span><span class="branched-menu__chevron" aria-hidden="true"></span></button>'+
    '<div class="branched-menu__body" id="'+id+'" aria-hidden="false"><div class="branched-menu__fold"><div class="jobs-nav-items branched-menu__tree"></div></div></div>';
  }
  const nextGroup=previousGroup?previousGroup.nextElementSibling:nav.querySelector(':scope > [data-jobs-nav-group]');
  if(nextGroup!==section)nav.insertBefore(section,nextGroup);
  previousGroup=section;
  const heading=section.querySelector('.branched-menu__head');
  heading.dataset.branchedIcon=icon;
  const groupLabel=heading.querySelector('.branched-menu__label');
  if(groupLabel.textContent!==label)groupLabel.textContent=label;
  const tree=section.querySelector('.jobs-nav-items');
  const buttons=new Map([...tree.querySelectorAll('button')].map(button=>[button.dataset.collection||button.dataset.view,button]));
  for(const [id,button] of buttons)if(!items.some(item=>item.id===id))button.remove();
  let previousButton;
  for(const item of items){
   let button=buttons.get(item.id);
   if(!button){
    button=document.createElement('button');button.type='button';
    button.dataset.action=item.collection?'staff-collection':'view';
    button.dataset[item.collection?'collection':'view']=item.id;
    button.dataset.branchedIcon=item.icon;
    const text=document.createElement('span');text.className='jobs-nav-label branched-menu__label';button.append(text);
   }
   const nextButton=previousButton?previousButton.nextElementSibling:tree.querySelector('button');
   if(nextButton!==button)tree.insertBefore(button,nextButton);
   previousButton=button;
   button.setAttribute('aria-label',item.label);button.title=item.label;
   if(button.lastChild.textContent!==item.label)button.lastChild.textContent=item.label;
  }
 }
}
function nav(){
 const permitted=access==='staff'?[...(caps.read?['cms']:[]),...(caps.read||caps.recruit?['applications','talent']:[]),
  ...(!caps.read&&caps.role?['vacancy-order']:[]),...(caps.view_staff?['staff']:[]),...(caps.role?['storage']:[])]:['mine'];
 const requested=view;
 if(!permitted.includes(view)&&!(access==='candidate'&&view==='apply'))view=permitted[0]||'';
 $('#signed-panel').classList.toggle('jobs-staff-active',access==='staff'&&!!user&&(caps.read||caps.recruit));
 const navigation=$('#workspace-nav');
 if(access==='staff'){
  const collection=new URL(location.href).searchParams.get('collection');
  if((requested&&requested!==view)||(collection&&(view!=='cms'||collection!==staffCollection)))writeWorkspaceRoute('replaceState');
  renderStaffNavigation(navigation);
 }else{
  navigation.innerHTML='<button type="button" data-action="view" data-view="mine">'+t('My applications','Hồ sơ của tôi')+'</button>';
 }
 updateCmsNavigation();
}
async function openStaffCollection(destination){
 if(access!=='staff'||!caps.read||!collections.some(item=>item.kind===destination))return;
 if(view!=='cms'){setView('cms',undefined,destination);return;}
 const mounted=cms;
 await mounted?.ready;
 if(!mounted||cms!==mounted||destination===staffCollection)return;
 const stop=holdContent(destination==='vacancy'?t('Loading vacancies…','Đang tải tin tuyển dụng…'):t('Loading content…','Đang tải nội dung…'));
 try{
  // The CMS announces its selected collection as soon as it accepts navigation.
  const moved=mounted.navigate(destination);
  if(cms===mounted&&staffCollection===destination)writeWorkspaceRoute('pushState');
  await moved;
 }finally{stop();}
}
/** Opens a staff page. The ID is an application for Applications, or a candidate for Talent Pool. */
function setView(next, id='', destination=staffCollection){
 if(!mayLeave())return;
 const current=++generation;
 clearWorkspace(true);view=next;
 if(view==='cms')staffCollection=destination;
 writeWorkspaceRoute('pushState',view==='applications'?id:'');
 void renderView(id).catch(e=>{if(current===generation)status(errorText(e,language),true,true);});
}
function setAccess(next){
 if(next===access||recovery||!mayLeave())return;
 generation++;clearWorkspace();access=next;view='';status('');const u=new URL(location.href);u.searchParams.set('access',access);for(const name of ['view','collection','application'])u.searchParams.delete(name);if(access==='candidate'&&u.searchParams.has('vacancy'))view='apply';history.pushState({},'',u);currentViewUrl=u.href;
 document.dispatchEvent(new Event('jobs:portal-access'));
 if(pendingRecoveryToken){renderChrome();renderAuth();return;}
 void authenticate();
}
function placeVacancyOrder(body, readOnly){
 const host=document.createElement('div');
 host.className='jobs-vacancy-order';
 host.hidden=true;
 body.append(host);
 vacancyOrder=createVacancyOrderWorkspace(host,{db,unwrap,language,readOnly});
 vacancyOrder.setVisible(readOnly||staffCollection==='vacancy');
}
async function renderView(candidateId){
 if(!user)return;nav();
 const target=$('#workspace-view'),body=document.createElement('div');body.dataset.workspaceBody='';target.replaceChildren(body);
 let stopHold=()=>{};const hold=label=>{stopHold=holdContent(label);};
 try{
 if(access==='staff'&&(!caps.read&&!caps.recruit||capabilityError)){
  body.innerHTML=`<div class="jobs-auth-card"><h1>${capabilityError?t('Staff access could not be checked','Chưa thể kiểm tra quyền nhân viên'):t('Staff access not assigned','Chưa được cấp quyền nhân viên')}</h1><p>${capabilityError?t('We could not load your Jobs permissions. Check your connection and try again.','Chưa thể tải quyền Jobs của bạn. Kiểm tra kết nối rồi thử lại.'):t('You are signed in, but this account has no active Jobs staff assignment. Ask your Jobs administrator to assign content or recruitment access to this email.','Bạn đã đăng nhập nhưng tài khoản chưa có quyền nhân viên Jobs đang hoạt động. Hãy nhờ quản trị viên Jobs cấp quyền nội dung hoặc tuyển dụng cho email này.')}</p><div class="jobs-row-actions"><button type="button" data-action="retry">${t('Check access again','Kiểm tra lại quyền')}</button><button type="button" data-action="access" data-access="candidate">${t('Open candidate portal','Mở cổng ứng viên')}</button></div><p class="jobs-meta">${t('To use another assigned account, sign out above and sign in again.','Để dùng tài khoản khác đã được cấp quyền, đăng xuất ở trên rồi đăng nhập lại.')}</p></div>`;return;
 }
 if(access==='staff'&&['applications','talent'].includes(view)&&caps.recruit!==true){
  body.innerHTML=`<div class="jobs-auth-card"><h1>${view==='talent'?t('Talent Pool','Nguồn ứng viên'):t('Applications','Hồ sơ ứng tuyển')}</h1><p><strong>${t('You do not have permission to view this page.','Bạn không có quyền xem trang này.')}</strong></p><p>${t('It contains candidates’ private details, so it is open only to the Recruiter and Administrator roles. If you need access, ask a Jobs administrator to change your role.','Trang này chứa thông tin riêng tư của ứng viên nên chỉ mở cho vai trò Chuyên viên tuyển dụng và Quản trị viên. Nếu cần quyền xem, hãy nhờ quản trị viên Jobs đổi vai trò cho bạn.')}</p></div>`;
  return;
 }
 if(view==='vacancy-order'&&access==='staff'&&caps.role){
  placeVacancyOrder(body,true);
  return;
 }
 if(view==='storage'&&access==='staff'&&caps.role){
  const mountedAt=generation;const host=document.createElement('div');body.append(host);
  mediaPage=mountJobsMediaManagement(host,{db,language,owner:caps.manage_admins===true,allowed:()=>generation===mountedAt&&view==='storage'&&access==='staff'&&caps.manage_admins===true});
  await mediaPage.ready;return;
 }
 if(view==='cms'){
  if(!caps.read){body.textContent=t('Jobs content access is not assigned to this account.','Tài khoản này chưa được cấp quyền nội dung Jobs.');return;}
  const destination=staffCollection;
  hold(destination==='vacancy'?t('Loading vacancies…','Đang tải tin tuyển dụng…'):t('Loading content…','Đang tải nội dung…'));
  if(caps.role)placeVacancyOrder(body,false);
  const table=document.createElement('div');
  body.append(table);
  cms=mountCms(table,{appId:'jobs',appName:{en:'Vietnam English Teaching Jobs',vi:'Tuyển Dụng Dạy Tiếng Anh'},language,collections,adapter:createCmsAdapter(),initialDestination:destination,navigation:false,onNavigationChange:updateCmsNavigation,onNotice:(message,error)=>status(message,error)});
  await cms.ready;return;
 }
 if(view==='staff'){
  hold(t('Loading staff access…','Đang tải quyền nhân viên…'));
  staffPage=mountStaffManagement(body,{adapter:createStaffAdapter(),language,errorText,onNotice:(message,error,confirmed)=>confirmed?success(message):error?status(message,true):showActionToast(document,message,{language,tone:'info'})});
  await staffPage.ready;return;
 }
 if(view==='talent' && access==='staff' && caps.recruit===true){
  const mountedAt=generation;
  hold(t('Loading candidates…','Đang tải ứng viên…'));
  talentPage=mountTalentPool(body,{
   adapter:createTalentAdapter({db,unwrap,deadline,backend:jobsConfig.supabaseUrl,candidateMedia:createCandidateMediaAdapter(db)}),language,canPublish:caps.publish===true,
   allowed:()=>mountedAt===generation&&view==='talent'&&access==='staff'&&!!user&&caps.recruit===true,
   notify:success,openApplication:id=>setView('applications',id),candidateMedia:createCandidateMediaAdapter(db),candidateId
  });
  await talentPage.ready;return;
 }
 if(view==='apply'){hold(new URL(location.href).searchParams.has('vacancy')?t('Loading vacancy…','Đang tải tin tuyển dụng…'):t('Loading application form…','Đang tải mẫu ứng tuyển…'));await renderApplicationForm();return;}
 if(view==='applications'&&access==='staff'){
  const mountedAt=generation;
  applicationsPage=mountApplications(body,{
   adapter:createApplicationsAdapter(),stages:STAGES,stageLabels:STAGE_LABELS,roster,userId:user.id,language,applicationId:applicationFromUrl(),
   allowed:()=>mountedAt===generation&&view==='applications'&&access==='staff'&&!!user&&caps.recruit===true,
   notify:success,errorText,route:(id,method,state)=>writeWorkspaceRoute(method,id,state),openProfile:id=>setView('talent',id),
   onError:(error,message)=>{if(message)status(message,true);if(error?.code==='42501'||[401,403].includes(error?.status))schedulePermissionRefresh(true);},
   loading:(target,label,reserve)=>startLattice(target,{pattern:'ripple',grid:4,label,reserve})
  });
  await applicationsPage.ready;return;
 }
 await renderApplications();
 }finally{stopHold();}
}
async function renderApplicationForm(){
 const currentGeneration=generation;
 const target=workspaceBody(),vacancy=new URL(location.href).searchParams.get('vacancy');
 let job=null;if(vacancy){const r=await db.from('jobs_public_content').select('id,title_en,title_vi').eq('id',vacancy).eq('kind','vacancy').maybeSingle();job=unwrap(r);if(currentGeneration!==generation||!user)return;if(!job){target.innerHTML=`<p class="jobs-alert">${t('This vacancy is closed or unavailable.','Vị trí này đã đóng hoặc không còn khả dụng.')}</p>`;return;}}
 const profile=unwrap(await db.from('jobs_candidates').select('*').eq('id',user.id).maybeSingle())||{};if(currentGeneration!==generation||!user)return;
 target.innerHTML=`<h1 data-apply-text="heading"></h1><p data-apply-text="vacancy"></p>
  <form id="persistent-application" data-vacancy="${esc(job?.id||'')}">
   <div class="jobs-form-grid">
    <label><span data-apply-text="name"></span><input name="full_name" required minlength="2" maxlength="100" autocomplete="name" value="${esc(profile.full_name)}"></label>
    <label><span data-apply-text="email"></span><input type="email" value="${esc(user.email)}" disabled></label>
    <label><span data-apply-text="phone"></span><input name="phone" maxlength="60" value="${esc(profile.phone)}" autocomplete="tel"></label>
    <label><span data-apply-text="location"></span><input name="current_location" maxlength="200" value="${esc(profile.current_location)}"></label>
   </div>
   <label><span data-apply-text="message"></span><textarea name="message" maxlength="5000" rows="6"></textarea></label>
   <label><span data-apply-text="cv"></span><input type="file" name="cv" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"></label>
   <label class="consent"><input type="checkbox" name="consent" required><span data-apply-text="consent"></span></label>
   <button class="primary" type="submit" data-button-variant="confirm"><span data-apply-text="submit"></span></button>
  </form>`;
 // Keep the inputs (especially the selected CV) mounted when changing language.
 const labels={
  heading:['Apply with confidence','Ứng tuyển thuận tiện'],
  vacancy:job?[job.title_en||job.title_vi,job.title_vi||job.title_en]:['General introduction to the recruitment team','Giới thiệu chung với đội ngũ tuyển dụng'],
  name:['Full name','Họ và tên'],email:['Verified account email','Email tài khoản đã xác minh'],
  phone:['Phone / WhatsApp','Điện thoại / WhatsApp'],location:['Current location','Nơi đang sống'],
  message:['Experience, qualifications and questions','Kinh nghiệm, bằng cấp và câu hỏi'],
  cv:['CV (optional): PDF or DOCX, up to 10 MB','CV (không bắt buộc): PDF hoặc DOCX, tối đa 10 MB'],
  consent:['I agree to this site storing my application and documents for recruitment by the Jobs team. I understand these are not shared automatically with other Gary applications.','Tôi đồng ý để trang lưu hồ sơ và tài liệu phục vụ tuyển dụng bởi đội ngũ Jobs. Hồ sơ không tự động được chia sẻ với các ứng dụng Gary khác.'],
  submit:['Submit application','Nộp hồ sơ']
 };
 const translate=()=>target.querySelectorAll('[data-apply-text]').forEach(node=>{node.textContent=t(...labels[node.dataset.applyText]);});
 target.querySelector('#persistent-application').addEventListener('jobs:language',translate);
 translate();
}
function createApplicationsAdapter(){
 const media=createCandidateMediaAdapter(db),read=async request=>unwrap(await deadline(request));
 let photos;
 return {
  list:options=>deadline(staffApplicationList(options)),
  counts:options=>deadline(applicationCounts(options)),
  total:options=>deadline(applicationTotal(options)),
  async detail(id){
   const related=(table,limit)=>read(db.from(table).select('*').eq('application_id',id).order('created_at',{ascending:false}).limit(limit));
   const [application,events,documents,notes]=await Promise.all([
    read(db.from('jobs_applications').select('*,jobs_candidates(full_name,email,phone,current_location)').eq('id',id).single()),
    related('jobs_application_events',100),related('jobs_application_documents',100),related('jobs_recruitment_notes',20)
   ]);
   return {application,events,documents,notes};
  },
  transition:(id,stage,assignee,version)=>deadline(transitionApplication(id,stage,assignee,version)),
  addNote:(id,body)=>read(db.from('jobs_recruitment_notes').insert({application_id:id,body})),
  openDocument:item=>openDocument(item.object_path,item.storage_provider==='r2'?item.candidate_media_id:''),
  async photo(candidateId){
   photos??=media.enabled();
   return await photos?(await media.portraits([candidateId]))[0]?.url||'':'';
  }
 };
}
async function openDocument(path,mediaId){
 const actor=user?.id,g=generation;
 const url=mediaId?await createCandidateMediaAdapter(db).download(mediaId):unwrap(await db.storage.from(jobsConfig.cvBucket).createSignedUrl(path,60)).signedUrl;
 if(actor===user?.id&&g===generation)openPrivateMedia(document,url);
}
// "My applications" shows candidates their own records. Staff use jobs-applications.js.
const roleTitle=row=>row.vacancy_id===null&&row.vacancy_title==='General introduction'?t('General introduction','Giới thiệu chung'):row.vacancy_title;
async function renderApplications(){
 const target=workspaceBody();
 target.innerHTML=`<h1>${t('My applications','Hồ sơ của tôi')}</h1><div class="jobs-list" id="applications-list" aria-live="polite"></div><div class="jobs-pagination"><button data-action="previous" type="button">${t('Previous','Trước')}</button><span id="page-count"></span><button data-action="next" type="button">${t('Next','Tiếp')}</button></div><section id="application-detail"></section>`;
 candidateFilesHost??=document.createElement('div');
 target.querySelector('#applications-list').before(candidateFilesHost);
 if(candidateFilesPage)candidateFilesPage.setLanguage(language);
 else {
  const actor=user.id,g=generation;
  candidateFilesPage=mountCandidateMedia(candidateFilesHost,{adapter:createCandidateMediaAdapter(db),candidateId:actor,language,
   allowed:()=>generation===g&&user?.id===actor&&view==='mine',notify:success,
   onMutate:()=>{if(selected?.id)void guarded(()=>openApplication(selected.id,{scroll:false})).catch(()=>{});}});
 }
 await loadApplications();
}
let total=0,applicationsRequest=0;
async function loadApplications(){
 const currentGeneration=generation,request=++applicationsRequest,requestedPage=page;
 const list=$('#applications-list');
 const hasRows=!!list?.querySelector('.jobs-record');
 if(list&&!hasRows)list.querySelector('.jobs-empty')?.remove();
 const stop=startLattice(list,{pattern:'ripple',grid:4,label:t('Loading applications…','Đang tải hồ sơ…'),status:false,reserve:!hasRows});
 try{
 const r=await deadline(applicationList({page:requestedPage,candidateId:user.id}));
 if(currentGeneration!==generation||request!==applicationsRequest||!user)return;
 total=r.total;
 $('#applications-list').innerHTML=r.records.length?r.records.map(a=>`<article class="jobs-record"><header><div><h2>${esc(roleTitle(a))}</h2><p class="jobs-meta">${esc(a.receipt_code)} · ${new Date(a.created_at).toLocaleDateString(language==='vi'?'vi-VN':'en-GB')}</p></div><span class="jobs-stage">${stageLabel(a.stage)}</span></header><button data-action="open-application" data-id="${a.id}" type="button">${t('View application','Xem hồ sơ')}</button></article>`).join(''):`<div class="jobs-empty"><h2>${t('No applications yet','Bạn chưa có hồ sơ ứng tuyển')}</h2><p>${t('Your submitted applications and recruitment updates will appear here. Find an open vacancy or introduce yourself to the Jobs team.','Hồ sơ đã nộp và cập nhật tuyển dụng sẽ xuất hiện tại đây. Hãy tìm vị trí đang tuyển hoặc giới thiệu bản thân với đội ngũ Jobs.')}</p><div class="jobs-row-actions"><a class="jobs-link-button" href="./#opportunities">${t('Find vacancies','Tìm việc làm')}</a><a class="jobs-link-button" href="portal.html?access=candidate&view=apply">${t('Introduce yourself','Giới thiệu bản thân')}</a></div></div>`;
 $('#page-count').textContent=t(`Page ${requestedPage} · ${total} applications`,`Trang ${requestedPage} · ${total} hồ sơ`);$('[data-action="previous"]').disabled=requestedPage<=1;$('[data-action="next"]').disabled=requestedPage*20>=total;
 }catch(error){if(currentGeneration===generation&&request===applicationsRequest&&user)throw error;}
 finally{stop();}
}
let detailRequest;
async function openApplication(id,{scroll=true}={}){
 // A background refresh after saving A must not supersede a click on B.
 if(!scroll&&(selected?.id!==id||detailRequest?.id!==id))return;
 const g=generation,request=detailRequest={id},target=$('#application-detail');
 const current=()=>g===generation&&detailRequest===request&&target?.isConnected;
 const related=table=>db.from(table).select('*').eq('application_id',id).order('created_at',{ascending:false}).limit(100);
 let results;
 try{
  results=await Promise.all([db.from('jobs_applications').select('*').eq('id',id).single(),related('jobs_application_events'),related('jobs_application_documents')]);
 }catch(error){if(current())throw error;return;}
 if(!current())return;
 const [application,events,documents]=results.map(unwrap);
 // Assigning a recruiter repeats the current stage, which is not progress for the candidate.
 const progress=events.filter((event,index)=>event.stage!==events[index+1]?.stage);
 selected=application;
 target.innerHTML=`<article class="jobs-record"><h2>${esc(selected.receipt_code)}</h2><p>${esc(roleTitle(selected))} · <span class="jobs-stage">${stageLabel(selected.stage)}</span></p><pre>${esc(selected.message)}</pre><div class="jobs-detail-grid"><section><h3>${t('Progress','Tiến độ')}</h3><ol>${progress.map(e=>`<li>${stageLabel(e.stage)} · ${new Date(e.created_at).toLocaleString(language==='vi'?'vi-VN':'en-GB')}</li>`).join('')}</ol></section><section><h3>${t('Private documents','Tài liệu riêng tư')}</h3><ul>${documents.map(d=>`<li><button type="button" data-action="document" data-path="${esc(d.object_path)}" data-media-id="${esc(d.storage_provider==='r2'?d.candidate_media_id:'')}">${esc(d.file_name)}</button></li>`).join('')}</ul>${selected.candidate_id===user.id?`<form id="upload-cv"><label>${t('Attach CV: PDF or DOCX, up to 10 MB','Đính kèm CV: PDF hoặc DOCX, tối đa 10 MB')}<input type="file" name="cv" accept=".pdf,.docx" required></label><button type="submit" data-button-variant="confirm">${t('Upload privately','Tải lên riêng tư')}</button></form>`:''}</section></div></article>`;
 if(scroll)$('#application-detail').scrollIntoView({block:'start',behavior:'smooth'});
}
async function authenticate(){
 clearTimeout(authSyncTimer);
 const previousStaff=access==='staff'&&!recovery?user?.id:null;
 const g=++generation;clearWorkspace(Boolean(previousStaff));user=null;caps={};roster=[];capabilityError=false;loading=true;status('');renderChrome();
 try{
  const r=await deadline(db.auth.getUser());if(g!==generation)return;
  if(r.error&&r.error.name!=='AuthSessionMissingError')throw r.error;
  user=r.data?.user||null;
  if(previousStaff&&user?.id!==previousStaff){forgetApplications(window,previousStaff);$('#workspace-nav').replaceChildren();}
  if(user&&!recovery){
   try{const nextCaps=await deadline(capabilities());if(g!==generation)return;caps=nextCaps||{};}
   catch(e){if(g!==generation)return;capabilityError=true;status(t('Your Jobs permissions could not be loaded. Check your connection and try again.','Chưa thể tải quyền Jobs của bạn. Kiểm tra kết nối rồi thử lại.'),true,true);}
   if(access==='staff'&&caps.recruit){try{const nextRoster=unwrap(await deadline(db.rpc('jobs_staff_directory')));if(g!==generation)return;roster=nextRoster||[];}catch(e){if(g!==generation)return;status(errorText(e,language),true,true);}}
  }
  if(g!==generation)return;loading=false;renderChrome();renderAuth();
  if(user&&!recovery){if(access==='candidate'&&new URL(location.href).searchParams.has('vacancy'))view='apply';await deadline(renderView());}
 }catch(e){
  if(g!==generation)return;generation++;loading=false;if(!user)$('#workspace-nav').replaceChildren();renderChrome();renderAuth();
  status(e.message==='portal_timeout'?t('The portal is taking too long to respond. Check your connection and try again.','Cổng thông tin phản hồi quá lâu. Kiểm tra kết nối rồi thử lại.'):t('The portal could not be loaded. Check your connection and try again.','Chưa thể tải cổng thông tin. Kiểm tra kết nối rồi thử lại.'),true,true);
 }
}
const updateLanguageSwitch=mountLanguageSwitch($('#portal-language'),language,next=>{
 language=next;
 try{localStorage.setItem('gary-language',JSON.stringify(language));}catch{}
 renderChrome();renderAuth(true);
 if(user&&!loading&&!recovery&&!pendingRecoveryToken)nav();
 vacancyOrder?.setLanguage(language);
 if(cms)cms.setLanguage(language);
 else if(staffPage)staffPage.setLanguage(language);
 else if(talentPage)talentPage.setLanguage(language);
 else if(applicationsPage)applicationsPage.setLanguage(language);
 else if(mediaPage)mediaPage.setLanguage(language);
 else if(view==='apply'&&$('#persistent-application'))$('#persistent-application').dispatchEvent(new Event('jobs:language'));
 else if(!vacancyOrder&&user&&!loading&&!recovery&&!pendingRecoveryToken)void renderView().catch(e=>status(errorText(e,language),true,true));
});
let accountPhoto='';
function updateAccountMenu(){
 accountMenu.update({language,user:loading||recovery?null:user,caps,loading,photo:accountPhoto});
}
const accountMenu=mountJobsAccountMenu($('#portal-account'),{
 showGuest:false,
 canNavigate:mayLeave,
 editPhoto:trigger=>profilePhoto.open(trigger),
 async signOut(){
  const actor=user.id;
  unwrap(await deadline(db.auth.signOut({scope:'local'})));
  if(user?.id===actor)showSignedOut();
 },
});
const profilePhoto=mountJobsProfileAvatar($('#jobs-photo-dialog'),{
 db,language:()=>language,notify:success,
 onPhotoChange(url){accountPhoto=url;updateAccountMenu();},
});
function showSignedOut(){
 clearTimeout(authSyncTimer);
 if(user)forgetApplications(window,user.id);
 generation++;clearWorkspace();user=null;caps={};roster=[];recovery=false;loading=false;status('');renderChrome();renderAuth();
}
function beginPasswordRecovery(nextUser){
 if(!nextUser||recovery&&user?.id===nextUser.id)return;
 clearTimeout(authSyncTimer);generation++;clearWorkspace();
 pendingRecoveryToken=null;recovery=true;loading=false;user=nextUser;caps={};roster=[];
 if(new URL(location.href).searchParams.has('code'))clearAuthLinkParameters();
 status('');renderChrome();renderAuth();
}
async function confirmRecoveryLink(button){
 const token=pendingRecoveryToken;if(!token||recoveryVerifying||button.disabled)return;
 recoveryVerifying=true;button.disabled=true;
 try{
  const result=await deadline(db.auth.verifyOtp({token_hash:token,type:'recovery'}));
  if(result.error)throw result.error;
  if(!result.data?.session?.user)throw new Error('recovery_session_missing');
  beginPasswordRecovery(result.data.session.user);
 }catch(error){
  if([400,403].includes(error?.status)||error?.code==='otp_expired'||error?.message==='recovery_session_missing'){
   pendingRecoveryToken=null;user=null;loading=false;renderChrome();renderAuth();
   status(t('This password reset link is invalid or expired. Request a new one.','Liên kết đặt lại mật khẩu đã hết hạn hoặc không hợp lệ. Hãy yêu cầu liên kết mới.'),true);
  }else status(errorText(error,language),true);
 }finally{recoveryVerifying=false;if(pendingRecoveryToken)renderAuth();else if(button.isConnected)button.disabled=false;}
}
document.addEventListener('click',event=>{
 const b=event.target.closest('[data-action]');if(!b)return;const action=b.dataset.action;
 if(action==='verify-recovery'){void confirmRecoveryLink(b);return;}
 if(action==='password-visibility'){
  const input=$('#jobs-auth-password');if(!input)return;
  const reveal=input.type==='password';input.type=reveal?'text':'password';
  b.setAttribute('aria-pressed',String(reveal));b.setAttribute('aria-label',reveal?t('Hide password','Ẩn mật khẩu'):t('Show password','Hiện mật khẩu'));
 }
 if(action==='access')setAccess(b.dataset.access);
 if(action==='retry')void authenticate();
 if(action==='view')setView(b.dataset.view);
 if(action==='staff-collection')void openStaffCollection(b.dataset.collection).catch(e=>status(errorText(e,language),true));
 if(action==='previous'&&page>1){page--;void guarded(loadApplications).catch(()=>{});}
 if(action==='next'&&page*20<total){page++;void guarded(loadApplications).catch(()=>{});}
 if(action==='open-application')void guarded(()=>openApplication(b.dataset.id)).catch(()=>{});
 if(action==='document')void guarded(()=>openDocument(b.dataset.path,b.dataset.mediaId)).catch(()=>{});
 if(action==='register'||action==='reset')void guarded(async()=>{
  const f=$('#auth-form');if(!f||recovery||action==='register'&&access==='staff')return;if(action==='register'&&!f.reportValidity())return;if(action==='register'&&f.elements.password.value.length<12){status(t('Use at least 12 characters for a new password.','Mật khẩu mới cần có ít nhất 12 ký tự.'),true);return;}const email=f.elements.email.value;if(!email||!f.elements.email.checkValidity()){f.elements.email.reportValidity();return;}
  b.disabled=true;const stopConnection=startLattice(f,{pattern:'dots',grid:3,label:t('Connecting securely…','Đang kết nối an toàn…'),status:true});try{const redirect=new URL('./portal.html',location.href).href;
   if(action==='register'){unwrap(await db.auth.signUp({email,password:f.elements.password.value,options:{emailRedirectTo:redirect}}));status(t('Check your email to confirm your account, then sign in.','Kiểm tra email để xác minh tài khoản, sau đó đăng nhập.'));}
   else {unwrap(await db.auth.resetPasswordForEmail(email,{redirectTo:redirect}));try{localStorage.setItem(recoveryAccessKey,access);}catch{}status(t('If this account exists, a recovery email will arrive shortly.','Nếu tài khoản tồn tại, email khôi phục sẽ sớm được gửi.'));}
  }finally{b.disabled=false;stopConnection();}
 }).catch(()=>{});
});
document.addEventListener('submit',event=>{
 const form=event.target;if(!['auth-form','persistent-application','upload-cv'].includes(form.id))return;event.preventDefault();const button=form.querySelector('button[type="submit"]');if(button?.disabled)return;const data=new FormData(form);
 void guarded(async()=>{
  const actor=user?.id,currentGeneration=generation;
  if(button)button.disabled=true;
  try{
   if(form.id==='auth-form'){
    const stopConnection=startLattice(form,{pattern:'dots',grid:3,label:t('Connecting securely…','Đang kết nối an toàn…'),status:true});
    try{
    if(recovery){unwrap(await deadline(db.auth.updateUser({password:String(data.get('password'))})));recovery=false;try{localStorage.removeItem(recoveryAccessKey);}catch{}success(t('Password saved.','Đã lưu mật khẩu.'));await authenticate();}
    else{unwrap(await deadline(db.auth.signInWithPassword({email:String(data.get('email')),password:String(data.get('password'))})));await authenticate();}
    }finally{stopConnection();}
   }
   if(form.id==='persistent-application'){
    const vacancy=form.dataset.vacancy||null,cv=data.get('cv');if(cv?.size) {const {validateCv}=await import('./jobs-backend.js');validateCv(cv);}
    const r=await submitApplication({vacancyId:vacancy,profile:{full_name:data.get('full_name'),phone:data.get('phone'),current_location:data.get('current_location'),consent:data.get('consent')==='on'},message:String(data.get('message')||''),requestId:requestKey(vacancy)});
    if(actor!==user?.id)return;
    success(t(`Application saved. Receipt: ${r.receipt_code}.`,`Đã lưu hồ sơ. Mã tiếp nhận: ${r.receipt_code}.`));
    let uploaded=true;if(cv?.size){try{await uploadCv(r,cv);}catch{uploaded=false;}}
    if(actor!==user?.id)return;
    if(cv?.size&&uploaded)success(t('Private CV saved.','Đã lưu CV riêng tư.'));
    try{sessionStorage.removeItem('jobs-request:'+user.id+':'+(vacancy||'general'));}catch{}
    const u=new URL(location.href);u.searchParams.delete('vacancy');u.searchParams.set('view','mine');history.replaceState({},'',u);currentViewUrl=u.href;view='mine';await renderView();
    if(!uploaded)status(t('Your CV upload failed; open your application to retry.','Tải CV thất bại; mở hồ sơ để thử lại.'),true);
   }
   if(form.id==='upload-cv'){const id=selected.id;await uploadCv(selected,data.get('cv'));if(actor!==user?.id||currentGeneration!==generation)return;status('');success(t('Private CV saved.','Đã lưu CV riêng tư.'));void candidateFilesPage?.refresh();await openApplication(id,{scroll:false});}
  }finally{if(button?.isConnected)button.disabled=false;}
 }).catch(()=>{});
});
window.addEventListener('popstate',()=>{
 const nextUrl=new URL(location.href);
 // Going between the list and an application stays on the page, so nothing reloads and notes being written are kept.
 if(applicationsPage&&access==='staff'&&accessFromUrl(nextUrl)==='staff'&&nextUrl.searchParams.get('view')==='applications'){
  currentViewUrl=nextUrl.href;applicationsPage.show(applicationFromUrl(nextUrl));return;
 }
 if(!mayLeave()||pendingRecoveryToken||recovery){history.pushState({},'',currentViewUrl);return;}
 const nextAccess=accessFromUrl(nextUrl),sameStaffSession=access==='staff'&&nextAccess==='staff'&&user&&!loading&&!recovery;
 access=nextAccess;view=nextUrl.searchParams.get('view')||'';staffCollection=collectionFromUrl(nextUrl);currentViewUrl=nextUrl.href;
 if(sameStaffSession){
  const current=++generation;
  clearWorkspace(true);
  void renderView().catch(e=>{if(current===generation)status(errorText(e,language),true,true);});
  schedulePermissionRefresh();
  return;
 }
 void authenticate();
});
let permissionRefreshTimer,permissionRefreshing=false,permissionDenied=false;
function schedulePermissionRefresh(denied=false){
 if(!user||recovery||pendingRecoveryToken)return;permissionDenied ||= denied;if(permissionRefreshing)return;
 clearTimeout(permissionRefreshTimer);permissionRefreshTimer=setTimeout(()=>{const force=permissionDenied;permissionDenied=false;void refreshPermissions(force)},0);
}
async function refreshPermissions(denied=false){
 if(permissionRefreshing||loading||!user||recovery||pendingRecoveryToken)return;
 permissionRefreshing=true;const g=generation,id=user.id;
 try{
  const identity=await deadline(db.auth.getUser());if(g!==generation)return;
  if(identity.error){if([401,403].includes(identity.error.status)||['AuthSessionMissingError','AuthInvalidJwtError'].includes(identity.error.name)||['session_not_found','user_banned','user_not_found','bad_jwt'].includes(identity.error.code)){generation++;clearWorkspace();forgetApplications(window,id);user=null;caps={};roster=[];loading=false;renderChrome();renderAuth();}else if(denied||permissionDenied){generation++;clearWorkspace();caps={};roster=[];capabilityError=true;await renderView();}return;}
  if(identity.data?.user?.id!==id){await authenticate();return;}
  const next=await deadline(capabilities());if(g!==generation)return;
  const keys=['role','read','edit','publish','media','recruit','view_staff','manage_staff','manage_admins'];
  if(denied||permissionDenied||keys.some(key=>(next?.[key]??null)!==(caps?.[key]??null)))await authenticate();
  else profilePhoto.refresh();
 }catch(e){if(g===generation&&(denied||permissionDenied||e?.code==='42501'||[401,403].includes(e?.status))){generation++;clearWorkspace();caps={};roster=[];capabilityError=true;loading=false;renderChrome();await renderView();}}
 finally{permissionRefreshing=false;permissionDenied=false;}
}
window.addEventListener('focus',()=>schedulePermissionRefresh());
window.addEventListener('pageshow',()=>schedulePermissionRefresh());
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')schedulePermissionRefresh();});
window.addEventListener('jobs:access-denied',()=>schedulePermissionRefresh(true));
let authSyncTimer;
db.auth.onAuthStateChange((event,session)=>{
 if(event==='PASSWORD_RECOVERY'){beginPasswordRecovery(session?.user);return;}
 if(pendingRecoveryToken)return;
 if(event==='SIGNED_OUT'){showSignedOut();return;}
 // The explicit bootstrap read also handles INITIAL_SESSION.
 if(!['SIGNED_IN','TOKEN_REFRESHED','USER_UPDATED'].includes(event)||recovery)return;
 // Supabase may emit SIGNED_IN again on tab focus. Keep an active editor intact.
 if(session?.user?.id===user?.id&&!loading){schedulePermissionRefresh();return;}
 if(user&&session?.user?.id!==user.id){generation++;loading=true;renderChrome();}
 clearTimeout(authSyncTimer);authSyncTimer=setTimeout(()=>void authenticate(),0);
});
renderChrome();
if(pendingRecoveryToken){loading=false;renderChrome();renderAuth();}
else void authenticate().then(()=>{
 if(recovery)return;
 if(initialAuthError){
  clearAuthLinkParameters();
  status(t('This password reset link is invalid or expired. Request a new one.','Liên kết đặt lại mật khẩu đã hết hạn hoặc không hợp lệ. Hãy yêu cầu liên kết mới.'),true);
 }else if(initialAuthCode&&new URL(location.href).searchParams.has('code')){
  clearAuthLinkParameters();
  status(t('This email link could not be verified in this browser. Request a new password reset link here.','Không thể xác minh liên kết email trong trình duyệt này. Hãy yêu cầu liên kết đặt lại mật khẩu mới tại đây.'),true);
 }
});
