import {locationOptions} from './jobs-vacancy-options.js';
import {publishedVacancyImages} from './jobs-vacancy-image.js';

const versionPattern = /^[1-9][0-9]*$/;
const locations = new Map(locationOptions.map(option => [option.value, option.label]));

export function createVacancyOrderWorkspace(root, {db, unwrap, language, readOnly = false}) {
  let panel, pending, disposed = false, visible = false;
  const rpc = async (name, args, signal) => unwrap(await db.rpc(name, args)
    .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(8000)])));
  const adapter = {
    async load(signal) {
      const result = await rpc('jobs_get_vacancy_display_order', {}, signal);
      if (!versionPattern.test(result?.version) || !Array.isArray(result?.items)) {
        throw new Error('Invalid vacancy order response.');
      }
      const items = result.items.map(item => {
        const slug = item.data?.location_slug;
        const location = locations.get(slug) || {
          en: item.location_en || item.location_vi || slug,
          vi: item.location_vi || item.location_en || slug,
        };
        const thumbnail = publishedVacancyImages(item.data)[0];
        return {...item, location, thumbnail};
      });
      return {version: result.version, items};
    },
    async save(version, ids, signal) {
      const result = await rpc('jobs_save_vacancy_display_order', {p_expected_version: version, p_ids: ids}, signal);
      if (!versionPattern.test(result)) throw new Error('Invalid vacancy order version.');
      return result;
    },
  };

  function showError() {
    const message = root.ownerDocument.createElement('p');
    message.className = 'jobs-alert error';
    message.setAttribute('role', 'alert');
    message.textContent = language === 'vi'
      ? 'Không thể mở bảng sắp xếp tin tuyển dụng.'
      : 'Could not open the vacancy order panel.';
    root.replaceChildren(message);
  }

  return {
    setVisible(next) {
      if (disposed || next === visible) return;
      visible = next;
      root.hidden = !visible;
      if (panel) panel.setVisible(visible);
      else if (visible && !pending) {
        pending = import('./jobs-vacancy-order.js').then(({mountVacancyOrder}) => {
          if (disposed) return;
          panel = mountVacancyOrder(root, {adapter, language, readOnly});
          if (!visible) panel.setVisible(false);
        }).catch(() => { if (!disposed) showError(); });
      }
    },
    setLanguage(value) {
      language = value;
      if (panel) panel.setLanguage(value);
      else if (root.firstElementChild) showError();
    },
    canLeave: () => panel?.canLeave() ?? true,
    destroy() { disposed = true; panel?.destroy(); },
  };
}
