/* The portal edits the public site's existing appearance preference. */
export function mountPortalAppearance(doc=document) {
  const win=doc.defaultView,select=doc.querySelector('#portal-appearance');
  if(!win||!select)return {destroy(){}};
  const trigger=doc.querySelector('[data-portal-preferences]');
  const panel=doc.querySelector('#portal-preferences-panel');
  const closeButton=doc.querySelector('[data-portal-preferences-close]');
  const header=doc.querySelector('.jobs-portal-header');
  const preferences=trigger?.parentElement;
  const staffRow=panel?.querySelector('.jobs-portal-preference-row');
  const languageField=staffRow?.querySelector('.jobs-preferences-language');
  const languageButton=doc.getElementById('portal-language');
  const languageHolder=languageButton?.parentElement;
  const languageLabel=languageField?.querySelector('[data-portal-language-label]');
  const account=doc.getElementById('portal-account');
  const portalSection=panel?.querySelector('.jobs-preferences-portal');
  const portalAccess=doc.getElementById('portal-access');
  const portalHome=portalAccess?.parentElement,portalNext=portalAccess?.nextSibling;
  const copy=()=>{
    const vi=doc.documentElement.lang==='vi';
    return {
      preferences:vi?'Tùy chọn website':'Site preferences',
      close:vi?'Đóng tùy chọn':'Close preferences',
      language:vi?'Ngôn ngữ':'Language',
      appearance:vi?'Giao diện':'Appearance',
      portal:vi?'Cổng thông tin':'Portal',
      help:vi?'Tự động dùng giao diện sáng từ 6:00 đến 18:00 theo giờ địa phương.':'Auto uses light from 6 AM to 6 PM local time.',
      labels:vi?['Sáng','Tối','Tự động']:['Light','Dark','Auto'],
    };
  };
  let open=false;
  function syncPortalIndicator(){
    if(!open||!header?.hasAttribute('data-mobile-staff'))return;
    const active=portalAccess?.querySelector('[aria-current="page"]');
    if(!active)return;
    const {left,width}=active.getBoundingClientRect();
    portalAccess.style.setProperty('--jobs-portal-indicator-offset',`${left-portalAccess.getBoundingClientRect().left}px`);
    portalAccess.style.setProperty('--jobs-portal-indicator-width',`${width}px`);
  }
  const setOpen=(next,restore=false)=>{
    if(!panel||!trigger)return;
    open=next;
    panel.hidden=!open;
    panel.inert=!open;
    trigger.setAttribute('aria-expanded',String(open));
    if(open){
      syncPortalIndicator();
      doc.querySelectorAll('.jobs-portal-header details[open]').forEach(menu=>{menu.open=false;});
      const first=header?.hasAttribute('data-mobile-staff')&&!languageButton.disabled
        ? languageButton : panel.querySelector('[role=radiogroup]')||select;
      first.focus({preventScroll:true});
    }else if(restore)trigger.focus({preventScroll:true});
  };
  const render=()=>{
    const t=copy();
    select.setAttribute('aria-label',t.appearance);
    if(languageLabel)languageLabel.textContent=t.language;
    doc.querySelector('[data-portal-appearance-label]').textContent=t.appearance;
    doc.querySelector('[data-portal-appearance-help]').textContent=t.help;
    const title=doc.querySelector('#portal-preferences-title');
    if(title)title.textContent=t.preferences;
    const portalTitle=doc.getElementById('jobs-preferences-portal-title');
    if(portalTitle)portalTitle.textContent=t.portal;
    if(trigger)trigger.setAttribute('aria-label',t.preferences);
    if(closeButton)closeButton.setAttribute('aria-label',t.close);
    [...select.options].forEach((option,index)=>{option.textContent=t.labels[index];});
    select.value=win.garyJobsTheme?.preference||'automatic';
  };
  const change=()=>win.setGaryJobsTheme?.(select.value);
  // Move the same controls so the keyboard order follows the header layout.
  function placeStaffControls(mobile){
    if(!staffRow||header.hasAttribute('data-mobile-staff')===mobile)return;
    const active=doc.activeElement;
    const movedFocus=[languageHolder,portalSection,account].some(item=>item.contains(active));
    header.toggleAttribute('data-mobile-staff',mobile);
    staffRow.hidden=!mobile;
    if(mobile){
      preferences.before(account);
      languageField.append(languageHolder);
      staffRow.append(portalSection);
    }else{
      preferences.after(languageHolder,account);
      panel.append(portalSection);
    }
    if(movedFocus)(!open&&panel.contains(active)?trigger:active).focus({preventScroll:true});
  }
  function placePortal(inPreferences){
    if(!portalSection||!portalHome)return;
    const target=inPreferences?portalSection:portalHome;
    if(portalAccess.parentElement===target)return;
    const focused=portalAccess.contains(doc.activeElement)?doc.activeElement:null;
    target.insertBefore(portalAccess,inPreferences?null:portalNext);
    portalSection.hidden=!inPreferences;
    if(focused)(inPreferences&&!open?trigger:focused)?.focus({preventScroll:true});
  }
  const layout=()=>{
    const mobileStaff=win.innerWidth<=900&&doc.body.dataset.jobsStaff==='true';
    placeStaffControls(mobileStaff);
    placePortal(mobileStaff||win.innerWidth<=760);
    syncPortalIndicator();
    const height=header?.getBoundingClientRect().height;
    if(height)doc.documentElement.style.setProperty('--jobs-portal-header-height',`${height}px`);
  };
  const resize=win.ResizeObserver?new win.ResizeObserver(layout):null;
  if(header)resize?.observe(header);
  if(portalAccess)resize?.observe(portalAccess);
  win.addEventListener('resize',layout);layout();
  const onPointer=(event)=>{if(open&&!event.target.closest('.jobs-portal-preferences'))setOpen(false);};
  const onFocus=(event)=>{if(open&&!event.target.closest?.('.jobs-portal-preferences'))setOpen(false);};
  const onKey=(event)=>{
    if(!open)return;
    if(event.key==='Escape'){event.preventDefault();setOpen(false,true);}
  };
  const onTrigger=()=>setOpen(!open,true);
  const onClose=()=>setOpen(false,true);
  const onPortalChange=()=>{if(open&&panel.contains(portalAccess))setOpen(false,true);};
  const observer=new win.MutationObserver(render);
  observer.observe(doc.documentElement,{attributes:true,attributeFilter:['lang']});
  select.addEventListener('change',change);
  doc.addEventListener('gary-jobs:theme',render);
  doc.addEventListener('jobs:staff-navigation',layout);
  doc.addEventListener('jobs:portal-access',onPortalChange);
  trigger?.addEventListener('click',onTrigger);
  closeButton?.addEventListener('click',onClose);
  doc.addEventListener('pointerdown',onPointer);
  doc.addEventListener('focusin',onFocus);
  doc.addEventListener('keydown',onKey);
  if(panel){panel.hidden=true;panel.inert=true;}
  render();
  return {destroy(){
    observer.disconnect();resize?.disconnect();
    win.removeEventListener('resize',layout);
    select.removeEventListener('change',change);
    doc.removeEventListener('gary-jobs:theme',render);
    doc.removeEventListener('jobs:staff-navigation',layout);
    doc.removeEventListener('jobs:portal-access',onPortalChange);
    trigger?.removeEventListener('click',onTrigger);
    closeButton?.removeEventListener('click',onClose);
    doc.removeEventListener('pointerdown',onPointer);
    doc.removeEventListener('focusin',onFocus);
    doc.removeEventListener('keydown',onKey);
    placeStaffControls(false);
    placePortal(false);
  }};
}
if(typeof document!=='undefined')mountPortalAppearance();
