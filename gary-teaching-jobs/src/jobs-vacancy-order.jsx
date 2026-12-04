import {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ChevronDown, Image as ImageIcon, ListOrdered} from 'lucide-react';
import {SpringSortableList} from './components/SpringSortableList';

const sameOrder = (first, second) => first.length === second.length &&
  first.every((item, index) => item.id === second[index].id);

function VacancyOrder({language, visible, readOnly, adapter, confirm, guard}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [status, setStatus] = useState('idle');
  const [interacting, setInteracting] = useState(false);
  const request = useRef(null);
  const t = (en, vi) => language === 'vi' ? vi : en;
  const items = draft ?? saved?.items ?? [];
  const dirty = draft !== null;
  const pending = status === 'loading' || status === 'saving';
  const conflict = status === 'conflict' || status === 'unknown';
  const caption = t('Vacancy Card Order', 'Thứ tự hiển thị tin tuyển dụng');
  const title = item => item[`title_${language}`] || item.title_en || item.title_vi || item.slug;
  const location = item => item.location?.[language] || t('Location unavailable', 'Chưa có địa điểm');
  const position = (current, total) => t(`position ${current} of ${total}`, `vị trí ${current} trên ${total}`);
  const labels = {
    list: caption,
    instructions: t(
      'Press Space or Enter to pick up or drop a vacancy. Use arrow keys, Home or End to move it, and Escape to cancel.',
      'Nhấn phím Cách hoặc Enter để chọn hoặc đặt tin. Dùng phím mũi tên, Home hoặc End để di chuyển, và Escape để hủy.'
    ),
    handle: (item, current, total) => t(`Reorder ${title(item)}, ${position(current, total)}`, `Sắp xếp ${title(item)}, ${position(current, total)}`),
    pickedUp: (item, current, total) => t(`Picked up ${title(item)}, ${position(current, total)}.`, `Đã chọn ${title(item)}, ${position(current, total)}.`),
    moved: (item, current, total) => t(`${title(item)} moved to ${position(current, total)}.`, `${title(item)} đã chuyển tới ${position(current, total)}.`),
    dropped: (item, current, total) => t(`${title(item)} placed at ${position(current, total)}.`, `Đã đặt ${title(item)} ở ${position(current, total)}.`),
    cancelled: () => t('Move cancelled. The previous order was restored.', 'Đã hủy di chuyển và khôi phục thứ tự trước đó.'),
  };
  const messages = {
    loading: t('Loading published vacancies…', 'Đang tải tin tuyển dụng đã đăng…'),
    saving: t('Saving order…', 'Đang lưu thứ tự…'),
    saved: t('Vacancy card order saved.', 'Đã lưu thứ tự hiển thị tin tuyển dụng.'),
    loadError: t('Could not load the saved vacancy order.', 'Không thể tải thứ tự tin tuyển dụng đã lưu.'),
    saveError: t('Could not save the order. Your changes are still here.', 'Không thể lưu thứ tự. Các thay đổi của bạn vẫn còn.'),
    conflict: t('The public order or vacancies changed. Discard changes to reload the latest order.', 'Thứ tự hoặc danh sách tin công khai đã thay đổi. Bỏ thay đổi để tải thứ tự mới nhất.'),
    unknown: t('Could not confirm the save. Discard changes to reload the current public order.', 'Chưa thể xác nhận thao tác lưu. Bỏ thay đổi để tải lại thứ tự công khai hiện tại.'),
  };
  const busy = pending || interacting;

  guard.current = () => status !== 'saving' && (!dirty || confirm(t(
    'Leave without saving your vacancy order?',
    'Rời đi mà không lưu thứ tự tin tuyển dụng?'
  )));

  async function load() {
    if (request.current) return;
    const operation = new AbortController();
    request.current = operation;
    setStatus('loading');
    try {
      const latest = await adapter.load(operation.signal);
      if (operation.signal.aborted) return;
      setSaved(latest);
      setDraft(null);
      setStatus('idle');
    } catch {
      if (!operation.signal.aborted) setStatus('loadError');
    } finally {
      if (request.current === operation) request.current = null;
    }
  }

  async function save() {
    if (!dirty || conflict || busy || request.current || !confirm(t(
      'Save this order for the public vacancy cards?',
      'Lưu thứ tự này cho các tin tuyển dụng công khai?'
    ))) return;
    const operation = new AbortController();
    request.current = operation;
    setStatus('saving');
    try {
      const version = await adapter.save(saved.version, items.map(item => item.id), operation.signal);
      if (operation.signal.aborted) return;
      setSaved({version, items});
      setDraft(null);
      setStatus('saved');
    } catch (error) {
      if (operation.signal.aborted) return;
      if (error.code === 'PT409') {
        setStatus('conflict');
      } else if (error.code === '42501' || [401, 403].includes(error.status)) {
        setStatus('saveError');
      } else {
        // A lost response can follow a committed write. Read once before
        // reporting an outcome or allowing any retry.
        try {
          const latest = await adapter.load(operation.signal);
          if (operation.signal.aborted) return;
          if (sameOrder(latest.items, items)) {
            setSaved(latest);
            setDraft(null);
            setStatus('saved');
          } else setStatus(latest.version === saved.version ? 'saveError' : 'conflict');
        } catch {
          if (!operation.signal.aborted) setStatus('unknown');
        }
      }
    } finally {
      if (request.current === operation) request.current = null;
    }
  }

  function discard() {
    if (conflict || status === 'loadError') void load();
    else {
      setDraft(null);
      setStatus('idle');
    }
  }

  useEffect(() => {
    if (readOnly) void load();
    return () => { request.current?.abort(); request.current = null; };
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const alert = ['loadError', 'saveError', 'conflict', 'unknown'].includes(status);
  const message = messages[status];
  return <>
    <details className="vacancy-order-panel" onToggle={event => {
      const expanded = event.currentTarget.open;
      setOpen(expanded);
      if (expanded && !dirty && !request.current) void load();
    }}>
      <summary className="vacancy-order-header">
        <span className="vacancy-order-heading"><ListOrdered size={20} aria-hidden="true"/>{caption}</span>
        <span className="vacancy-order-summary">
          {!open && dirty && <span className="vacancy-order-unsaved" role="status">{t('Unsaved changes', 'Thay đổi chưa lưu')}</span>}
          {saved && <span>{t(`${items.length} ${items.length === 1 ? 'vacancy' : 'vacancies'}`, `${items.length} tin`)}</span>}
          <ChevronDown size={18} aria-hidden="true"/>
        </span>
      </summary>
      {open && <div className="vacancy-order-body" aria-busy={pending}>
        <p className="vacancy-order-description">{t('Drag vacancies to rearrange their display order.', 'Kéo tin tuyển dụng để sắp xếp lại thứ tự hiển thị.')}</p>
        {visible && items.length > 0 && <SpringSortableList items={items} disabled={pending || conflict || status === 'loadError'}
          labels={labels} onInteraction={setInteracting} onReorder={ordered => {
            setDraft(sameOrder(ordered, saved.items) ? null : ordered);
            if (!conflict && status !== 'loadError') setStatus('idle');
          }} renderItem={(item, index) => <>
            <span className="vacancy-order-position" aria-hidden="true">{index}</span>
            {item.thumbnail
              ? <img className="vacancy-order-thumbnail" src={item.thumbnail.url} width="48" height="48" loading="lazy" decoding="async" draggable="false" alt=""/>
              : <span className="vacancy-order-thumbnail vacancy-order-no-image" aria-hidden="true"><ImageIcon size={18}/></span>}
            <div className="vacancy-order-details">
              <p className="vacancy-order-title" title={title(item)}>{title(item)}</p>
              <p className="vacancy-order-meta" title={`${location(item)} · ${item.slug}`}>{location(item)} · {item.slug}</p>
            </div>
          </>}/>}
        {saved && !items.length && <p className="vacancy-order-empty">{t('No vacancies are currently public.', 'Hiện không có tin tuyển dụng công khai.')}</p>}
        {message && <p className="vacancy-order-message" role={alert ? 'alert' : 'status'}>{message}</p>}
        {status === 'loadError' && !dirty && <button type="button" className="vacancy-order-retry" onClick={load}>{t('Try again', 'Thử lại')}</button>}
        {saved && <div className="vacancy-order-footer">
          <span className="vacancy-order-unsaved" role="status">{dirty ? t('Unsaved changes', 'Thay đổi chưa lưu') : ''}</span>
          <div className="vacancy-order-actions">
            <button type="button" onClick={discard} disabled={!dirty || busy}>{t('Discard changes', 'Bỏ thay đổi')}</button>
            <button type="button" className="primary" data-button-variant="save" onClick={save}
              disabled={!dirty || busy || conflict || status === 'loadError'}>{t('Save order', 'Lưu thứ tự')}</button>
          </div>
        </div>}
      </div>}
    </details>
    {readOnly && <section className="cms-workspace vacancy-order-public-table">
      <h2>{t('Published vacancies', 'Tin tuyển dụng công khai')}</h2>
      {saved?.items.length > 0 ? <div className="cms-table-scroll"><table>
        <thead><tr><th scope="col">{t('Position', 'Vị trí')}</th><th scope="col">{t('Vacancy', 'Tin tuyển dụng')}</th><th scope="col">{t('Location', 'Địa điểm')}</th></tr></thead>
        <tbody>{saved.items.map((item, index) => <tr key={item.id}>
          <td>{index + 1}</td><th scope="row">{title(item)}<small>{item.slug}</small></th><td>{location(item)}</td>
        </tr>)}</tbody>
      </table></div> : <p>{message || (saved ? t('No vacancies are currently public.', 'Hiện không có tin tuyển dụng công khai.') : messages.loading)}</p>}
      {!open && status === 'loadError' && <button type="button" className="vacancy-order-retry" onClick={load}>{t('Try again', 'Thử lại')}</button>}
    </section>}
  </>;
}

export function mountVacancyOrder(root, options) {
  const host = createRoot(root);
  const guard = {current: null};
  let language = options.language, visible = true;
  const render = () => host.render(<VacancyOrder {...options} language={language} visible={visible}
    confirm={message => root.ownerDocument.defaultView.confirm(message)} guard={guard}/>);
  render();
  return {
    setLanguage(next) { language = next; render(); },
    setVisible(next) { visible = next; render(); },
    canLeave: () => guard.current?.() ?? true,
    destroy: () => host.unmount(),
  };
}
