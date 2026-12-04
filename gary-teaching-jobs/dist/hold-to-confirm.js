const actions = {
  publish: [1500, ['Hold to publish', 'Giữ để đăng'], ['Publish?', 'Xuất bản?']],
  archive: [1000, ['Hold to archive', 'Giữ để lưu trữ'], ['Archive?', 'Lưu trữ?']],
  withdraw: [1500, ['Hold to withdraw', 'Giữ để gỡ tin'], ['Withdraw?', 'Gỡ tin?']],
  unpublish: [1500, ['Hold to unpublish', 'Giữ để gỡ bài'], ['Unpublish?', 'Gỡ xuất bản?']],
  release: [1500, ['Hold to release', 'Giữ để bỏ giữ'], ['Release the hold?', 'Bỏ giữ?']],
  cleanup: [2000, ['Hold to clean up', 'Giữ để dọn tệp'], ['Clean up the verified files?', 'Dọn tệp đã xác minh?']],
  revoke: [2000, ['Hold to revoke', 'Giữ để thu hồi'], ['Revoke access?', 'Thu hồi quyền truy cập?']],
  delete: [2000, ['Hold to delete', 'Giữ để xóa'], ['Delete?', 'Xóa?']],
};

/** Enhance a type=button and keep its original semantic variant and layout. */
export function HoldToConfirm(button, action, { language, onConfirm, hasWarning = false }) {
  const doc = button.ownerDocument, win = doc.defaultView;
  const locale = (language ?? doc.documentElement.lang) === 'vi' ? 1 : 0;
  const [duration, label, question] = actions[action];
  const instruction = [
    'Hold Space or Enter, or press Shift+Enter to confirm without holding.',
    'Giữ phím Cách hoặc Enter, hoặc nhấn Shift+Enter để xác nhận mà không cần giữ.',
  ][locale];
  const content = doc.createElement('span');
  content.className = 'hold-confirm-content';
  content.textContent = label[locale];
  const layers = ['fill', 'crest'].map(layer => {
    const overlay = doc.createElement('span');
    overlay.className = 'hold-confirm-' + layer;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.append(content.cloneNode(true));
    return overlay;
  });
  button.replaceChildren(content, ...layers);
  button.dataset.holdToConfirm = action;
  button.style.setProperty('--hold-confirm-duration', duration + 'ms');
  button.setAttribute('aria-keyshortcuts', 'Shift+Enter');
  button.setAttribute('aria-description', [button.getAttribute('aria-description'), instruction].filter(Boolean).join(' '));

  let hold, pending = false, error;
  const blocked = () => pending || button.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]') ||
    !button.isConnected || doc.hidden || !!button.closest('[inert], [hidden], dialog:not([open])');

  function cancel() {
    if (!hold) return;
    const { pointerId, timer, events, observer } = hold;
    hold = null;
    win.clearTimeout(timer);
    events.abort();
    observer.disconnect();
    button.removeAttribute('data-holding');
    if (pointerId !== undefined && button.hasPointerCapture?.(pointerId)) button.releasePointerCapture(pointerId);
  }

  async function submit() {
    if (blocked()) return;
    pending = true;
    error?.remove();
    button.setAttribute('data-hold-pending', '');
    button.setAttribute('aria-busy', 'true');
    try {
      await onConfirm(button);
    } catch {
      if (button.isConnected) {
        error = doc.createElement('span');
        error.setAttribute('role', 'alert');
        error.textContent = ['The action failed. Try again.', 'Thao tác thất bại. Vui lòng thử lại.'][locale];
        button.after(error);
      }
    } finally {
      pending = false;
      button.removeAttribute('data-hold-pending');
      button.removeAttribute('aria-busy');
    }
  }

  function alternative() {
    if (hold || blocked()) return;
    if (hasWarning || win.confirm(question[locale])) void submit();
  }

  function inside({ clientX, clientY }) {
    const { left, right, top, bottom } = button.getBoundingClientRect();
    return clientX >= left && clientX <= right && clientY >= top && clientY <= bottom;
  }

  function begin(input) {
    if (hold || blocked()) return false;
    const events = new win.AbortController(), { signal } = events;
    const url = win.location.href;
    const observer = new win.MutationObserver(() => { if (blocked()) cancel(); });
    for (let node = button; node; node = node.parentElement) {
      observer.observe(node, { childList: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-busy', 'hidden', 'inert', 'open'] });
    }
    const current = { ...input, events, observer, timer: null };
    current.timer = win.setTimeout(() => {
      if (hold !== current) return;
      cancel();
      if (win.location.href === url && (!current.position || inside(current.position))) void submit();
    }, duration);
    hold = current;
    button.setAttribute('data-holding', '');
    for (const type of ['blur', 'pagehide', 'popstate', 'hashchange']) win.addEventListener(type, cancel, { signal });
    win.addEventListener('scroll', cancel, { capture: true, signal });
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) cancel(); }, { signal });
    return true;
  }

  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || !begin({ pointerId: event.pointerId, position: event })) return;
    try { button.setPointerCapture(event.pointerId); } catch { cancel(); }
  });
  button.addEventListener('pointermove', event => {
    if (hold?.pointerId !== event.pointerId) return;
    if (!(event.buttons & 1) || !inside(event)) cancel();
    else hold.position = event;
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, event => { if (hold?.pointerId === event.pointerId) cancel(); });
  }
  button.addEventListener('blur', cancel);
  button.addEventListener('contextmenu', event => event.preventDefault());
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.detail === 0 && event.isTrusted) alternative();
  });
  button.addEventListener('keydown', event => {
    if (event.key === 'Escape' && hold) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (event.repeat) return;
    if (event.key === 'Enter' && event.shiftKey) alternative();
    else begin({ key: event.key });
  });
  button.addEventListener('keyup', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (hold?.key === event.key) cancel();
  });
}

export const HoldToPublish = (button, options) => HoldToConfirm(button, 'publish', options);
export const HoldToArchive = (button, options) => HoldToConfirm(button, 'archive', options);
export const HoldToWithdraw = (button, options) => HoldToConfirm(button, 'withdraw', options);
export const HoldToUnpublish = (button, options) => HoldToConfirm(button, 'unpublish', options);
export const HoldToRelease = (button, options) => HoldToConfirm(button, 'release', options);
export const HoldToCleanup = (button, options) => HoldToConfirm(button, 'cleanup', options);
export const HoldToRevoke = (button, options) => HoldToConfirm(button, 'revoke', options);
export const HoldToDelete = (button, options) => HoldToConfirm(button, 'delete', options);
