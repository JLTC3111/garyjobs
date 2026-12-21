import {jobsMediaRequest} from './jobs-media-api.js';
import {HoldToCleanup,HoldToDelete} from './hold-to-confirm.js';

const pageSize=30;
export function mountJobsMediaManagement(root,{db,language='en',allowed=()=>true}) {
  root.classList.add('jobs-media-management');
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
  const views=()=>({inventory:t('Inventory','Kiểm kê'),recovery:t('Recovery & deletion queue','Hàng đợi khôi phục và xóa'),missing:t('Missing files','Tệp bị thiếu'),review:t('Needs review','Cần rà soát'),history:t('Deletion history','Lịch sử xóa')});
  const status=()=>({active:t('Active','Đang sử dụng'),published:t('Published','Đã xuất bản'),draft:t('Draft','Bản nháp'),recoverable:t('Recoverable','Có thể khôi phục'),
    pending:t('Pending upload','Chờ tải lên'),deleting:t('Deletion pending','Chờ xóa'),quarantining:t('Moving to deletion bucket','Đang chuyển vào kho xóa'),quarantined:t('Scheduled for deletion','Đã lên lịch xóa'),
    retired:t('Replaced','Đã thay thế'),abandoned:t('Abandoned','Bị bỏ dở'),missing:t('Missing','Bị thiếu'),mismatch:t('Identity mismatch','Tệp không khớp'),
    unregistered:t('Unregistered','Chưa đăng ký'),deleted:t('Permanently deleted','Đã xóa vĩnh viễn'),expired:t('Retention expired','Hết hạn lưu trữ')});
  const kind=()=>({vacancy:t('Vacancy image','Ảnh tuyển dụng'),cv:'CV',portrait:t('Candidate photo','Ảnh ứng viên'),document:t('Candidate document','Tài liệu ứng viên'),avatar:t('Account photo','Ảnh tài khoản'),cms:t('CMS image','Ảnh nội dung'),candidate:t('Candidate file','Tệp ứng viên'),unregistered:t('Unregistered object','Tệp chưa đăng ký')});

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
      if(['expire_now','quarantine_unregistered','cms_delete'].includes(action)){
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
    }catch(error){
      let code;try{code=(await error.context?.json())?.error;}catch{}
      failed=true;
      message=code==='media_referenced'?t('This CMS image is still referenced by content or revision history.','Ảnh nội dung này vẫn được tham chiếu hoặc có trong lịch sử phiên bản.'):t('Could not load or update media management. Check the database migration and Edge Function configuration.','Không thể tải hoặc cập nhật quản lý tư liệu. Kiểm tra bản cập nhật cơ sở dữ liệu và cấu hình Edge Function.');}
    finally{busy=false;if(active())render();}
  }
  function render(){
    if(!active())return;
    root.replaceChildren();root.setAttribute('aria-busy',String(busy));
    const heading=element('header',undefined,'jobs-media-heading');
    heading.append(element('h1',t('Storage & Media Management','Quản lý kho lưu trữ và tư liệu')),
      button(t('Refresh report','Làm mới báo cáo'),()=>run('refresh')));
    root.append(heading);
    if(report){
      const settings=element('div',undefined,'jobs-media-providers');
      for(const [name,value] of Object.entries(report.config||{})){
        settings.append(element('span',`${kind()[name]||name} · ${value===true||value==='r2'?'R2':'Supabase'}`));
      }
      root.append(settings);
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
      root.append(cards);
      const legacy=element('details',undefined,'jobs-storage-panel');
      legacy.append(element('summary',t('Existing Supabase storage','Kho Supabase hiện có')));
      const legacyCards=element('div',undefined,'jobs-storage-overview');
      for(const item of report.buckets.filter(row=>row.provider==='supabase')){
        const card=element('section',undefined,'jobs-storage-stat');
        card.append(element('h4',item.bucket),element('strong',bytes(item.bytes)),element('small',t(`${item.registered} registered · ${item.missing} missing`,`${item.registered} đã đăng ký · ${item.missing} bị thiếu`)));legacyCards.append(card);
      }
      legacy.append(legacyCards);root.append(legacy);
      if(report.schedule)root.append(element('p',t('Scheduled cleanup: ','Dọn dẹp định kỳ: ')+(report.schedule.active?t('Active','Đang hoạt động'):t('Inactive','Không hoạt động')),'jobs-meta'));
      else root.append(element('p',t('Scheduled cleanup is not configured.','Chưa cấu hình dọn dẹp định kỳ.'),'jobs-meta'));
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
      root.append(controls);
    }
    if(busy||message){const feedback=element('p',busy?t('Working…','Đang xử lý…'):message,failed?'jobs-alert error':'jobs-meta');feedback.setAttribute('role',failed?'alert':'status');root.append(feedback);}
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
    root.append(tabs,search);
    if(view==='review')root.append(element('p',t('Shared-bucket objects outside this project are included in physical totals. They cannot be cleaned up from this report.','Tệp dùng chung ngoài dự án được tính trong tổng kho. Không thể dọn dẹp những tệp này từ báo cáo.'),'jobs-meta'));
    const list=element('ul',undefined,'jobs-storage-list');
    for(const row of report.items){
      const li=element('li'),description=element('div',undefined,'jobs-storage-file');
      description.append(element('strong',kind()[row.kind]||row.kind),element('small',row.id),
        element('small',`${row.bucket} · ${bytes(row.size_bytes)} · ${time(row.created_at)}`),element('span',status()[row.status]||row.status,'jobs-storage-status'));
      if(row.object_key)description.append(element('small',row.object_key));
      if(row.status==='unregistered'&&row.size_bytes>10*1024*1024)description.append(element('small',t('Requires manual review in R2 (over 10 MB).','Cần rà soát trực tiếp trong R2 (trên 10 MB).')));
      li.append(description);
      if(report.canCleanup){
        const operation=row.status==='quarantined'&&view!=='history'?'expire_now':row.status==='unregistered'&&row.size_bytes<=10*1024*1024?'quarantine_unregistered':
          row.kind==='cms'&&row.provider==='r2'&&row.status==='active'?'cms_delete':null;
        if(operation){
          const action=button(operation==='quarantine_unregistered'?t('Move to deletion queue','Chuyển vào hàng đợi xóa'):t('Delete permanently','Xóa vĩnh viễn'),()=>{},'danger');
          const confirm=operation==='quarantine_unregistered'?HoldToCleanup:HoldToDelete;
          confirm(action,{language,hasWarning:true,onConfirm:()=>run(operation,row)});li.append(action);
        }
      }
      list.append(li);
    }
    root.append(report.items.length?list:element('p',t('No matching media.','Không có tệp phù hợp.'),'jobs-meta'));
    if(report.total>pageSize){
      const paging=element('div',undefined,'jobs-storage-actions');
      const prev=button(t('Previous','Trước'),()=>{offset=Math.max(0,offset-pageSize);void run('refresh');});
      const next=button(t('Next','Tiếp'),()=>{offset+=pageSize;void run('refresh');});
      prev.disabled=busy||offset===0;next.disabled=busy||offset+pageSize>=report.total;
      paging.append(prev,element('span',`${offset+1}–${Math.min(report.total,offset+pageSize)} / ${report.total}`),next);root.append(paging);
    }
  }
  const ready=run('refresh');
  return {ready,canLeave:()=>!busy,setLanguage(value){language=value;render();},destroy(){disposed=true;root.replaceChildren();}};
}
