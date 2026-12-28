import {escapeText} from './jobs-public-content.js';
import {isConflictResponse} from './conflict-response.js';

const e = value => escapeText(value ?? '');
const pageSize = 20;
const journey = ['submitted','screening','shortlisted','interview','offer','hired'];
const closedStages = ['hired','rejected','withdrawn'];
const emptyFilters = {query:'', stage:'', assignee:'', quick:''};
const waitingDays = 7;
// Whole calendar days, so "today" means today.
const midnight = value => new Date(value).setHours(0,0,0,0);
const daysSince = value => Math.round((midnight(Date.now())-midnight(value))/864e5);
const isClosed = row => closedStages.includes(row.stage);
// What each total above the list counts. Choosing one shows exactly those applications.
const quickFilters = {
  unassigned: () => ({assignee:'unassigned',open:true}),
  new: () => ({since:recentFrom()}),
  waiting: () => ({open:true,before:recentFrom()})
};
function recentFrom() {
  const start = new Date();
  start.setHours(0,0,0,0);
  start.setDate(start.getDate()-waitingDays+1);
  return start.toISOString();
}
const storageKey = userId => 'gary-jobs:applications:v1:'+userId;
const icon = path => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const icons = {
  next: icon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  back: icon('<path d="m15 6-6 6 6 6"/>'),
  lock: icon('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  open: icon('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>')
};

export function forgetApplications(win, userId) {
  try { win.sessionStorage.removeItem(storageKey(userId)); } catch {}
}

/** Staff list of applications with the open one beside it. Data access and permissions stay with the adapter. */
export function mountApplications(root, {
  adapter, stages, stageLabels, roster=[], userId, language='en', applicationId='',
  allowed=()=>true, notify=()=>{}, errorText=error=>error.message, onError=()=>{}, loading=()=>()=>{},
  route=()=>{}, openProfile=()=>{}
}) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const t = (en,vi) => language === 'vi' ? vi : en;
  const locale = () => language === 'vi' ? 'vi-VN' : 'en-GB';
  const stageName = stage => stageLabels[stage]?.[language === 'vi' ? 1 : 0] || stage;
  const badge = stage => `<span class="jobs-stage" data-stage="${e(stage)}">${e(stageName(stage))}</span>`;
  const day = value => new Date(value).toLocaleDateString(locale());
  const moment = value => `<time datetime="${e(value)}">${new Date(value).toLocaleString(locale(),{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'})}</time>`;
  // Applications to a deleted vacancy have no id either, but keep that vacancy's title.
  const roleOf = row => row.vacancy_id === null && row.vacancy_title === 'General introduction' ? t('General introduction','Giới thiệu chung') : row.vacancy_title;
  const nameOf = row => row.jobs_candidates?.full_name || row.receipt_code;

  let disposed=false, busy=false, searchTimer;
  let filters={...emptyFilters}, sort='newest', page=1, records=[], total=0, counts=null, totals={}, listError='';
  let openId=applicationId, current=null, detailError='', pending='', problems={}, photo='';
  // "position" is the open application's place in the list, kept after it leaves the list. "decided" follows a saved stage.
  // "stuckAt" is the application whose Next button could not load the next page.
  let position=0, decided=false, advancing=false, stuckAt='', pickProblem='';
  let listRequest=0, countRequest=0, totalRequest=0, detailRequest=0;
  let names=staffNames();
  const drafts = new Map(), picked = new Set();
  const active = () => !disposed && allowed();

  // Staff without a display name all arrive as "Recruitment team", so number any name that repeats.
  function staffNames() {
    const labels = roster.map(person => person.full_name === 'Recruitment team' ? t('Recruitment team','Nhóm tuyển dụng') : person.full_name);
    return new Map(roster.map((person,index) => {
      const label = labels[index], repeats = labels.filter(other => other === label).length > 1;
      const number = repeats ? ' '+labels.slice(0,index+1).filter(other => other === label).length : '';
      return [person.user_id, label+number+(person.user_id === userId ? ` (${t('you','bạn')})` : '')];
    }));
  }
  // The list always includes the person signed in, so an empty one means it could not be loaded.
  const staffName = id => names.get(id) || (names.size ? t('Former team member','Thành viên cũ') : t('Name unavailable','Chưa tải được tên'));

  try {
    const saved = JSON.parse(win.sessionStorage.getItem(storageKey(userId)) || 'null');
    if(saved) {
      const {query='',stage='',assignee='',quick=''} = saved.filters || {};
      filters = {
        query: typeof query === 'string' ? query.slice(0,80) : '',
        stage: stages.includes(stage) ? stage : '',
        assignee: assignee === 'unassigned' || names.has(assignee) ? assignee : '',
        quick: Object.hasOwn(quickFilters,quick) ? quick : ''
      };
      if(saved.sort === 'oldest') sort = 'oldest';
      if(Number.isSafeInteger(saved.page) && saved.page > 0) page = saved.page;
    }
  } catch {}
  // Kept for this browser tab only, so a reload returns to the same list. The address keeps the open application.
  function remember() {
    try { win.sessionStorage.setItem(storageKey(userId),JSON.stringify({filters,sort,page})); } catch {}
  }

  root.innerHTML = `<section class="jobs-apps" aria-labelledby="applications-title" data-open="false">
    <h1 id="applications-title" tabindex="-1"></h1>
    <div class="jobs-apps-totals" role="group" data-app-totals></div>
    <div class="jobs-apps-toolbar"><form id="application-filters" class="jobs-apps-filters" role="search"></form>
      <div class="jobs-apps-stages" role="group" data-app-stages></div></div>
    <div class="jobs-apps-columns">
      <section class="jobs-apps-list" data-app-list>
        <div class="jobs-apps-list-head"><label class="jobs-apps-pick"><input type="checkbox" data-app-pick-all></label>
          <p id="page-count" role="status" aria-atomic="true"></p><select data-app-sort></select></div>
        <div id="applications-list"></div><form class="jobs-apps-bulk" data-app-bulk hidden></form>
        <div class="jobs-pagination" data-app-pages></div></section>
      <section id="application-detail" class="jobs-apps-detail"></section>
    </div>
    <p class="sr-only" role="status" data-app-announce></p>
  </section>`;
  const $ = selector => root.querySelector(selector);

  function renderFilters() {
    const field = $('#application-filters input[name=query]');
    const typed = field ? field.value : filters.query;
    const option = ([value,label]) => `<option value="${e(value)}"${value===filters.assignee?' selected':''}>${e(label)}</option>`;
    $('#applications-title').textContent = t('Applications','Hồ sơ ứng tuyển');
    $('[data-app-list]').setAttribute('aria-label',t('Application list','Danh sách hồ sơ'));
    $('#application-detail').setAttribute('aria-label',t('Open application','Hồ sơ đang mở'));
    $('#application-filters').innerHTML = `
      <label>${t('Search','Tìm kiếm')}<input name="query" type="search" maxlength="80" value="${e(typed)}" placeholder="${t('Name, email, phone, role or receipt code','Tên, email, điện thoại, vị trí hoặc mã hồ sơ')}"></label>
      <label>${t('Assigned to','Người phụ trách')}<select name="assignee">${[['',t('Everyone','Tất cả')],['unassigned',t('Unassigned','Chưa phân công')],...names].map(option).join('')}</select></label>
      <button type="button" data-app-action="clear">${t('Clear filters','Xóa bộ lọc')}</button>`;
    syncClear();
  }
  function showFilters() {
    $('#application-filters input').value = filters.query;
    $('#application-filters select').value = filters.assignee;
  }
  function syncClear() {
    $('[data-app-action=clear]').disabled = !Object.values(filters).some(Boolean) && !$('#application-filters input').value;
  }

  function renderTotals() {
    const host = $('[data-app-totals]');
    const labels = {
      unassigned: t('Not assigned yet','Chưa có người phụ trách'),
      new: t('New in the last 7 days','Mới trong 7 ngày qua'),
      waiting: t('Waiting 7 days or more','Chờ từ 7 ngày trở lên')
    };
    host.setAttribute('aria-label',t('Applications that need attention','Hồ sơ cần chú ý'));
    const focused = host.contains(doc.activeElement) ? doc.activeElement.dataset.quick : '';
    host.innerHTML = Object.entries(labels).map(([name,label]) => `<button type="button" data-app-action="quick" data-quick="${name}" aria-pressed="${filters.quick===name}"${name!=='new'&&totals[name]>0?' data-attention':''}>
      <strong>${Number.isFinite(totals[name])?totals[name].toLocaleString(locale()):'–'}</strong> <span>${label}</span></button>`).join('');
    if(focused) host.querySelector(`[data-quick="${focused}"]`).focus({preventScroll:true});
  }

  function renderSort() {
    const select = $('[data-app-sort]');
    select.setAttribute('aria-label',t('Sort by','Sắp xếp theo'));
    select.innerHTML = [['newest',t('Newest first','Mới nhất trước')],['oldest',t('Oldest first','Cũ nhất trước')]]
      .map(([value,label]) => `<option value="${value}"${value===sort?' selected':''}>${label}</option>`).join('');
  }

  function renderStages() {
    const host = $('[data-app-stages]');
    host.setAttribute('aria-label',t('Filter by stage','Lọc theo giai đoạn'));
    const focused = host.contains(doc.activeElement) ? doc.activeElement.dataset.stage : null;
    host.innerHTML = [['',t('All','Tất cả'),counts?.total],...stages.map(stage=>[stage,stageName(stage),counts&&(counts.stages[stage]||0)])]
      .map(([stage,label,count]) => `<button type="button" data-app-action="stage" data-stage="${e(stage)}" aria-pressed="${filters.stage===stage}">${e(label)}${Number.isFinite(count)?` <span>${count}</span>`:''}</button>`).join('');
    if(focused !== null) host.querySelector(`[data-stage="${focused}"]`)?.focus({preventScroll:true});
  }

  function waited(row) {
    if(isClosed(row)) return day(row.created_at);
    const days = daysSince(row.created_at);
    const text = days < 1 ? t('Applied today','Nộp hôm nay') : t(`Waiting ${days} ${days===1?'day':'days'}`,`Đã chờ ${days} ngày`);
    return `<span title="${e(day(row.created_at))}">${days >= waitingDays ? `<em>${text}</em>` : text}</span>`;
  }

  function renderList() {
    const list = $('#applications-list');
    const focused = list.contains(doc.activeElement) ? doc.activeElement.dataset.key : null;
    const first = (page-1)*pageSize+1;
    $('#page-count').textContent = listError ? '' : total
      ? t(`${first}–${first+records.length-1} of ${total} applications`,`${first}–${first+records.length-1} trong ${total} hồ sơ`)
      : t('0 applications','0 hồ sơ');
    list.innerHTML = listError
      ? `<div class="jobs-alert error" role="alert"><p>${e(listError)}</p><button type="button" data-app-action="reload">${t('Try again','Thử lại')}</button></div>`
      : records.length ? `<ul>${records.map(row=>`<li><label class="jobs-apps-pick"${isClosed(row)?` title="${t('This application is closed','Hồ sơ này đã đóng')}"`:''}><input type="checkbox" data-app-pick="${e(row.id)}" data-key="pick-${e(row.id)}" aria-label="${e(t(`Select ${nameOf(row)}`,`Chọn ${nameOf(row)}`))}"${isClosed(row)?' disabled':''}></label>
          <button type="button" class="jobs-apps-row" data-app-action="open" data-id="${e(row.id)}" data-key="open-${e(row.id)}"${row.id===openId?' aria-current="true"':''}>
          <strong>${e(nameOf(row))}</strong>${badge(row.stage)}<span class="jobs-apps-role">${e(roleOf(row))}</span>
          <span class="jobs-apps-meta">${waited(row)} · ${row.assigned_staff_id?e(staffName(row.assigned_staff_id)):`<em>${t('Unassigned','Chưa phân công')}</em>`}</span></button></li>`).join('')}</ul>`
      : `<p class="jobs-empty">${t('No applications match this view.','Chưa có hồ sơ phù hợp.')}</p>`;
    const pages = $('[data-app-pages]'), turned = pages.contains(doc.activeElement) ? doc.activeElement.dataset.appAction : '';
    pages.innerHTML = total > pageSize && !listError
      ? `<button type="button" data-app-action="previous"${page<=1?' disabled':''}>${t('Previous','Trước')}</button><button type="button" data-app-action="next"${page*pageSize>=total?' disabled':''}>${t('Next','Tiếp')}</button>` : '';
    if(focused) (list.querySelector(`[data-key="${focused}"]`) || $('#applications-title')).focus({preventScroll:true});
    const at = records.findIndex(row => row.id === openId);
    if(at >= 0) position = at;
    for(const id of picked) if(!records.some(row => row.id === id && !isClosed(row))) picked.delete(id);
    renderPicked(); renderNext();
    if(turned) (pages.querySelector(`[data-app-action="${turned}"]:enabled`) || pages.querySelector(':enabled') || $('#applications-title')).focus({preventScroll:true});
  }

  function renderBulk() {
    const chosen = $('[data-app-bulk] select')?.value || '';
    $('[data-app-pick-all]').setAttribute('aria-label',t('Select every open application on this page','Chọn tất cả hồ sơ đang mở trên trang này'));
    $('[data-app-bulk]').innerHTML = `<strong data-app-picked></strong><button type="button" data-app-action="unpick" data-button-variant="cancel"></button>
      <label><span class="sr-only">${t('Assign the selected applications to','Giao các hồ sơ đã chọn cho')}</span><select name="assignee" required>
        ${[['',t('Assign to…','Giao cho…')],...names,['unassigned',t('Nobody (unassigned)','Không ai (chưa phân công)')]].map(([value,label])=>`<option value="${e(value)}"${value===chosen?' selected':''}>${e(label)}</option>`).join('')}</select></label>
      <button type="submit" data-button-variant="confirm">${t('Assign','Giao')}</button><div data-app-pick-problem></div>`;
  }
  function renderPicked() {
    const bar = $('[data-app-bulk]'), all = $('[data-app-pick-all]'), open = records.filter(row => !isClosed(row)).length, count = picked.size;
    for(const box of root.querySelectorAll('[data-app-pick]')) box.checked = picked.has(box.dataset.appPick);
    if(!open && doc.activeElement === all) $('#applications-title').focus({preventScroll:true});
    all.disabled = !open;
    all.checked = count > 0 && count === open;
    all.indeterminate = count > 0 && count < open;
    bar.hidden = !count && !pickProblem;
    bar.toggleAttribute('data-empty',!count);
    $('[data-app-picked]').textContent = t(`${count} selected`,`Đã chọn ${count}`);
    $('[data-app-action=unpick]').textContent = count ? t('Clear selection','Bỏ chọn') : t('Close','Đóng');
    const alert = $('[data-app-pick-problem]');
    // Writing the same message again would make screen readers repeat it.
    if(alert.textContent !== pickProblem) alert.innerHTML = pickProblem ? `<p class="jobs-alert error" role="alert">${e(pickProblem)}</p>` : '';
  }
  function clearPicked() { picked.clear(); pickProblem = ''; renderPicked(); }
  function pick(ids, chosen) {
    for(const id of ids) if(chosen) picked.add(id); else picked.delete(id);
    pickProblem = '';
    renderPicked();
    $('[data-app-announce]').textContent = t(`${picked.size} selected`,`Đã chọn ${picked.size}`);
  }

  /** Loads the list again. True when these rows are now on screen, false when a newer request or an error took over. */
  async function load() {
    if(!active()) return false;
    const request = ++listRequest, list = $('#applications-list');
    const hasRows = Boolean(list.querySelector('.jobs-apps-row'));
    if(!hasRows) {
      if(list.contains(doc.activeElement)) $('#applications-title').focus({preventScroll:true});
      list.replaceChildren();
    }
    list.setAttribute('aria-busy','true');
    remember();
    const stop = loading(list,t('Loading applications…','Đang tải hồ sơ…'),!hasRows);
    try {
      const {quick,...chosen} = filters;
      const result = await adapter.list({page,sort,...chosen,...quickFilters[quick]?.()});
      if(!active() || request !== listRequest) return false;
      if(page > 1 && (page-1)*pageSize >= result.total) {
        page = Math.max(1,Math.ceil(result.total/pageSize));
        return load();
      }
      ({records,total} = result);
      listError = ''; stuckAt = '';
    } catch(error) {
      if(!active() || request !== listRequest) return false;
      // The saved page can be past the end when applications were filtered or removed since.
      if(page > 1 && error?.code === 'PGRST103') { page = 1; return load(); }
      records = []; total = 0; listError = errorText(error,language);
      onError(error);
    } finally { stop(); }
    list.removeAttribute('aria-busy');
    renderList();
    return !listError;
  }

  async function loadCounts() {
    const request = ++countRequest, {query,assignee,quick} = filters;
    let result = null;
    try { result = await adapter.counts({query,assignee,...quickFilters[quick]?.()}); } catch {}
    if(active() && request === countRequest) { counts = result; renderStages(); }
  }

  async function loadTotals() {
    const request = ++totalRequest, keys = Object.keys(quickFilters);
    const results = await Promise.allSettled(keys.map(key => adapter.total(quickFilters[key]())));
    if(!active() || request !== totalRequest) return;
    totals = Object.fromEntries(keys.map((key,index) => [key,results[index].value]));
    renderTotals();
  }

  /** Reads the list, the stage tabs and the totals again after something was saved. */
  function refresh() { void loadCounts(); void loadTotals(); return load(); }

  function restart() {
    clearTimeout(searchTimer);
    page = 1; position = 0; clearPicked();
    return load();
  }
  function filter(changes) {
    const next = {...filters,query:$('#application-filters input').value.trim(),...changes};
    // Choosing a person and asking for unassigned applications cannot both apply.
    if(changes.assignee && next.quick === 'unassigned') next.quick = '';
    const recount = ['query','assignee','quick'].some(key => next[key] !== filters[key]);
    filters = next;
    syncClear(); renderStages(); renderTotals();
    void restart();
    if(recount) void loadCounts();
  }
  function quickFilter(name) {
    const chosen = filters.quick !== name;
    if(chosen && name === 'waiting') { sort = 'oldest'; renderSort(); }
    // The number counts every such application, so the other filters start empty.
    filter(chosen ? {...emptyFilters,quick:name} : {quick:''});
    showFilters(); syncClear();
  }

  // Repainting one part must not send keyboard users back to the top of the page.
  function paint(part, html) {
    const host = $(`[data-part="${part}"]`);
    if(!host) return;
    const focused = host.contains(doc.activeElement) ? doc.activeElement.dataset.key : undefined;
    host.innerHTML = html;
    if(focused) (host.querySelector(`[data-key="${focused}"]`) || host.querySelector('[data-key]') || $('#application-name')).focus({preventScroll:true});
  }
  const problem = part => problems[part] ? `<p class="jobs-alert error" role="alert">${e(problems[part])}</p>` : '';
  const former = () => Boolean(names.size && current.application.assigned_staff_id && !names.has(current.application.assigned_staff_id));

  function decision(stage) {
    const name = nameOf(current.application), final = closedStages.includes(stage);
    const [title,confirm,variant] = {
      hired: [t(`Mark ${name} as hired?`,`Xác nhận đã tuyển ${name}?`),t('Mark as hired','Đánh dấu đã tuyển'),'confirm'],
      rejected: [t(`Mark ${name} as not selected?`,`Không chọn ${name}?`),t('Not selected','Không chọn'),'danger'],
      withdrawn: [t(`Record that ${name} withdrew?`,`Ghi nhận ${name} đã rút hồ sơ?`),t('Candidate withdrew','Ứng viên rút hồ sơ'),'cancel']
    }[stage] || [t(`Move ${name} to ${stageName(stage)}?`,`Chuyển ${name} sang ${stageName(stage)}?`),t(`Move to ${stageName(stage)}`,`Chuyển sang ${stageName(stage)}`),'confirm'];
    const effect = final ? t('This is final and cannot be undone. The candidate will see it in their account.','Đây là quyết định cuối cùng, không thể hoàn tác. Ứng viên sẽ thấy kết quả này trong tài khoản của họ.')
      : t('The candidate will see the new stage in their account, and it cannot be moved back.','Ứng viên sẽ thấy giai đoạn mới trong tài khoản của họ và không thể chuyển ngược lại.');
    return {title,confirm,variant,effect};
  }

  // Closed applications need no decision, so skip them unless staff are looking at a closed stage.
  function following() {
    const at = records.findIndex(row => row.id === openId);
    return records.slice(at < 0 ? position : at+1).find(row => !isClosed(row) || closedStages.includes(filters.stage));
  }
  const hasNext = () => Boolean(records.length && (following() || page*pageSize < total));
  // On narrow screens the open application replaces the list.
  const covered = () => win.getComputedStyle($('[data-app-list]')).display === 'none';

  function renderNext() {
    // Writing the same message again would make screen readers repeat it.
    if(!current || (listError && !advancing && $('.jobs-apps-next [role=alert]'))) return;
    const button = (label,extra='') => `<button type="button" data-app-action="next-application" data-key="next-application" data-button-variant="${decided?'confirm':'view'}"${extra}>${label}</button>`;
    paint('next',advancing ? button(t('Loading…','Đang tải…'),' aria-busy="true"')
      // The list shows its own message, which is only announced while the list is visible.
      : listError ? `<p class="jobs-alert error"${covered()?' role="alert"':''}>${t('The next applications did not load. Check your connection and try again.','Chưa tải được các hồ sơ tiếp theo. Hãy kiểm tra kết nối rồi thử lại.')}</p>${button(t('Try again','Thử lại'))}`
      : !records.length ? '' : hasNext() ? button(t('Next application','Hồ sơ tiếp theo')+icons.next)
      : `<p class="jobs-meta">${t('This is the last application to go through in this list.','Đây là hồ sơ cuối cùng cần xem trong danh sách này.')}</p>`);
  }

  function renderStage() {
    const {stage} = current.application, step = journey.indexOf(stage), next = journey[step+1];
    const button = (target,extra='') => {
      const {confirm,variant:usual} = decision(target);
      // Once a stage is saved, the next application becomes the main button.
      const variant = usual === 'confirm' && decided ? 'view' : usual;
      return `<button type="button" data-app-action="move" data-stage="${target}" data-key="${target===next?'next':target}" data-button-variant="${variant}">${e(confirm)}${extra}</button>`;
    };
    const track = step < 0 ? '' : `<ol class="jobs-apps-track" aria-label="${t('Recruitment stages','Các giai đoạn tuyển dụng')}">${journey.map((key,index)=>
      `<li data-state="${index<step?'done':index===step?'current':'todo'}"${index===step?' aria-current="step"':''}><span>${e(stageName(key))}</span></li>`).join('')}</ol>`;
    let actions;
    if(closedStages.includes(stage)) {
      actions = `<p class="jobs-apps-outcome">${badge(stage)} ${t('This application is closed. The decision is final.','Hồ sơ này đã đóng. Quyết định là cuối cùng.')}</p>`;
    } else if(pending) {
      const {title,confirm,variant,effect} = decision(pending);
      actions = `<div class="jobs-apps-confirm" role="group" aria-labelledby="application-confirm" data-tone="${pending==='rejected'||pending==='withdrawn'?'final':'move'}">
        <p id="application-confirm" tabindex="-1"><strong>${e(title)}</strong> ${effect}${former()?' '+t('It will become unassigned, because the current recruiter is no longer active.','Hồ sơ sẽ chuyển thành chưa phân công vì người phụ trách hiện tại không còn hoạt động.'):''}</p>
        <div class="jobs-row-actions"><button type="button" data-app-action="confirm-move" data-key="next" data-button-variant="${variant==='danger'?'danger-primary':'confirm'}">${e(confirm)}</button>
        <button type="button" data-app-action="cancel-move" data-key="cancel" data-button-variant="cancel">${t('Cancel','Hủy')}</button></div></div>`;
    } else {
      actions = `<div class="jobs-apps-moves">${button(next,icons.next)}<div>${button('rejected')}${button('withdrawn')}</div></div>`;
    }
    paint('stage',track+actions+problem('stage'));
  }

  function renderOwner() {
    const owner = current.application.assigned_staff_id || '';
    const option = ([id,name]) => `<option value="${e(id)}"${id===owner?' selected':''}>${e(name)}</option>`;
    paint('owner',`<div class="jobs-apps-assign"><label><span class="sr-only">${t('Assigned to','Người phụ trách')}</span><select name="assignee" data-key="assignee">
      ${owner&&!names.has(owner)?`<option value="unlisted" selected disabled>${e(staffName(owner))}</option>`:''}${option(['',t('Unassigned','Chưa phân công')])}${[...names].map(option).join('')}</select></label>
      ${names.has(userId)&&owner!==userId?`<button type="button" data-app-action="claim" data-key="claim" data-button-variant="view">${t('Assign to me','Giao cho tôi')}</button>`:''}</div>
      ${former()?`<p class="jobs-apps-flag">${t('This person no longer handles applications. Choose someone else.','Người này không còn phụ trách hồ sơ. Hãy chọn người khác.')}</p>`
        :!owner&&!closedStages.includes(current.application.stage)?`<p class="jobs-apps-flag">${t('Nobody is handling this application yet.','Chưa có ai phụ trách hồ sơ này.')}</p>`:''}${problem('owner')}`);
  }

  function renderHead() {
    const {application} = current;
    const initials = nameOf(application).trim().split(/\s+/).slice(0,2).map(word=>[...word][0]).join('');
    paint('head',`<span class="jobs-apps-photo" aria-hidden="true">${e(initials)}${photo?`<img src="${e(photo)}" alt="" referrerpolicy="no-referrer">`:''}</span>
      <div><h2 id="application-name" tabindex="-1" data-key="name">${e(nameOf(application))}</h2><p>${e(roleOf(application))}</p></div>
      <div class="jobs-apps-head-side">${badge(application.stage)}<button type="button" class="jobs-apps-profile" data-app-action="profile" data-key="profile">${t('Talent Pool profile','Hồ sơ trong Nguồn ứng viên')}${icons.open}</button></div>`);
  }

  function renderNotes() {
    const {notes} = current;
    paint('notes',`${notes.length?`<ul class="jobs-apps-note-list">${notes.map(note=>`<li><p>${e(note.body)}</p><small><strong>${e(staffName(note.actor_id))}</strong> · ${moment(note.created_at)}</small></li>`).join('')}</ul>`
      :`<p class="jobs-meta">${t('No notes yet.','Chưa có ghi chú.')}</p>`}${notes.length===20?`<p class="jobs-meta">${t('Showing the latest 20 notes.','Đang hiện 20 ghi chú gần nhất.')}</p>`:''}`);
  }

  function renderHistory() {
    const {application,events} = current;
    const describe = (event,index) => {
      const before = events[index+1];
      // Changing only the person assigned is stored as the same stage again.
      if(before?.stage === event.stage) return t('Person assigned was changed','Đã đổi người phụ trách');
      if(event.stage === 'submitted') return t('Application received','Đã nhận hồ sơ');
      return t(`Stage changed to ${stageName(event.stage)}`,`Chuyển giai đoạn sang ${stageName(event.stage)}`);
    };
    $('[data-part="history-title"]').innerHTML = `${t('History','Lịch sử xử lý')} <span>${events.length}</span>`;
    paint('history',`<p class="jobs-meta">${t('Shows when the stage or the person assigned was changed, and by whom. Newest first.','Cho biết giai đoạn hoặc người phụ trách được thay đổi khi nào và bởi ai. Mới nhất ở trên.')}</p>
      <ol class="jobs-apps-history">${events.map((event,index)=>`<li><strong>${e(describe(event,index))}</strong><small>${
        event.actor_id && event.actor_id !== application.candidate_id ? e(staffName(event.actor_id))+' · ' : ''}${moment(event.created_at)}</small></li>`).join('')}</ol>
      ${events.length===100?`<p class="jobs-meta">${t('Showing the latest 100 changes.','Đang hiện 100 thay đổi gần nhất.')}</p>`:''}`);
  }

  function renderDocuments() {
    const kind = mime => mime === 'application/pdf' ? 'PDF' : mime?.includes('wordprocessingml') ? 'DOCX' : t('File','Tệp');
    paint('documents',`${current.documents.length?`<ul class="jobs-apps-files">${current.documents.map((item,index)=>`<li><button type="button" data-app-action="document" data-index="${index}" data-key="document-${index}">
      <span class="jobs-apps-file-kind">${e(kind(item.mime_type))}</span><span><strong>${e(item.file_name)}</strong>${item.size_bytes?`<small>${Math.max(1,Math.round(item.size_bytes/1024)).toLocaleString(locale())} KB</small>`:''}</span><span class="jobs-apps-file-open">${t('Open','Mở')}${icons.open}</span></button></li>`).join('')}</ul>`
      :`<p class="jobs-meta">${t('No CV or documents were attached.','Chưa có CV hoặc tài liệu đính kèm.')}</p>`}${problem('documents')}`);
  }

  function facts() {
    const {application} = current, person = application.jobs_candidates || {};
    const missing = `<span class="jobs-apps-missing">${t('Not provided','Chưa cung cấp')}</span>`;
    const number = String(person.phone || '').replace(/[^\d+]/g,'');
    const days = Math.max(0,daysSince(application.created_at));
    const ago = Number.isFinite(days) ? new Intl.RelativeTimeFormat(locale(),{numeric:'auto'}).format(-days,'day') : '';
    return [
      [t('Email','Email'),person.email?`<a href="mailto:${encodeURIComponent(person.email).replace('%40','@')}">${e(person.email)}</a>`:missing],
      [t('Phone','Điện thoại'),number.length>5?`<a href="tel:${number}">${e(person.phone)}</a>`:person.phone?e(person.phone):missing],
      [t('Location','Nơi ở'),person.current_location?e(person.current_location):missing],
      [t('Applied','Ngày nộp'),`${day(application.created_at)}${ago?` <small>${e(ago)}</small>`:''}`],
      [t('Receipt code','Mã hồ sơ'),e(application.receipt_code)]
    ].map(([label,value])=>`<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
  }

  function renderDetail() {
    const detail = $('#application-detail');
    $('.jobs-apps').dataset.open = String(Boolean(openId));
    const back = `<button type="button" class="jobs-apps-back" data-app-action="close">${icons.back}${t('All applications','Tất cả hồ sơ')}</button>`;
    if(!current) {
      detail.innerHTML = !openId ? `<p class="jobs-apps-placeholder">${t('Choose an application to read it here.','Chọn một hồ sơ để xem tại đây.')}</p>`
        : back+(detailError?`<div class="jobs-alert error" role="alert"><p>${e(detailError)}</p><button type="button" data-app-action="reopen">${t('Try again','Thử lại')}</button></div>`:'');
      return;
    }
    const {application} = current;
    const card = (part,title,content='',extra='') => `<section class="jobs-apps-card jobs-apps-${part}"><h3>${title}</h3><div data-part="${part}">${content}</div>${extra}</section>`;
    const historyOpen = detail.querySelector('.jobs-apps-log')?.open;
    detail.innerHTML = `${back}<header class="jobs-apps-head" data-part="head"></header><div class="jobs-apps-body">
      <dl class="jobs-apps-facts">${facts()}</dl>
      ${card('stage',t('Stage and decision','Giai đoạn và quyết định'),'','<div class="jobs-apps-next" data-part="next"></div>')}
      ${card('owner',t('Assigned to','Người phụ trách'))}
      ${card('message',t('Message from the candidate','Lời nhắn của ứng viên'),application.message?.trim()?`<blockquote class="jobs-apps-quote">${e(application.message)}</blockquote>`:`<p class="jobs-meta">${t('The candidate did not write a message.','Ứng viên không để lại lời nhắn.')}</p>`)}
      ${card('documents',t('CV and documents','CV và tài liệu'))}
      ${card('notes',`${t('Team notes','Ghi chú nội bộ')} <span class="jobs-apps-private">${icons.lock}${t('Candidates cannot see these','Ứng viên không xem được')}</span>`,'',`
        <form id="note-form"><label>${t('New note','Ghi chú mới')}<textarea name="body" rows="3" maxlength="5000" required>${e(drafts.get(application.id)||'')}</textarea></label>
        <div data-part="note-problem"></div><button type="submit" data-button-variant="view">${t('Add note','Thêm ghi chú')}</button></form>`)}
      <details class="jobs-apps-card jobs-apps-log"${historyOpen?' open':''}><summary data-part="history-title"></summary><div data-part="history"></div></details></div>`;
    renderParts(); setBusy(busy);
  }
  function renderParts() {
    renderHead(); renderStage(); renderNext(); renderOwner(); renderDocuments(); renderNotes(); renderHistory();
  }
  function syncNote() {
    const form = $('#note-form');
    if(form) form.querySelector('button').disabled = busy || !form.elements.body.value.trim();
  }

  async function read(id) {
    const request = ++detailRequest;
    const stop = current ? () => {} : loading($('#application-detail'),t('Loading application…','Đang tải hồ sơ…'),true);
    try {
      const result = await adapter.detail(id);
      if(!active() || request !== detailRequest) return false;
      current = result; detailError = '';
      return true;
    } catch(error) {
      if(!active() || request !== detailRequest) return false;
      if(!current) detailError = errorText(error,language);
      onError(error);
      return true;
    } finally { stop(); }
  }

  /** Opens one application. "focus" moves to its name, "always" also scrolls to it. The address is left alone when it already says so. */
  async function open(id, move='auto', routed=false) {
    if(!active()) return;
    const fromList = !openId;
    openId=id; current=null; pending=''; problems={}; photo=''; detailError=''; decided=false;
    for(const row of root.querySelectorAll('.jobs-apps-row')) {
      if(row.dataset.id === id) row.setAttribute('aria-current','true'); else row.removeAttribute('aria-current');
    }
    position = Math.max(0,records.findIndex(row => row.id === id));
    renderDetail();
    const detail = $('#application-detail');
    detail.scrollTop = 0;
    // On narrow screens the application replaces the list, so the Back button gets a step that returns to it.
    const covers = covered();
    if(!routed) {
      if(covers && fromList) route(id,'pushState',{list:true}); else route(id,'replaceState',win.history.state);
    }
    const jump = covers || move === 'always';
    if(jump) detail.scrollIntoView?.({block:'start'});
    if(!await read(id)) return;
    renderDetail();
    if(!current) return;
    $('[data-app-announce]').textContent = t(`Application from ${nameOf(current.application)} opened.`,`Đã mở hồ sơ của ${nameOf(current.application)}.`);
    if(jump || move === 'focus') $('#application-name').focus({preventScroll:true});
    void showPhoto(current);
  }

  /** Goes on to the next application. Its page may have to load first, or once more after it failed. */
  async function openNext() {
    if(advancing) return;
    // The list can also fail after a save. Then only bring it back, because nobody asked to leave this application.
    const from = openId, stay = Boolean(listError) && stuckAt !== from;
    let ready = true;
    advancing = true;
    try {
      while(ready && (listError || (!following() && page*pageSize < total))) {
        // A second try reads the numbers again only when they are missing too.
        const request = listError && !counts ? refresh : load;
        if(!listError) { page++; position = 0; clearPicked(); }
        renderNext();
        ready = await request() && openId === from && !stay;
      }
    } finally { advancing = false; }
    if(!active()) return;
    if(listError && !stay) stuckAt = from;
    const row = ready && following();
    if(!row) { renderNext(); return; }
    void open(row.id,'focus');
    $(`.jobs-apps-row[data-id="${row.id}"]`)?.scrollIntoView?.({block:'nearest'});
  }

  async function showPhoto(target) {
    let url = '';
    try { url = await adapter.photo(target.application.candidate_id); } catch {}
    if(!url || !active() || current?.application.id !== target.application.id) return;
    photo = url; renderHead();
  }

  function close() {
    // Undo the step that opened it, so Back does not reopen what was just closed.
    if(win.history.state?.list) { $('.jobs-apps-back').disabled = true; win.history.back(); return; }
    route('','replaceState',win.history.state);
    showList();
  }
  function showList() {
    const id = openId;
    detailRequest++; openId=''; current=null; pending=''; problems={}; decided=false;
    renderDetail(); renderList();
    ($(`.jobs-apps-row[data-id="${id}"]`) || $('#applications-title')).focus();
  }

  function setBusy(value) {
    busy = value;
    $('#application-detail').setAttribute('aria-busy',String(value));
    for(const button of root.querySelectorAll('#application-detail [data-part] [data-button-variant], [data-app-bulk] button')) button.setAttribute('aria-disabled',String(value));
    syncNote();
  }
  /** Runs one save for the open application and refreshes it, even if staff opened another one meanwhile. */
  async function save(part, operation, message) {
    if(busy || !current || !active()) return;
    const target = current, id = target.application.id;
    const shown = () => current?.application.id === id;
    problems = {}; setBusy(true);
    let saved = false;
    try {
      Object.assign(target.application,await operation(target.application));
      saved = true;
    } catch(error) {
      if(!active()) return;
      const text = isConflictResponse(error)
        ? t('Someone else updated this application. You now see the latest version. Check it and try again.','Người khác vừa cập nhật hồ sơ này. Bạn đang xem phiên bản mới nhất. Hãy kiểm tra rồi thử lại.')
        : errorText(error,language);
      if(shown()) problems = {[part]:text};
      onError(error,shown() ? '' : t(`Your change to ${nameOf(target.application)} was not saved. Open it and try again.`,`Thay đổi cho hồ sơ của ${nameOf(target.application)} chưa được lưu. Hãy mở lại hồ sơ và thử lại.`));
      if(isConflictResponse(error)) saved = null;
    }
    if(!active()) return;
    if(saved) notify(message);
    if(saved !== false && shown()) { pending = ''; await read(id); }
    if(!active()) return;
    setBusy(false);
    if(shown()) {
      const deciding = part === 'stage' && $('.jobs-apps-stage').contains(doc.activeElement);
      if(saved && part === 'stage') decided = true;
      renderParts(); paint('note-problem',problem('notes'));
      if(saved && deciding) $('[data-key="next-application"]')?.focus({preventScroll:true});
    }
    return saved;
  }

  async function transition(part, stage, assignee, message) {
    const saved = await save(part,application=>adapter.transition(application.id,stage,assignee,application.version),message);
    if(saved === false || saved === undefined || !active()) return;
    void refresh();
  }

  /** Assigns every ticked application to one person. What could not be saved stays ticked. */
  async function assignPicked(choice) {
    if(busy || !active() || !choice) return;
    const assignee = choice === 'unassigned' ? null : choice;
    const rows = records.filter(row => picked.has(row.id) && (row.assigned_staff_id || null) !== assignee);
    const done = new Set(), failures = [];
    pickProblem = ''; renderPicked(); setBusy(true);
    for(let at=0; at<rows.length && !failures.some(error=>error?.code==='42501'); at+=5) {
      const batch = rows.slice(at,at+5);
      const results = await Promise.allSettled(batch.map(row => adapter.transition(row.id,row.stage,assignee,row.version)));
      if(!active()) return;
      results.forEach((result,index) => { if(result.status === 'fulfilled') done.add(batch[index].id); else failures.push(result.reason); });
    }
    const left = rows.length-done.size;
    for(const id of [...picked]) if(!rows.some(row => row.id === id && !done.has(id))) picked.delete(id);
    if(done.size || !left) {
      const count = done.size;
      notify(!count ? t('These applications already have this assignment.','Các hồ sơ này đã được phân công như vậy.')
        : assignee ? t(`${count} ${count===1?'application':'applications'} assigned to ${staffName(assignee)}.`,`Đã giao ${count} hồ sơ cho ${staffName(assignee)}.`)
        : t(`${count} ${count===1?'application is':'applications are'} now unassigned.`,`${count} hồ sơ đã chuyển thành chưa phân công.`));
    }
    if(left) {
      for(const error of failures) onError(error);
      const other = failures.find(error => !isConflictResponse(error));
      pickProblem = t(`${left} ${left===1?'application was':'applications were'} not saved.`,`${left} hồ sơ chưa được lưu.`)+' '+(other ? errorText(other,language)
        : t('Someone else made a change at the same time. The list now shows the latest version.','Người khác vừa thay đổi cùng lúc. Danh sách đang hiện phiên bản mới nhất.'));
    }
    const shown = current && done.has(current.application.id) ? current.application.id : '';
    if(shown) { pending = ''; await read(shown); }
    if(!active()) return;
    setBusy(false);
    if(shown && current?.application.id === shown) renderParts();
    const finished = $('[data-app-bulk]').contains(doc.activeElement) && !picked.size;
    if(finished) ($('[data-app-pick-all]:enabled') || $('#applications-title')).focus({preventScroll:true});
    renderPicked();
    void refresh();
  }
  const keepOwner = () => former() ? null : current.application.assigned_staff_id || null;
  const assign = id => transition('owner',current.application.stage,id||null,id
    ? t(`Assigned to ${staffName(id)}.`,`Đã giao cho ${staffName(id)}.`) : t('Application is now unassigned.','Hồ sơ đã chuyển thành chưa phân công.'));

  async function addNote(form) {
    const id = current.application.id, body = form.elements.body.value, writing = form.contains(doc.activeElement);
    if(!body.trim()) return;
    const saved = await save('notes',async()=>{await adapter.addNote(id,body);},t('Note added.','Đã thêm ghi chú.'));
    if(!saved || drafts.get(id) !== body) return;
    drafts.delete(id);
    if(current?.application.id !== id) return;
    const field = $('#note-form').elements.body;
    field.value = ''; syncNote();
    if(writing) field.focus({preventScroll:true});
  }

  async function openDocument(index) {
    const target = current;
    problems = {};
    try { await adapter.openDocument(target.documents[index]); }
    catch(error) {
      if(!active() || current !== target) return;
      problems = {documents:errorText(error,language)}; onError(error);
    }
    if(active() && current === target) renderDocuments();
  }

  function click(event) {
    const target = event.target.closest('[data-app-action]');
    if(!target || target.disabled || !active()) return;
    const {appAction:action,id,stage,index} = target.dataset;
    if(action === 'stage') filter({stage});
    if(action === 'quick') quickFilter(target.dataset.quick);
    if(action === 'clear') { filter({...emptyFilters}); showFilters(); syncClear(); $('#application-filters input').focus(); }
    if(action === 'reload') void refresh();
    if(action === 'previous' || action === 'next') {
      page += action === 'next' ? 1 : -1; position = 0; clearPicked();
      void load().then(()=>{ if(active()) $('[data-app-list]').scrollIntoView?.({block:'start'}); });
    }
    if(action === 'unpick' && !busy) { pick([...picked],false); $('[data-app-pick-all]').focus({preventScroll:true}); }
    if(action === 'open') void open(id);
    if(action === 'reopen') void open(openId,'always');
    if(action === 'close') close();
    if(!current || busy) return;
    if(action === 'next-application') void openNext();
    if(action === 'profile') openProfile(current.application.candidate_id);
    if(action === 'document') void openDocument(Number(index));
    if(action === 'claim') void assign(userId);
    // Move focus to the question, so a second key press cannot confirm it by accident.
    if(action === 'move') { pending = stage; problems = {}; renderStage(); $('#application-confirm').focus(); }
    if(action === 'cancel-move') cancelMove();
    if(action === 'confirm-move') void transition('stage',pending,keepOwner(),t(`Stage changed to ${stageName(pending)}.`,`Đã chuyển giai đoạn sang ${stageName(pending)}.`));
  }
  function cancelMove() {
    const key = pending === journey[journey.indexOf(current.application.stage)+1] ? 'next' : pending;
    pending = ''; renderStage();
    $(`[data-part="stage"] [data-key="${key}"]`)?.focus({preventScroll:true});
  }
  function submit(event) {
    if(!event.target.matches('#application-filters,#note-form,[data-app-bulk]')) return;
    event.preventDefault();
    if(!active()) return;
    if(event.target.matches('[data-app-bulk]')) void assignPicked(event.target.elements.assignee.value);
    else if(event.target.id === 'application-filters') filter({});
    else if(current && !busy) void addNote(event.target);
  }
  function input(event) {
    if(event.target.matches('#application-filters input')) {
      syncClear(); clearTimeout(searchTimer);
      searchTimer = setTimeout(()=>{ if(active() && event.target.value.trim() !== filters.query) filter({}); },400);
    }
    if(event.target.matches('#note-form textarea')) {
      if(event.target.value.trim()) drafts.set(current.application.id,event.target.value); else drafts.delete(current.application.id);
      syncNote();
    }
  }
  function change(event) {
    if(!active()) return;
    if(event.target.matches('#application-filters select')) filter({assignee:event.target.value});
    if(event.target.matches('[data-app-sort]')) { sort = event.target.value; void restart(); }
    if(event.target.matches('[data-app-pick],[data-app-pick-all]')) {
      const {appPick:id} = event.target.dataset;
      if(busy) renderPicked();
      else pick(id ? [id] : records.filter(row => !isClosed(row)).map(row => row.id),event.target.checked);
    }
    if(event.target.matches('[data-part="owner"] select') && current) { if(busy) renderOwner(); else void assign(event.target.value); }
  }
  function keydown(event) {
    if(event.key === 'Escape' && pending && !busy && event.target.closest('[data-part="stage"]')) { event.preventDefault(); cancelMove(); }
  }
  function imageError(event) { if(event.target.matches('.jobs-apps-photo img')) { photo=''; event.target.remove(); } }
  function beforeUnload(event) { if(drafts.size) { event.preventDefault(); event.returnValue=''; } }
  const listeners = [[root,'click',click],[root,'submit',submit],[root,'input',input],[root,'change',change],[root,'keydown',keydown],[root,'error',imageError,true],[win,'beforeunload',beforeUnload]];
  for(const [target,...listener] of listeners) target.addEventListener(...listener);

  renderFilters(); renderTotals(); renderStages(); renderSort(); renderBulk(); renderDetail();
  const ready = refresh();
  if(openId) void open(openId,'always',true);
  return {
    ready,
    /** Follows the browser's Back and Forward buttons within this page. */
    show(id) { if(id && id !== openId) void open(id,'auto',true); else if(!id && openId) showList(); },
    canLeave: () => !busy && (!drafts.size || win.confirm(t('Discard your unsaved note?','Bỏ ghi chú chưa lưu?'))),
    setLanguage(value) {
      language = value; names = staffNames();
      renderFilters(); renderTotals(); renderStages(); renderSort(); renderBulk(); renderList(); renderDetail();
    },
    destroy() {
      disposed = true; clearTimeout(searchTimer);
      for(const [target,...listener] of listeners) target.removeEventListener(...listener);
      root.replaceChildren();
    }
  };
}
