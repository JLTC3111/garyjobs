import {jobsMediaRequest} from './jobs-media-api.js';
import {HoldToCleanup,HoldToDelete} from './hold-to-confirm.js';
import {branchedIconHref} from './branched-menu.js';
import {mountVacancyStorageManagement} from './jobs-vacancy-storage.js';

const pageSize=30,svgNamespace='http://www.w3.org/2000/svg';
const pageTitle=language=>language==='vi'?'Quản lý kho lưu trữ và tư liệu':'Storage & Media Management';
const accessNotice=language=>language==='vi'
  ?['Mục này không mở cho bất kỳ vai trò nhân viên nào.','Mục này bao gồm mọi tệp đã lưu của trang, kể cả CV và ảnh của ứng viên. Tệp đã xóa tại đây không thể khôi phục. Chỉ chủ sở hữu Jobs mới có thể mở.']
  :['This section is off-limits to all staff roles.','It covers every stored file on the site, including candidates’ CVs and photos, and a file deleted here cannot be recovered. Only a Jobs owner can open it.'];

// Describes jobs-media, jobs-vacancy-image and their schedules in supabase/ops. Update it when those change.
function createCleanupFlow(doc,language,open=false){
  const t=(en,vi)=>language==='vi'?vi:en;
  const node=(tag,className,...children)=>{const item=doc.createElement(tag);if(className)item.className=className;item.append(...children);return item;};
  const icon=name=>{
    const svg=doc.createElementNS(svgNamespace,'svg'),use=doc.createElementNS(svgNamespace,'use');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');use.setAttribute('href',branchedIconHref(name));svg.append(use);return svg;
  };
  const step=(name,title,...text)=>node('div','jobs-cleanup-step',icon(name),node('strong','',title),node('p','',...text));
  const branches=(...steps)=>node('div','jobs-cleanup-branches',...steps);
  const next=content=>node('li','',icon('arrow-down'),content);
  const steps=node('ol','',
    node('li','',branches(
      step('mouse-pointer',t('Manual cleanup','Dọn tệp thủ công'),t('“Hold to clean up” button. Jobs owners only.','Nút “Giữ để dọn tệp”. Chỉ dành cho chủ sở hữu Jobs.')),
      step('clock',t('Scheduled cleanup','Dọn tệp theo lịch'),t('Every 15 minutes. Vacancy photos every hour.','Mỗi 15 phút. Riêng ảnh tuyển dụng mỗi giờ.')))),
    next(step('zap',t('Cleanup workers','Tác vụ dọn tệp'),node('code','','jobs-vacancy-image'),t(' for vacancy photos, ',' cho ảnh tuyển dụng, '),node('code','','jobs-media'),t(' for all other files.',' cho các tệp còn lại.'))),
    next(step('file-check',t('Usage checks','Kiểm tra sử dụng'),t('Whether each file is in use, and how long ago it was uploaded.','Tệp có đang được sử dụng không và đã được tải lên bao lâu.'))),
    next(branches(
      step('shield-check',t('Kept','Được giữ lại'),t('Files used by an application, an account, a draft or a published vacancy.','Tệp đang dùng trong hồ sơ ứng tuyển, tài khoản, bản nháp hoặc tin đã đăng.')),
      step('clock',t('Held for 7 days','Lưu giữ 7 ngày'),t('Uploads that were never finished or used, usually after 24 hours, and replaced account photos. They wait in a private R2 bucket.','Tệp tải lên chưa hoàn tất hoặc chưa từng được dùng, thường sau 24 giờ, và ảnh tài khoản đã được thay thế. Các tệp này chờ trong kho R2 riêng tư.')),
      step('trash-2',t('Permanent deletion','Xóa vĩnh viễn'),t('After the 7 days. Files someone deleted, such as a photo removed from a vacancy, and unused files still in Supabase are removed straight away.','Sau 7 ngày. Tệp đã được người dùng xóa, chẳng hạn ảnh gỡ khỏi tin tuyển dụng, và tệp không còn dùng trong Supabase sẽ bị xóa ngay.')),
      step('file-question-mark',t('Needs review','Cần rà soát'),t('Files that do not match the site’s records. Cleanup never removes them.','Tệp không khớp với dữ liệu của trang. Quy trình này không bao giờ xóa các tệp đó.')))),
    next(step('clipboard-list',t('Deletion history','Lịch sử xóa'),t('Lists completed removals. A failed removal is tried again later.','Ghi lại các lượt xóa đã hoàn tất. Lượt xóa thất bại sẽ được thử lại sau.'))));
  steps.setAttribute('role','list');
  const flow=node('details','jobs-storage-panel jobs-cleanup-flow',node('summary','',t('How cleanup works','Quy trình dọn tệp')),steps);
  flow.open=open;
  return flow;
}

function mountOffLimits(root,language){
  const doc=root.ownerDocument;
  function render(){
    const [title,reason]=accessNotice(language),open=root.querySelector('.jobs-cleanup-flow')?.open;
    const card=doc.createElement('div');card.className='jobs-auth-card';
    card.innerHTML='<h1></h1><p><strong></strong></p><p></p>';
    card.children[0].textContent=pageTitle(language);card.querySelector('strong').textContent=title;card.children[2].textContent=reason;
    card.append(createCleanupFlow(doc,language,open));root.replaceChildren(card);
  }
  render();
  return {ready:Promise.resolve(),canLeave:()=>true,setLanguage(value){language=value;render();},destroy(){root.replaceChildren();}};
}

/** The tools need `owner`. Everyone else gets the off-limits message, and nothing is requested. */
export function mountJobsMediaManagement(root,{db,language='en',owner=false,allowed=()=>true}) {
  root.classList.add('jobs-media-management');
  if(!owner)return mountOffLimits(root,language);
  const doc=root.ownerDocument,t=(en,vi)=>language==='vi'?vi:en;
  let report=null,bucket='',view='inventory',query='',offset=0,disposed=false,busy=false,message='',failed=false;
  const active=()=>!disposed&&root.isConnected&&allowed();
  const number=value=>new Intl.NumberFormat(language==='vi'?'vi-VN':'en',{maximumFractionDigits:2}).format(value);
  const bytes=value=>value==null?'—':value<1024?number(value)+' B':value<1048576?number(value/1024)+' KiB':value<1073741824?number(value/1048576)+' MiB':number(value/1073741824)+' GiB';
  const time=value=>value?new Date(value).toLocaleString(language==='vi'?'vi-VN':'en-GB'):'—';
  const element=(tag,text,classes)=>{const node=doc.createElement(tag);if(text!==undefined)node.textContent=text;if(classes)node.className=classes;return node;};
  function button(label,callback,variant='view'){
    const node=element('button',label);node.type='button';node.dataset.buttonVariant=variant;node.disabled=busy;node.addEventListener('click',callback);return node;
  }
  const top=element('div',undefined,'jobs-media-section'),vacancyHost=element('div'),main=element('div',undefined,'jobs-media-section jobs-media-files');
  let flow=createCleanupFlow(doc,language);
  root.replaceChildren(top,vacancyHost,flow,main);
  const vacancyPanel=mountVacancyStorageManagement(vacancyHost,{db,language,allowed});
  const views=()=>({inventory:t('Inventory','Kiểm kê'),recovery:t('Recovery & deletion queue','Hàng đợi khôi phục và xóa'),missing:t('Missing files','Tệp bị thiếu'),review:t('Needs review','Cần rà soát'),history:t('Deletion history','Lịch sử xóa')});
  const status=()=>({active:t('Active','Đang sử dụng'),published:t('Published','Đã xuất bản'),draft:t('Draft','Bản nháp'),recoverable:t('Recoverable','Có thể khôi phục'),
    pending:t('Pending upload','Chờ tải lên'),deleting:t('Deletion pending','Chờ xóa'),quarantining:t('Moving to deletion bucket','Đang chuyển vào kho xóa'),quarantined:t('Scheduled for deletion','Đã lên lịch xóa'),
    retired:t('Replaced','Đã thay thế'),abandoned:t('Abandoned','Bị bỏ dở'),missing:t('Missing','Bị thiếu'),mismatch:t('Identity mismatch','Tệp không khớp'),
    unregistered:t('Unregistered','Chưa đăng ký'),deleted:t('Permanently deleted','Đã xóa vĩnh viễn'),expired:t('Retention expired','Hết hạn lưu trữ')});
  const kind=()=>({vacancy:t('Vacancy image','Ảnh tuyển dụng'),cv:'CV',portrait:t('Candidate photo','Ảnh ứng viên'),document:t('Candidate document','Tài liệu ứng viên'),avatar:t('Account photo','Ảnh tài khoản'),candidate:t('Candidate file','Tệp ứng viên'),unregistered:t('Unregistered object','Tệp chưa đăng ký')});

  async function reload(){
    const result=await jobsMediaRequest(db,{action:'catalogue',bucket,view,query,offset});
    if(!result||!Array.isArray(result.items)||!Array.isArray(result.buckets))throw new Error('invalid_report');
    if(offset>0&&offset>=result.total){offset=Math.max(0,Math.floor((result.total-1)/pageSize)*pageSize);return reload();}
    if(active())report=result;
  }
  async function run(action,row=null){
    if(!active()||busy)return;
    busy=true;failed=false;message='';render();
    try{
      if(action==='scan'){
        const buckets=report.buckets.filter(row=>row.provider==='r2'&&(!bucket||row.bucket===bucket));
        let failures=0,continuing=0,observed=0;
        for(const entry of buckets){
          if(!active())return;
          const scan=await jobsMediaRequest(db,{action:'scan',bucket:entry.bucket});
          if(scan.failed)failures++;if(scan.continuing)continuing++;observed+=scan.observed||0;
        }
        failed=failures>0;message=t(`Observed ${observed} objects. ${continuing} scans still have pages; ${failures} failed.`,`Đã kiểm kê ${observed} tệp. ${continuing} lượt cần tiếp tục; ${failures} lượt thất bại.`);
      }
      if(['expire_now','quarantine_unregistered'].includes(action)){
        const result=await jobsMediaRequest(db,{action,id:row.id,bucket:row.bucket,confirm:true});
        failed=!!result.pending;
        message=failed?t('Removal is queued for retry.','Tệp đang chờ thử xóa lại.'):t('Media operation confirmed.','Đã xác nhận thao tác tệp.');
      }
      if(action==='cleanup'){
        const result=await jobsMediaRequest(db,{action:'cleanup',confirm:true});
        if(!active())return;
        const vacancy=await db.functions.invoke('jobs-vacancy-image?manage=cleanup',{body:{confirm:true}});
        failed=!!vacancy.error||!!result.pending;
        message=t(`Processed ${result.processed} queued objects and ${vacancy.data?.processed||0} vacancy objects.`,`Đã xử lý ${result.processed} tệp trong hàng đợi và ${vacancy.data?.processed||0} ảnh tuyển dụng.`);
        if(failed)message+=' '+t('Some operations need retry.','Một số thao tác cần thử lại.');
      }
      await reload();
    }catch{
      failed=true;
      message=t('Could not load or update media management. Check the database migration and Edge Function configuration.','Không thể tải hoặc cập nhật quản lý tư liệu. Kiểm tra bản cập nhật cơ sở dữ liệu và cấu hình Edge Function.');}
    finally{busy=false;if(active())render();}
  }
  function render(){
    if(!active())return;
    // The two fold-outs between these sections keep their state and focus.
    top.replaceChildren();main.replaceChildren();root.setAttribute('aria-busy',String(busy));
    vacancyHost.hidden=flow.hidden=busy&&!report;
    const heading=element('header',undefined,'jobs-media-heading');
    heading.append(element('h1',pageTitle(language)),
      button(t('Refresh report','Làm mới báo cáo'),()=>run('refresh')));
    const [notice,reason]=accessNotice(language),note=element('p',undefined,'jobs-meta');
    note.append(element('strong',notice),' '+reason);
    top.append(heading,note);
    if(report){
      const settings=element('div',undefined,'jobs-media-providers');
      for(const [name,value] of Object.entries(report.config||{})){
        settings.append(element('span',`${kind()[name]||name} · ${value===true||value==='r2'?'R2':'Supabase'}`));
      }
      top.append(settings);
      const cards=element('div',undefined,'jobs-storage-overview');
      for(const entry of report.buckets.filter(row=>row.provider==='r2')){
        const card=element('section',undefined,'jobs-storage-stat');
        card.append(element('h4',entry.bucket),element('strong',bytes(entry.bytes)),
          element('small',t(`${entry.registered} registered · ${entry.pending} pending`,`${entry.registered} đã đăng ký · ${entry.pending} đang chờ`)),
          element('small',t(`${entry.missing} missing · ${entry.quarantined} scheduled for deletion`,`${entry.missing} bị thiếu · ${entry.quarantined} đã lên lịch xóa`)),
          element('small',entry.scan?(entry.scan.scanning||entry.scan.failedAt||!entry.scan.completedAt?t('Observed: ','Đã kiểm kê: '):t('Bucket total: ','Tổng kho: '))+`${entry.scan.physicalObjects} · ${bytes(entry.scan.physicalBytes)}`:t('Awaiting inventory scan','Chờ kiểm kê')),
          element('small',entry.scan?.failedAt?t('Scan failed','Kiểm kê thất bại'):entry.scan?.scanning?t('Scan in progress','Đang kiểm kê'):entry.scan?.completedAt?time(entry.scan.completedAt):''));
        cards.append(card);
      }
      top.append(cards);
      const legacy=element('details',undefined,'jobs-storage-panel');
      legacy.append(element('summary',t('Existing Supabase storage','Kho Supabase hiện có')));
      const legacyCards=element('div',undefined,'jobs-storage-overview');
      for(const item of report.buckets.filter(row=>row.provider==='supabase')){
        const card=element('section',undefined,'jobs-storage-stat');
        card.append(element('h4',item.bucket),element('strong',bytes(item.bytes)),element('small',t(`${item.registered} registered · ${item.missing} missing`,`${item.registered} đã đăng ký · ${item.missing} bị thiếu`)));legacyCards.append(card);
      }
      legacy.append(legacyCards);top.append(legacy);
      if(report.schedule)main.append(element('p',t('Scheduled cleanup: ','Dọn dẹp định kỳ: ')+(report.schedule.active?t('Active','Đang hoạt động'):t('Inactive','Không hoạt động')),'jobs-meta'));
      else main.append(element('p',t('Scheduled cleanup is not configured.','Chưa cấu hình dọn dẹp định kỳ.'),'jobs-meta'));
      const controls=element('div',undefined,'jobs-storage-actions');
      const select=element('select');select.setAttribute('aria-label',t('Storage bucket','Kho lưu trữ'));
      const all=element('option',t('All buckets','Tất cả kho'));all.value='';select.append(all);
      for(const entry of report.buckets){
        const option=element('option',entry.bucket);option.value=entry.bucket;select.append(option);
      }
      select.value=bucket;select.disabled=busy;select.addEventListener('change',()=>{bucket=select.value;offset=0;void run('refresh');});
      const scan=button(bucket?t('Scan selected R2 bucket','Kiểm kê kho R2 đã chọn'):t('Scan all R2 buckets','Kiểm kê tất cả kho R2'),()=>run('scan'));
      scan.disabled=busy||!!bucket&&!report.buckets.some(row=>row.provider==='r2'&&row.bucket===bucket);
      controls.append(select,scan);
      if(report.canCleanup){
        const cleanup=button(t('Run cleanup','Dọn dẹp'),()=>{},'danger');
        HoldToCleanup(cleanup,{language,hasWarning:true,onConfirm:()=>run('cleanup')});controls.append(cleanup);
      }
      main.append(controls);
    }
    if(busy||message){const feedback=element('p',busy?t('Working…','Đang xử lý…'):message,failed?'jobs-alert error':'jobs-meta');feedback.setAttribute('role',failed?'alert':'status');main.append(feedback);}
    if(!report)return;
    const tabs=element('nav',undefined,'jobs-storage-actions jobs-storage-tabs');
    tabs.setAttribute('aria-label',t('Media status','Trạng thái tư liệu'));
    for(const [key,label] of Object.entries(views())){
      const control=button(label,()=>{view=key;offset=0;void run('refresh');},view===key?'confirm':'view');
      control.setAttribute('aria-pressed',String(view===key));tabs.append(control);
    }
    const search=element('form',undefined,'jobs-storage-search'),input=element('input'),submit=element('button',t('Search','Tìm kiếm'));
    input.type='search';input.maxLength=200;input.placeholder=t('Search media ID or type','Tìm mã hoặc loại tệp');input.setAttribute('aria-label',input.placeholder);input.value=query;
    submit.type='submit';input.disabled=submit.disabled=busy;search.append(input,submit);
    search.addEventListener('submit',event=>{event.preventDefault();query=input.value.trim();offset=0;void run('refresh');});
    main.append(tabs,search);
    if(view==='review')main.append(element('p',t('Shared-bucket objects outside this project are included in physical totals. They cannot be cleaned up from this report.','Tệp dùng chung ngoài dự án được tính trong tổng kho. Không thể dọn dẹp những tệp này từ báo cáo.'),'jobs-meta'));
    const list=element('ul',undefined,'jobs-storage-list');
    for(const row of report.items){
      const li=element('li'),description=element('div',undefined,'jobs-storage-file');
      description.append(element('strong',kind()[row.kind]||row.kind),element('small',row.id),
        element('small',`${row.bucket} · ${bytes(row.size_bytes)} · ${time(row.created_at)}`),element('span',status()[row.status]||row.status,'jobs-storage-status'));
      if(row.object_key)description.append(element('small',row.object_key));
      if(row.status==='unregistered'&&row.size_bytes>10*1024*1024)description.append(element('small',t('Requires manual review in R2 (over 10 MB).','Cần rà soát trực tiếp trong R2 (trên 10 MB).')));
      li.append(description);
      if(report.canCleanup){
        const operation=row.status==='quarantined'&&view!=='history'?'expire_now':row.status==='unregistered'&&row.size_bytes<=10*1024*1024?'quarantine_unregistered':null;
        if(operation){
          const action=button(operation==='quarantine_unregistered'?t('Move to deletion queue','Chuyển vào hàng đợi xóa'):t('Delete permanently','Xóa vĩnh viễn'),()=>{},'danger');
          const confirm=operation==='quarantine_unregistered'?HoldToCleanup:HoldToDelete;
          confirm(action,{language,hasWarning:true,onConfirm:()=>run(operation,row)});li.append(action);
        }
      }
      list.append(li);
    }
    main.append(report.items.length?list:element('p',t('No matching media.','Không có tệp phù hợp.'),'jobs-meta'));
    if(report.total>pageSize){
      const paging=element('div',undefined,'jobs-storage-actions');
      const prev=button(t('Previous','Trước'),()=>{offset=Math.max(0,offset-pageSize);void run('refresh');});
      const next=button(t('Next','Tiếp'),()=>{offset+=pageSize;void run('refresh');});
      prev.disabled=busy||offset===0;next.disabled=busy||offset+pageSize>=report.total;
      paging.append(prev,element('span',`${offset+1}–${Math.min(report.total,offset+pageSize)} / ${report.total}`),next);main.append(paging);
    }
  }
  const ready=run('refresh');
  return {ready,canLeave:()=>!busy,setLanguage(value){
    language=value;vacancyPanel.setLanguage(value);
    const next=createCleanupFlow(doc,language,flow.open);flow.replaceWith(next);flow=next;render();
  },destroy(){disposed=true;vacancyPanel.destroy();root.replaceChildren();}};
}
