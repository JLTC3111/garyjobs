import {escapeText} from './jobs-public-content.js';

const e=value=>escapeText(value??'');
const documentTypes=['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/jpeg','image/png','image/webp'];
export async function candidateMediaEnabled(db) {
  const result=await db.rpc('jobs_candidate_media_enabled');
  if(['PGRST202','42883'].includes(result.error?.code))return false;
  if(result.error)throw result.error;
  return result.data===true;
}

async function invoke(db,body,options={}) {
  const result=await db.functions.invoke('jobs-candidate-media',{body,...options});
  if(result.error){
    let message;
    try { message=(await result.error.context?.json())?.error; } catch {}
    throw new Error(message||'jobs.media_unavailable');
  }
  return result.data;
}

export const createCandidateMediaAdapter=db=>({
  enabled:()=>candidateMediaEnabled(db),
  list:candidateId=>invoke(db,{action:'list',candidate_id:candidateId}),
  portraits:candidateIds=>invoke(db,{action:'portraits',candidate_ids:candidateIds}),
  upload({candidateId,applicationId,kind,file}){
    if(!file || !documentTypes.includes(file.type) || file.size<1 || file.size>10*1024*1024
      || kind==='portrait'&&!file.type.startsWith('image/') || kind==='cv'&&file.type.startsWith('image/'))
      throw new Error('jobs.media_invalid');
    const headers={'Content-Type':file.type,'x-jobs-media-kind':kind,'x-jobs-file-name':encodeURIComponent(file.name)};
    if(candidateId)headers['x-jobs-candidate-id']=candidateId;
    if(applicationId)headers['x-jobs-application-id']=applicationId;
    return invoke(db,file,{method:'PUT',headers});
  },
  async download(id){return (await invoke(db,{action:'read',id})).url;},
  remove:id=>invoke(db,{action:'delete',id})
});

export function openPrivateMedia(doc,url) {
  const target=new URL(url);
  if(target.protocol!=='https:')throw new Error('jobs.media_unavailable');
  const link=doc.createElement('a');
  link.href=target.href;link.target='_blank';link.rel='noopener noreferrer';link.click();
}

export function mountCandidateMedia(root,{adapter,candidateId,language='en',allowed=()=>true,onChange=()=>{},onMutate=()=>{},onState=()=>{},notify=()=>{},showPortrait=true, defaultKind="document", showDisabled=false}) {
  const doc=root.ownerDocument;
  let disposed=false,busy=false,data=null,error='',loading=true;
  const active=()=>!disposed&&root.isConnected&&allowed();
  const t=(en,vi)=>language==='vi'?vi:en;
  const problem=(error,photo=false)=>error.message==='jobs.media_invalid'
    ?photo?t('Choose a JPG, PNG or WebP photo up to 10 MB.','Chọn ảnh JPG, PNG hoặc WebP tối đa 10 MB.')
      :t('Choose a supported file up to 10 MB.','Chọn tệp được hỗ trợ tối đa 10 MB.')
    :error.message==='jobs.photo_superseded'
      ?t('This photo was uploaded before, so the newer one is still shown. Delete the newer photo below to use this one.','Ảnh này đã được tải lên trước đây nên hồ sơ vẫn hiện ảnh mới hơn. Hãy xóa ảnh mới hơn ở bên dưới để dùng ảnh này.')
    :error.message==='jobs.media_busy'
      ?t('An upload is still reserved. Retry after its reservation expires (up to 10 minutes).','Tệp đang được giữ chỗ. Thử lại sau khi hết hạn (tối đa 10 phút).')
      :t('Could not complete the private file operation. Try again.','Không thể hoàn tất thao tác tệp riêng tư. Hãy thử lại.');
  function render(){
    if(!active())return;
    onState({enabled:data?data.enabled===true:null,busy:busy||loading});
    if(!showDisabled&&((!loading&&!data&&!error)||(data && !data.enabled && !data.items.length))){root.replaceChildren();return;}
    const previousFile=root.querySelector('input[name=file]');
    const previousKind=root.querySelector('select[name=kind]')?.value||defaultKind;
    root.innerHTML=`<section class="jobs-candidate-media" aria-busy="${busy||loading}">
      <div class="jobs-candidate-media-heading"><h3>${t('Private candidate files','Tệp riêng tư của ứng viên')}</h3>
      <button type="button" data-media-action="refresh" ${busy||loading?'disabled':''}>${t('Refresh','Làm mới')}</button></div>
      ${error?`<p role="alert" class="jobs-alert error">${e(error)}</p>`:''}
      ${loading?`<p role="status">${t('Loading files…','Đang tải tệp…')}</p>`:''}
      ${data?`${showPortrait&&data.portrait_url?`<img class="jobs-candidate-media-portrait" src="${e(data.portrait_url)}" alt="${t('Candidate portrait','Ảnh ứng viên')}" referrerpolicy="no-referrer">`:''}
      ${data.items.length?`<ul class="jobs-candidate-media-list">${data.items.map(row=>`<li><div><strong>${e(row.file_name)}</strong><small>${row.kind==='portrait'?t('Photo','Ảnh'):row.kind==='cv'?'CV':t('Document','Tài liệu')} · ${Math.ceil(row.size_bytes/1024)} KB${row.state!=='ready'?' · '+(row.state==='deleting'?t('Deletion pending','Chờ xóa'):row.state==='quarantining'?t('Moving to deletion queue','Đang chuyển vào hàng đợi xóa'):t('Upload pending','Chờ tải lên')):''}</small></div>
      <div class="jobs-row-actions">${row.state==='ready'?`<button type="button" data-media-action="read" data-media-id="${e(row.id)}">${t('Download','Tải xuống')}</button>`:''}
      ${row.can_delete?`<button type="button" data-media-action="delete" data-media-id="${e(row.id)}" ${row.busy||row.state==='quarantining'?'disabled':''}>${t('Delete','Xóa')}</button>`:''}</div></li>`).join('')}</ul>`:`<p class="jobs-meta">${t('No R2 files yet.','Chưa có tệp R2.')}</p>`}
      ${!data.enabled&&showDisabled?`<p role="status">${t('Private candidate uploads are disabled for this environment.','Tải tệp ứng viên riêng tư đang bị tắt trong môi trường này.')}</p>`:''}
      ${data.enabled?`<form data-candidate-media-upload><label>${t('File type','Loại tệp')}<select name="kind"><option value="document">${t('Document / CV','Tài liệu / CV')}</option><option value="portrait">${t('Profile photo','Ảnh hồ sơ')}</option></select></label><label>${t('Choose file (up to 10 MB)','Chọn tệp (tối đa 10 MB)')}<input name="file" type="file" accept=".pdf,.docx,.jpg,.jpeg,.png,.webp" required></label><button type="submit" class="primary">${busy?t('Working…','Đang xử lý…'):t('Upload privately','Tải lên riêng tư')}</button></form>`:''}` : ''}
    </section>`;
    const nextFile=root.querySelector('input[name=file]');
    if(previousFile&&nextFile){previousFile.disabled=false;nextFile.replaceWith(previousFile);}
    if(previousKind&&root.querySelector('select[name=kind]'))root.querySelector('select[name=kind]').value=previousKind;
    updateAccept();
    if(busy)for(const control of root.querySelectorAll('button,input,select'))control.disabled=true;
  }
  async function refresh(){
    data=await adapter.list(candidateId);
    if(active())onChange(data);
  }
  async function run(operation,successMessage='',onPhotoError){
    if(busy||!active())return;
    busy=true;error='';render();
    try { await operation();if(active()&&successMessage)notify(successMessage); }
    catch(failure){
      if(active()){if(onPhotoError)onPhotoError(problem(failure,true));else error=problem(failure);}
    }
    finally {busy=false;loading=false;render();}
  }
  // The profile header uploads a photo without the form below it, and shows its own errors.
  function uploadPortrait(file,onPhotoError){
    return run(async()=>{
      const saved=await adapter.upload({candidateId,kind:'portrait',file});
      await refresh();
      if(active())onMutate();
      // The server keeps one copy of identical files, so an older photo does not become the newest again.
      const [shown]=data.items.filter(row=>row.kind==='portrait'&&row.state==='ready').sort((a,b)=>Date.parse(b.ready_at)-Date.parse(a.ready_at));
      if(saved?.id&&shown&&shown.id!==saved.id)throw new Error('jobs.photo_superseded');
    },t('Profile photo saved.','Đã lưu ảnh hồ sơ.'),onPhotoError);
  }
  async function initialize(){
    try{
      const enabled=await adapter.enabled();
      if(!enabled&&!showDisabled){loading=false;return;}
      if(!enabled)data={enabled:false,items:[],portrait_url:''};
      if(!active())return;
      render();await refresh();
    }catch(failure){if(active())error=problem(failure);}
    finally{loading=false;if(data||error)render();}
  }
  function submit(event){
    if(!event.target.matches('[data-candidate-media-upload]'))return;
    event.preventDefault();
    const form=event.target;
    const file=form.elements.file.files[0],kind=form.elements.kind.value;
    void run(async()=>{await adapter.upload({candidateId,kind,file});const input=root.querySelector('input[name=file]');if(input)input.value='';await refresh();if(active())onMutate();},t('Private file saved.','Đã lưu tệp riêng tư.'));
  }
  function click(event){
    const button=event.target.closest('[data-media-action]');
    if(!button||button.disabled||busy)return;
    const {mediaAction,mediaId}=button.dataset;
    if(mediaAction==='refresh')void run(refresh);
    if(mediaAction==='read')void run(async()=>{const url=await adapter.download(mediaId);if(active())openPrivateMedia(doc,url);});
    if(mediaAction==='delete'&&doc.defaultView.confirm(t('Permanently delete this private file?','Xóa vĩnh viễn tệp riêng tư này?')))
      void run(async()=>{await adapter.remove(mediaId);await refresh();if(active())onMutate();},t('Private file deleted.','Đã xóa tệp riêng tư.'));
  }
  function updateAccept(){
    const kind=root.querySelector('select[name=kind]'),file=root.querySelector('input[name=file]');
    if(kind&&file){
      const portrait=kind.value==='portrait';
      file.accept=portrait?'.jpg,.jpeg,.png,.webp':'.pdf,.docx,.jpg,.jpeg,.png,.webp';
      const button=root.querySelector('[data-candidate-media-upload] button[type=submit]');
      if(button&&!busy)button.textContent=portrait?t('Upload profile photo','Tải ảnh hồ sơ'):t('Upload privately','Tải lên riêng tư');
    }
  }
  function change(event){if(event.target.matches('select[name=kind]'))updateAccept();}
  root.addEventListener('submit',submit);root.addEventListener('click',click);root.addEventListener('change',change);
  const ready=initialize();
  return {ready,uploadPortrait,refresh:()=>data?run(refresh):Promise.resolve(),canLeave:()=>!busy,setLanguage(value){language=value;render();},destroy(){disposed=true;root.removeEventListener('submit',submit);root.removeEventListener('click',click);root.removeEventListener('change',change);}};
}
