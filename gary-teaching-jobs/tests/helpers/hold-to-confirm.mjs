/** Finish the button's deadline without making the workflow test wait. */
export function confirmAction(button) {
  if (!button.hasAttribute('data-hold-to-confirm')) { button.click(); return; }
  const win = button.ownerDocument.defaultView;
  const original = win.setTimeout;
  let finish;
  win.setTimeout = callback => { finish = callback; };
  const key = { key: 'Enter', bubbles: true, cancelable: true };
  try { button.dispatchEvent(new win.KeyboardEvent('keydown', key)); }
  finally { win.setTimeout = original; }
  finish?.();
  button.dispatchEvent(new win.KeyboardEvent('keyup', key));
}
