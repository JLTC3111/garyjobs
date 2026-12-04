import {useEffect, useId, useRef, useState} from 'react';
import {flushSync} from 'react-dom';
import {GripVertical} from 'lucide-react';

const SORTABLE_CONFIG = {
  follow: 30, settle: 16, stiffness: 320, damping: 22,
  hysteresis: 8, dragTilt: 1, lift: 1.025, gap: 8,
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const axis = (value = 0) => ({value, velocity: 0});
const resting = (axis, target, tolerance) =>
  Math.abs(axis.value - target) < tolerance && Math.abs(axis.velocity) < tolerance * 10;

function follow(axis, target, dt, omega, instant, tolerance = .2) {
  if (!instant) {
    const offset = axis.value - target;
    const term = axis.velocity + omega * offset;
    const decay = Math.exp(-omega * dt);
    axis.value = target + (offset + term * dt) * decay;
    axis.velocity = (axis.velocity - omega * term * dt) * decay;
    if (!resting(axis, target, tolerance)) return true;
  }
  axis.value = target;
  axis.velocity = 0;
  return false;
}

// Keep the current insertion point inside an eight-pixel band around each midpoint.
function insertionIndex(midpoints, center, previous) {
  function countBefore(y) {
    let start = 0, end = midpoints.length;
    while (start < end) {
      const middle = (start + end) >> 1;
      if (midpoints[middle] < y) start = middle + 1;
      else end = middle;
    }
    return start;
  }
  const band = SORTABLE_CONFIG.hysteresis;
  return clamp(previous, countBefore(center - band), countBefore(center + band));
}

function projectedIndex(index, {from, to}) {
  if (index === from) return to;
  if (index > from && index <= to) return index - 1;
  if (index < from && index >= to) return index + 1;
  return index;
}

function destinationTop({from, to, row, rows}) {
  const target = rows[to];
  return target.top + (to > from ? target.height - row.height : 0);
}

function setOffset(slot, y) {
  slot.style.transform = y ? `translate3d(0, ${y}px, 0)` : '';
}

function clearPose(row) {
  row.card.style.transform = '';
  delete row.card.dataset.dragging;
  delete row.slot.dataset.dragging;
}

function edgeSpeed(y, top, bottom) {
  if (bottom <= top) return 0;
  const edge = Math.min(56, (bottom - top) / 3);
  if (y < top + edge) return -720 * clamp((top + edge - y) / edge, 0, 1);
  if (y > bottom - edge) return 720 * clamp((y - bottom + edge) / edge, 0, 1);
  return 0;
}

export function SpringSortableList({
  items, renderItem, onReorder, onInteraction, labels, disabled = false,
}) {
  const list = useRef(null);
  const viewport = useRef(null);
  const motion = useRef({frame: 0, last: 0, drag: null, returning: null, shifts: new Map(), reduced: false});
  const [preview, setPreview] = useState(null);
  const [announcement, setAnnouncement] = useState('');
  const instructionsId = useId();
  const callbacks = useRef(null);
  callbacks.current = {items, onReorder, onInteraction, labels};

  function queue() {
    const state = motion.current;
    const win = list.current?.ownerDocument.defaultView;
    if (!win || state.frame) return;
    state.last = win.performance.now();
    state.frame = win.requestAnimationFrame(step);
  }

  function announce(channel, drag) {
    const current = callbacks.current;
    const item = current.items.find(item => item.id === drag.row.id) ?? drag.item;
    setAnnouncement(current.labels[channel](item, drag.to + 1, current.items.length));
  }

  function previewMove(drag, to) {
    const previous = drag.to;
    if (to === previous) return;
    drag.to = to;
    const shifts = motion.current.shifts;
    const step = drag.row.height + SORTABLE_CONFIG.gap;
    for (let index = Math.min(previous, to); index <= Math.max(previous, to); index++) {
      if (index === drag.from) continue;
      const {slot, top} = drag.rows[index];
      const shift = shifts.get(slot) ?? {...axis(), top, target: 0};
      shift.target = index > drag.from && index <= to ? -step : index < drag.from && index >= to ? step : 0;
      shifts.set(slot, shift);
    }
    setPreview({from: drag.from, to, keyboard: drag.keyboard, top: destinationTop(drag), height: drag.row.height});
    announce('moved', drag);
  }

  function pointerTarget(drag, top) {
    const y = drag.pointerY - top - drag.grabY - drag.row.top;
    const center = drag.row.top + y + drag.row.height / 2;
    previewMove(drag, insertionIndex(drag.midpoints, center, drag.to));
    return y;
  }

  function autoScroll(drag, win, dt) {
    const area = viewport.current;
    const bounds = area.getBoundingClientRect();
    const screenHeight = win.innerHeight;
    const screen = area.ownerDocument.scrollingElement;
    for (const [scroll, speed, maximum] of [
      [area, edgeSpeed(drag.pointerY, Math.max(0, bounds.top), Math.min(screenHeight, bounds.bottom)),
        Math.max(0, list.current.offsetHeight - area.clientHeight)],
      [screen, edgeSpeed(drag.pointerY, 0, screenHeight), screen && screen.scrollHeight - screen.clientHeight],
    ]) {
      if (!scroll || !speed) continue;
      const before = scroll.scrollTop;
      const target = clamp(before + speed * dt, 0, maximum);
      if (target === before) continue;
      scroll.scrollTop = target;
      if (scroll.scrollTop !== before) return true;
    }
    return false;
  }

  function step(now) {
    const state = motion.current;
    const root = list.current;
    if (!root) { state.frame = 0; return; }
    const win = root.ownerDocument.defaultView;
    const dt = clamp((now - state.last) / 1000, 0, .05);
    state.last = now;
    let moving = false;
    const {drag, returning, reduced} = state;
    const pose = drag?.active ? drag : returning;
    if (pose) {
      let x = 0, y = 0;
      if (pose === drag) {
        if (drag.keyboard) {
          y = destinationTop(drag) - drag.row.top;
        } else {
          y = pointerTarget(drag, root.getBoundingClientRect().top);
          x = clamp(drag.pointerX - drag.startX, -12, 12);
          moving = autoScroll(drag, win, dt);
        }
      }
      const omega = pose === drag ? SORTABLE_CONFIG.follow : SORTABLE_CONFIG.settle;
      const xMoving = follow(pose.x, x, dt, omega, reduced);
      const yMoving = follow(pose.y, y, dt, omega, reduced);
      const tiltMoving = follow(pose.tilt, pose === drag && !reduced ? SORTABLE_CONFIG.dragTilt : 0, dt, omega, reduced, .01);
      const liftMoving = follow(pose.lift, pose === drag && !reduced ? SORTABLE_CONFIG.lift : 1, dt, omega, reduced, .001);
      const settling = xMoving || yMoving || tiltMoving || liftMoving;
      if (pose === returning && !settling) {
        clearPose(pose.row);
        state.returning = null;
      } else {
        pose.row.card.style.transform = `translate3d(${pose.x.value}px, ${pose.y.value}px, 0) rotate(${pose.tilt.value}deg) scale(${pose.lift.value})`;
      }
      moving ||= settling;
    }

    const substeps = Math.max(1, Math.ceil(dt * 240));
    const slice = dt / substeps;
    for (const [slot, shift] of state.shifts) {
      if (shift.target && shift.value === shift.target && !shift.velocity) continue;
      if (reduced || resting(shift, shift.target, .15)) {
        shift.value = shift.target;
        shift.velocity = 0;
        if (!shift.target) state.shifts.delete(slot);
      } else {
        for (let n = 0; n < substeps; n++) {
          shift.velocity += (-SORTABLE_CONFIG.stiffness * (shift.value - shift.target) - SORTABLE_CONFIG.damping * shift.velocity) * slice;
          shift.value += shift.velocity * slice;
        }
        moving = true;
      }
      setOffset(slot, shift.value);
    }
    state.frame = moving ? win.requestAnimationFrame(step) : 0;
  }

  function clearMotion(win) {
    const state = motion.current;
    if (state.frame) win.cancelAnimationFrame(state.frame);
    state.frame = 0;
    for (const slot of state.shifts.keys()) setOffset(slot, 0);
    state.shifts.clear();
    if (state.returning) clearPose(state.returning.row);
    state.returning = null;
  }

  function begin(handle, pointer) {
    const state = motion.current, root = list.current;
    const id = handle.closest('[data-sortable-slot]').dataset.sortableSlot;
    const current = callbacks.current.items;
    const from = current.findIndex(item => item.id === id);
    if (from < 0) return;
    clearMotion(root.ownerDocument.defaultView);
    const rows = Array.from(root.children, slot => ({
      slot, card: slot.firstElementChild, id: slot.dataset.sortableSlot,
      top: slot.offsetTop, height: slot.offsetHeight,
    }));
    const row = rows[from], keyboard = !pointer;
    const drag = {
      handle, row, rows, item: current[from], from, to: from, keyboard,
      pointerId: pointer?.pointerId, startX: pointer?.clientX, startY: pointer?.clientY,
      pointerX: pointer?.clientX, pointerY: pointer?.clientY,
      grabY: pointer ? pointer.clientY - row.slot.getBoundingClientRect().top : 0,
      midpoints: rows.filter(item => item !== row).map(item => item.top + item.height / 2),
      x: axis(), y: axis(), tilt: axis(), lift: axis(1), active: false,
    };
    state.drag = drag;
    if (keyboard) activate(drag);
  }

  function activate(drag) {
    drag.active = true;
    drag.row.slot.dataset.dragging = 'true';
    drag.row.card.dataset.dragging = 'true';
    setPreview({from: drag.from, to: drag.to, keyboard: drag.keyboard, top: drag.row.top, height: drag.row.height});
    callbacks.current.onInteraction?.(true);
    announce('pickedUp', drag);
    queue();
  }

  function finish(cancelled) {
    const state = motion.current;
    const drag = state.drag;
    if (!drag) return;
    state.drag = null;
    if (!drag.keyboard && drag.handle.hasPointerCapture?.(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
    if (!drag.active) return;

    const current = callbacks.current;
    const changed = !cancelled && drag.to !== drag.from;
    if (changed) {
      const order = [...current.items];
      order.splice(drag.to, 0, order.splice(drag.from, 1)[0]);
      // Read slot offsets before and after React commits; the slot and its
      // lifted card have independent transforms throughout the handoff.
      flushSync(() => {
        setPreview(null);
        current.onReorder(order);
      });
      for (const [slot, shift] of state.shifts) {
        shift.value += shift.top - slot.offsetTop;
        shift.target = 0;
      }
      drag.y.value += drag.row.top - drag.row.slot.offsetTop;
      for (const [slot, shift] of state.shifts) setOffset(slot, shift.value);
      drag.row.card.style.transform = `translate3d(${drag.x.value}px, ${drag.y.value}px, 0) rotate(${drag.tilt.value}deg) scale(${drag.lift.value})`;
      if (drag.handle !== drag.handle.ownerDocument.activeElement) drag.handle.focus({preventScroll: true});
    } else {
      setPreview(null);
      for (const shift of state.shifts.values()) shift.target = 0;
    }
    if (cancelled) drag.to = drag.from;
    announce(cancelled ? 'cancelled' : 'dropped', drag);
    state.returning = drag;
    current.onInteraction?.(false);
    queue();
  }

  useEffect(() => {
    const win = list.current.ownerDocument.defaultView, state = motion.current;
    const preference = win.matchMedia('(prefers-reduced-motion: reduce)');
    state.reduced = preference.matches;
    const motionChanged = () => {
      state.reduced = preference.matches;
      if (state.drag?.active || state.returning || state.shifts.size) queue();
    };
    const scrolled = () => { if (state.drag?.active && !state.drag.keyboard) queue(); };
    const resized = () => finish(true);
    preference.addEventListener('change', motionChanged);
    win.addEventListener('scroll', scrolled, {capture: true, passive: true});
    win.addEventListener('resize', resized);
    return () => {
      preference.removeEventListener('change', motionChanged);
      win.removeEventListener('scroll', scrolled, true);
      win.removeEventListener('resize', resized);
      clearMotion(win);
      if (state.drag) {
        const drag = state.drag;
        state.drag = null;
        if (!drag.keyboard && drag.handle.hasPointerCapture?.(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
        clearPose(drag.row);
        if (drag.active) callbacks.current.onInteraction?.(false);
      }
    };
  }, []);

  return <div className="spring-sortable-viewport" ref={viewport}>
    <p className="spring-sortable-sr" id={instructionsId}>{labels.instructions}</p>
    <p className="spring-sortable-sr" role="status">{announcement}</p>
    {preview && <div className="spring-sortable-placeholder" aria-hidden="true"
      style={{top: preview.top, height: preview.height}}/>}
    <ol className="spring-sortable-list" aria-label={labels.list} ref={list} style={{'--spring-sortable-gap': `${SORTABLE_CONFIG.gap}px`}}
      onPointerDown={event => {
        const handle = event.target.closest('[data-sortable-handle]');
        if (!handle || event.button !== 0 || disabled || motion.current.drag) return;
        event.preventDefault();
        handle.focus({preventScroll: true});
        handle.setPointerCapture(event.pointerId);
        begin(handle, event);
      }}
      onPointerMove={event => {
        const drag = motion.current.drag;
        if (drag?.pointerId !== event.pointerId) return;
        drag.pointerX = event.clientX;
        drag.pointerY = event.clientY;
        if (!drag.active && Math.hypot(drag.pointerX - drag.startX, drag.pointerY - drag.startY) > 6) activate(drag);
        if (drag.active) queue();
      }}
      onPointerUp={event => {
        const drag = motion.current.drag;
        if (drag?.pointerId !== event.pointerId) return;
        if (drag.active) {
          drag.pointerY = event.clientY;
          pointerTarget(drag, list.current.getBoundingClientRect().top);
        }
        finish(false);
      }}
      onPointerCancel={event => { if (motion.current.drag?.pointerId === event.pointerId) finish(true); }}
      onLostPointerCapture={event => { if (motion.current.drag?.pointerId === event.pointerId) finish(true); }}
      onBlur={event => {
        const drag = motion.current.drag;
        if (drag && event.target === drag.handle && event.relatedTarget !== drag.handle) finish(true);
      }}
      onKeyDown={event => {
        const handle = event.target.closest('[data-sortable-handle]');
        if (!handle || disabled) return;
        const drag = motion.current.drag;
        if (drag && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
        } else if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          if (event.repeat) return;
          if (!drag) begin(handle);
          else if (drag.keyboard) finish(false);
        } else if (drag?.keyboard && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const last = drag.rows.length - 1;
          const to = event.key === 'Home' ? 0 : event.key === 'End' ? last
            : clamp(drag.to + (event.key === 'ArrowUp' ? -1 : 1), 0, last);
          previewMove(drag, to);
          drag.rows[to].slot.scrollIntoView({block: 'nearest'});
          queue();
        }
      }}
      onClick={event => {
        const handle = event.target.closest('[data-sortable-handle]');
        if (event.detail !== 0 || !handle || disabled) return;
        if (!motion.current.drag) begin(handle);
        else if (motion.current.drag.keyboard) finish(false);
      }}>
      {items.map((item, index) => {
        const position = (preview ? projectedIndex(index, preview) : index) + 1;
        return <li className="spring-sortable-slot" key={item.id} data-sortable-slot={item.id}>
          <div className="spring-sortable-card">
            {renderItem(item, position)}
            <button type="button" className="spring-sortable-handle" data-sortable-handle=""
              aria-label={labels.handle(item, position, items.length)} aria-describedby={instructionsId}
              aria-pressed={Boolean(preview?.keyboard && index === preview.from)} disabled={disabled}>
              <GripVertical aria-hidden="true"/>
            </button>
          </div>
        </li>;
      })}
    </ol>
  </div>;
}
