import {jobsConfig} from './jobs-config.js';
import {previewVacancyImage,forgetVacancyImage} from './jobs-vacancy-image.js';
import {HoldToCleanup,HoldToDelete} from './hold-to-confirm.js';

const endpoint=`${jobsConfig.supabaseUrl}/functions/v1/jobs-vacancy-image`;
const pageSize=30;

export function mountVacancyStorageManagement(root,{db,language='en',allowed=()=>true}) {
  const doc=root.ownerDocument,t=(en,vi)=>language==='vi'?vi:en;
  let number=new Intl.NumberFormat(language==='vi'?'vi-VN':'en');
  const bytes=value=>value==null?'—':value<1024?`${number.format(value)} B`:
    `${new Intl.NumberFormat(language==='vi'?'vi-VN':'en',{maximumFractionDigits:2}).format(value/(value<1048576?1024:1048576))} ${value<1048576?'KiB':'MiB'}`;
  const time=value=>value?new Date(value).toLocaleString(language==='vi'?'vi-VN':'en'):'—';
  let view='inventory',query='',offset=0,report=null,busy=false,disposed=false,feedback='',failed=false,link=null;
  const panel=doc.createElement('details');panel.className='jobs-storage-panel';
  const title=doc.createElement('summary');title.textContent=t('Vacancy Storage & Media Management','Quản lý kho ảnh tuyển dụng');
  const content=doc.createElement('div');content.className='jobs-storage-body';
  panel.append(title,content);root.replaceChildren(panel);
  const element=(tag,text,className)=>{
    const node=doc.createElement(tag);
    if(text!==undefined)node.textContent=text;
    if(className)node.className=className;
    return node;
  };
  const button=(text,action,variant='view')=>{
    const node=element('button',text);node.type='button';node.dataset.buttonVariant=variant;
    node.disabled=busy;node.addEventListener('click',action);return node;
  };
  const views=()=>({
    inventory:t('Inventory','Kiểm kê'),recovery:t('Recovery queue','Hàng đợi khôi phục'),
    missing:t('Missing files','Tệp bị thiếu'),review:t('Needs review','Cần rà soát'),history:t('Deletion history','Lịch sử xóa')
  });
  const labels=()=>({
    published:t('Published','Đã xuất bản'),draft:t('Draft','Bản nháp'),recoverable:t('Recoverable','Có thể khôi phục'),
    pending:t('Pending upload','Đang chờ tải'),abandoned:t('Vacancy removed','Tin tuyển dụng đã xóa'),deleting:t('Deletion pending','Đang chờ xóa'),missing:t('Missing','Bị thiếu'),
    unregistered:t('Unregistered','Chưa đăng ký'),retired_residue:t('Retired object reappeared','Tệp đã xóa xuất hiện lại'),
    identity_review:t('Identity mismatch','Thông tin tệp không khớp'),deleted:t('Permanently deleted','Đã xóa vĩnh viễn')
  });

  async function manage(action){
    const {data}=await db.auth.getSession();
    if(!data.session?.access_token||!allowed())throw new Error('forbidden');
    const response=await fetch(`${endpoint}?manage=${action}`,{
      method:'POST',headers:{authorization:`Bearer ${data.session.access_token}`,apikey:jobsConfig.publishableKey,'content-type':'application/json'},
      body:JSON.stringify({confirm:action==='cleanup'})
    });
    const result=await response.json();
    if(!response.ok){
      if(action==='cleanup'&&result.code==='cleanup_failed'&&Number.isInteger(result.processed)&&Number.isInteger(result.pending))return {...result,partial:true};
      throw new Error('management_unavailable');
    }
    return result;
  }

  async function reload(){
    const {data,error}=await db.rpc('jobs_vacancy_media_catalogue',{p_view:view,p_query:query,p_offset:offset});
    if(error||!data||!Array.isArray(data.items))throw new Error('catalogue_unavailable');
    if(offset>0&&offset>=data.total){offset=Math.max(0,Math.floor((data.total-1)/pageSize)*pageSize);return reload();}
    report=data;
  }
  async function operation(action, row){
    if(busy||disposed||!allowed())return;
    busy=true;feedback='';failed=false;link=null;render();
    try{
      if(action==='scan'||action==='cleanup'){
        const result=await manage(action),inventory=action==='cleanup'?result.inventory:result;
        failed=result.partial===true||!!inventory?.failed;
        feedback=result.partial?t(`${result.processed} removals confirmed; ${result.pending} remain pending.`,`Đã xác nhận xóa ${result.processed} tệp; còn ${result.pending} tệp đang chờ.`):inventory?.configured===false?t('R2 bucket is not configured. Supabase records remain available.','Chưa cấu hình kho R2. Dữ liệu Supabase vẫn khả dụng.'):
          inventory?.failed?t('R2 scan failed. The last completed inventory remains available.','Kiểm kê R2 thất bại. Kết quả đã hoàn tất vẫn khả dụng.'):
          action==='cleanup'?t(`${result.processed} removals confirmed.`,`Đã xác nhận xóa ${result.processed} tệp.`):
          t('Scan processed. Large inventories continue on subsequent scans.','Đã xử lý kiểm kê. Kho lớn sẽ tiếp tục được kiểm tra ở lần sau.');
      }else if(action==='forget'&&row){
        await forgetVacancyImage(db,row.id);feedback=t('Permanent deletion confirmed.','Đã xác nhận xóa vĩnh viễn.');
      }else if(action==='inspect'&&row){
        link={id:row.id,url:await previewVacancyImage(db,row.id)};return;
      }
      await reload();
    }catch{
      failed=true;feedback=t('Could not load or update vacancy storage. Check the migration and function configuration, then retry.','Không thể tải hoặc cập nhật kho ảnh. Kiểm tra bản cập nhật cơ sở dữ liệu và cấu hình tác vụ rồi thử lại.');
    }finally{busy=false;if(!disposed&&allowed())render();}
  }
  function select(next){view=next;offset=0;void operation('refresh');}

  function render(){
    if(disposed)return;
    content.replaceChildren();content.setAttribute('aria-busy',String(busy));
    const summary=element('p',t('Published photos and private drafts use verified vacancy references. Photos removed from a vacancy are deleted permanently. Older ones marked Recoverable are no longer used and stay until you delete them. Abandoned unattached uploads become eligible for cleanup after 24 hours.','Ảnh đã xuất bản và bản nháp riêng tư sử dụng tham chiếu đã xác minh. Ảnh gỡ khỏi tin tuyển dụng sẽ bị xóa vĩnh viễn. Ảnh cũ có nhãn “Có thể khôi phục” không còn được dùng và được giữ lại cho đến khi bạn xóa. Tệp chưa gắn vào tin đủ điều kiện dọn dẹp sau 24 giờ.'),'cms-hint');
    content.append(summary);
    if(report){
      const overview=element('div',undefined,'jobs-storage-overview');
      for(const bucket of report.buckets||[]){
        const card=element('section',undefined,'jobs-storage-stat');
        card.append(element('h4',bucket.bucket),element('strong',`${number.format(bucket.registered)} ${t('registered','tệp đăng ký')} · ${bytes(bucket.bytes)}`),
          element('small',`${t('Missing','Thiếu')} ${bucket.missing} · ${t('Recovery','Khôi phục')} ${bucket.recovery} · ${t('Deleting','Đang xóa')} ${bucket.deleting}`));
        overview.append(card);
      }
      for(const scan of report.scans||[]){
        const card=element('section',undefined,'jobs-storage-stat');
        card.append(element('h4',scan.bucket+' · '+t('R2 inventory','Kiểm kê R2')),
          element('strong',`${number.format(scan.objects)} ${t('observed','tệp đã kiểm kê')} · ${bytes(scan.bytes)}`),
          element('small',`${t('Last complete scan','Lần kiểm kê hoàn tất')} · ${time(scan.completedAt)}`),
          element('small',scan.failedAt?t('Scan failed','Kiểm kê thất bại'):scan.scanning?t('Scan in progress','Đang kiểm kê'):t('Scan complete','Đã kiểm kê')));
        overview.append(card);
      }
      const scheduler=report.schedule?report.schedule.active?t('Active','Đang hoạt động'):t('Inactive','Không hoạt động'):t('Not configured','Chưa cấu hình');
      content.append(element('p',`${t('New uploads','Tệp tải mới')} · ${report.selectedProvider} / ${report.selectedBucket}`,'cms-hint'),
        element('p',`${t('Scheduled cleanup','Dọn dẹp định kỳ')} · ${scheduler}`,'cms-hint'),overview);
    }
    const controls=element('div',undefined,'jobs-storage-actions');
    controls.append(button(t('Refresh report','Làm mới báo cáo'),()=>operation('refresh')),button(t('Scan R2 bucket','Kiểm kê kho R2'),()=>operation('scan')));
    const cleanup=button(t('Run cleanup','Dọn dẹp'),()=>{},'danger');
    HoldToCleanup(cleanup,{language,hasWarning:true,onConfirm:()=>operation('cleanup')});controls.append(cleanup);
    content.append(controls);
    if(busy||feedback) {
      const message=element('p',busy?t('Working…','Đang xử lý…'):feedback,failed?'jobs-alert error':'cms-hint');
      message.setAttribute('role',failed?'alert':'status');content.append(message);
    }
    const tabs=element('nav',undefined,'jobs-storage-actions jobs-storage-tabs');
    tabs.setAttribute('aria-label',t('Media views','Danh sách tệp'));
    for(const [key,label] of Object.entries(views())){
      const node=button(label,()=>select(key),view===key?'confirm':'view');node.setAttribute('aria-pressed',String(view===key));tabs.append(node);
    }
    content.append(tabs);
    const search=element('form',undefined,'jobs-storage-search');
    const input=element('input');input.type='search';input.value=query;input.maxLength=200;
    input.placeholder=t('Object key or vacancy title','Mã tệp hoặc tên tin tuyển dụng');input.setAttribute('aria-label',input.placeholder);
    input.disabled=busy;const submit=element('button',t('Search','Tìm kiếm'));submit.type='submit';submit.disabled=busy;
    search.append(input,submit);search.addEventListener('submit',event=>{event.preventDefault();query=input.value.trim();offset=0;void operation('refresh');});
    content.append(search);
    if(!report)return;
    if(view==='recovery')content.append(element('p',t('Pending uploads can be retried with the original file.','Tệp đang chờ có thể tải lại bằng tệp gốc.'),'cms-hint'));
    const list=element('ul',undefined,'jobs-storage-list');
    for(const row of report.items){
      const item=element('li');
      const description=element('div',undefined,'jobs-storage-file');
      description.append(element('strong',(language==='vi'?row.title_vi:row.title_en)||row.title_en||row.title_vi||t('Storage object','Tệp lưu trữ')),
        element('small',row.object_key),element('small',`${row.bucket} · ${bytes(row.size_bytes)} · ${time(row.timestamp)}`),
        element('span',labels()[row.status]||row.status,'jobs-storage-status'));
      item.append(description);
      const actions=element('div',undefined,'jobs-storage-actions');
      if(row.id&&['published','draft','recoverable'].includes(row.status))actions.append(button(t('Inspect','Kiểm tra'),()=>operation('inspect',row)));
      if(row.can_forget){
        const erase=button(t('Delete permanently','Xóa vĩnh viễn'),()=>{},'danger');
        HoldToDelete(erase,{language,hasWarning:true,onConfirm:()=>operation('forget',row)});actions.append(erase);
      }
      if(link?.id&&link.id===row.id){
        const anchor=element('a',t('Open photo','Mở ảnh'),'jobs-link-button');anchor.href=link.url;anchor.target='_blank';anchor.rel='noopener noreferrer';anchor.referrerPolicy='no-referrer';actions.append(anchor);
      }
      item.append(actions);list.append(item);
    }
    content.append(report.items.length?list:element('p',t('No matching media.','Không có tệp phù hợp.'),'cms-hint'));
    if(report.total>pageSize){
      const paging=element('div',undefined,'jobs-storage-actions');
      const prev=button(t('Previous','Trước'),()=>{offset=Math.max(0,offset-pageSize);void operation('refresh');});
      const next=button(t('Next','Tiếp'),()=>{offset+=pageSize;void operation('refresh');});
      prev.disabled=busy||offset===0;next.disabled=busy||offset+pageSize>=report.total;
      paging.append(prev,element('span',`${offset+1}–${Math.min(offset+pageSize,report.total)} / ${report.total}`),next);content.append(paging);
    }
  }
  title.addEventListener('click',()=>{if(!panel.open&&!report&&!busy)void operation('refresh');});
  panel.addEventListener('toggle',()=>{if(panel.open&&!report&&!busy&&!failed)void operation('refresh');if(!panel.open){link=null;}});
  render();
  return {setLanguage(value){
    language=value==='vi'?'vi':'en';number=new Intl.NumberFormat(language==='vi'?'vi-VN':'en');
    title.textContent=t('Vacancy Storage & Media Management','Quản lý kho ảnh tuyển dụng');
    if(!busy)feedback='';render();
  },destroy(){disposed=true;root.replaceChildren();}};
}
