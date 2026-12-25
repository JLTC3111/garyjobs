import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import React from 'react';
import {JSDOM} from 'jsdom';
import {build} from 'esbuild';
import {isNearView, wrap} from '../src/components/flex-carousel-view.js';

const photos = createRequire(import.meta.url)('../src/data/photos.json');
const bundle = await build({entryPoints: ['src/components/PhotoGallery.jsx'], bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external', loader: {'.css': 'empty'}, jsx: 'automatic'});

// Runs the real gallery and carousel. Only the WebGL library, the clock and the network are replaced.
async function gallery(width, height = 520) {
  const dom = new JSDOM('<div id="gallery"></div>', {url: 'https://jobs.garyhome.vn/', pretendToBeVisual: true}), w = dom.window;
  const saved = {window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT};
  Object.assign(globalThis, {window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true});
  Object.defineProperty(w.HTMLElement.prototype, 'clientWidth', {get: () => width});
  Object.defineProperty(w.HTMLElement.prototype, 'clientHeight', {get: () => height});
  w.matchMedia = () => ({matches: false});
  const gl = new Proxy({canvas: w.document.createElement('canvas')}, {get: (own, key) => key in own ? own[key] : /^[A-Z_0-9]+$/.test(String(key)) ? 1 : () => null});
  w.HTMLCanvasElement.prototype.getContext = type => type === 'webgl2' ? gl : null;
  class Part {
    constructor(_, options = {}) { this.uniforms = options.uniforms; this.texture = {bind() {}}; }
    setBlendFunc() {} setSize() {} update() {}
  }
  const ogl = {Program: Part, Mesh: Part, Triangle: Part, Plane: Part, Texture: Part, RenderTarget: Part, Renderer: class {
    gl = gl; isWebgl2 = true; getExtension() { return null; } setSize() {} render() {} bindFramebuffer() {}
  }};
  const requested = [];
  class Photo {
    set src(src) {
      requested.push(src);
      ({width: this.naturalWidth, height: this.naturalHeight} = photos.find(photo => photo.src === src));
      queueMicrotask(() => this.onload?.());
    }
  }
  let clock = 0, frames = [];
  class Observer { constructor(callback) { this.callback = callback; } observe() { this.callback([{isIntersecting: true}]); } disconnect() {} }
  const require = createRequire(import.meta.url), module = {exports: {}};
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, require: name => name === 'ogl' ? ogl : require(name), process, console,
    window: w, document: w.document, KeyboardEvent: w.KeyboardEvent, Image: Photo, IntersectionObserver: Observer, ResizeObserver: Observer,
    performance: {now: () => clock}, requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
  });
  const run = seconds => React.act(async () => {
    for (let left = seconds * 60; left > 0; left--) {
      clock += 1000 / 60;
      const due = frames; frames = [];
      due.forEach(callback => callback(clock));
      await null;
    }
  });
  let mounted;
  await React.act(async () => { mounted = module.exports.mountPhotoGallery(w.document.getElementById('gallery'), {locale: 'en'}); });
  await run(0.2);
  return {
    requested, run, document: w.document,
    async next(times) {
      for (let i = 0; i < times; i++) {
        await React.act(async () => w.document.querySelector('.photo-gallery-arrow[aria-label="Next photo"]').click());
        await run(0.5);
      }
    },
    async close() {
      await React.act(async () => mounted.unmount());
      for (const [key, value] of [['window', saved.window], ['document', saved.document], ['IS_REACT_ACT_ENVIRONMENT', saved.act]]) {
        if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
      }
      w.close();
    },
  };
}

test('every card that can be seen is near the view at any position', () => {
  const cardHeight = 260, gap = 12, widths = photos.map(photo => photo.width / photo.height * cardHeight), centers = [];
  let loop = 0;
  for (const width of widths) { centers.push(loop + width / 2); loop += width + gap; }
  for (const view of [320, 390, 768, 1440, 2560]) for (let position = -loop; position < loop; position += 97) {
    widths.forEach((width, index) => {
      const visible = Math.abs(wrap(centers[index] - position, loop)) - width / 2 < view / 2;
      if (visible) assert.ok(isNearView({centers, widths, loop}, index, position, view), `${view}px view, card ${index} at ${position}`);
    });
  }
});

for (const [screen, width, most] of [['phone', 390, 9], ['computer', 1440, 18]]) {
  test(`opening the gallery on a ${screen} downloads only the photos near the view`, async () => {
    const h = await gallery(width);
    try {
      assert.match(h.document.querySelector('.flex-carousel__live').textContent, /photo 1 of 58$/, 'the gallery must open on the first photo');
      assert.ok(h.requested.includes(photos[0].src));
      assert.ok(h.requested.length >= 3 && h.requested.length <= most, `${h.requested.length} photos requested`);
      await h.run(3);
      assert.ok(h.requested.length <= most, 'waiting must not download more');
      assert.ok(h.document.querySelector('.flex-carousel__caption'), 'the opening animation must not wait for the photos that were not requested');
    } finally { await h.close(); }
  });
}

test('browsing downloads each further photo once, just before it comes into view', async () => {
  const h = await gallery(390);
  try {
    const first = h.requested.length;
    await h.next(3);
    assert.match(h.document.querySelector('.flex-carousel__live').textContent, /photo 4 of 58$/);
    assert.ok(h.requested.length > first && h.requested.length <= first + 5, `${first} then ${h.requested.length}`);
    await h.next(photos.length);
    assert.equal(new Set(h.requested).size, h.requested.length, 'a photo was requested twice');
    assert.equal(h.requested.length, photos.length);
  } finally { await h.close(); }
});

test('choosing an album downloads only that album near the view', async () => {
  const h = await gallery(390);
  try {
    const before = h.requested.length, hanoi = photos.filter(photo => photo.region === 'hanoi').map(photo => photo.src);
    await React.act(async () => [...h.document.querySelectorAll('.photo-gallery-filter')].at(-1).click());
    await h.run(0.5);
    const added = h.requested.slice(before);
    assert.match(h.document.querySelector('.flex-carousel__live').textContent, new RegExp(`photo 1 of ${hanoi.length}$`));
    assert.ok(added.includes(hanoi[0]) && added.length <= 9, `${added.length} photos requested`);
    assert.ok(added.every(src => hanoi.includes(src)));
  } finally { await h.close(); }
});
