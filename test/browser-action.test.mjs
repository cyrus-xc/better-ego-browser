import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatch, readJpegDimensions, readPageMetrics, readPngDimensions } from '../dsh/loopback/browser-action.mjs';
import { saveVerifiedRasterImage, sniffRasterImage } from '../dsh/loopback/image-utils.mjs';

function makeMinimalJpeg(width, height) {
  // Valid SOI + SOF0 header + EOI enough for magic + dimension parsing
  const buf = Buffer.alloc(15);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(9, 4);      // segment length
  buf[6] = 8;                   // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 1;                  // components
  buf[12] = 0;
  buf[13] = 0xff; buf[14] = 0xd9; // EOI
  return buf;
}

function createMockRuntime(overrides = {}) {
  const calls = [];
  const { mouse: mouseOverrides, keyboard: keyboardOverrides, ...pageOverrides } = overrides;
  const page = {
    async goto(url) { calls.push(['goto', url]); },
    async click(selector, opts) { calls.push(['click', selector, opts]); },
    async fill(selector, text, opts) { calls.push(['fill', selector, text, opts]); },
    async hover(selector, opts) { calls.push(['hover', selector, opts]); },
    async screenshot(opts) { calls.push(['screenshot', opts]); return opts.path; },
    async snapshot(opts) { calls.push(['snapshot', opts]); return opts?.scope === 'full_page' ? 'FULL_SNAPSHOT' : 'VIEWPORT_SNAPSHOT'; },
    async title() { return 'Demo Title'; },
    async url() { return 'https://example.test/'; },
    async info() { return { url: 'https://example.test/', title: 'Demo Title', w: 1200, h: 800, sx: 10, sy: 250, pw: 1200, ph: 2400 }; },
    mouse: {
      async click(x, y, opts) { calls.push(['mouse.click', x, y, opts]); },
      async move(x, y, opts) { calls.push(['mouse.move', x, y, opts]); },
      async down(opts) { calls.push(['mouse.down', opts]); },
      async up(opts) { calls.push(['mouse.up', opts]); },
      async wheel(dx, dy, opts) { calls.push(['mouse.wheel', dx, dy, opts]); },
      ...mouseOverrides,
    },
    keyboard: {
      async press(key, opts) { calls.push(['keyboard.press', key, opts]); },
      async type(text, opts) { calls.push(['keyboard.type', text, opts]); },
      async insertText(text) { calls.push(['keyboard.insertText', text]); },
      ...keyboardOverrides,
    },
    ...pageOverrides,
  };

  const runtime = {
    async listTaskSpaces() { return [{ id: 0, recentTabTitles: ['Home'] }]; },
    async taskSpace(arg) {
      calls.push(['taskSpace', arg]);
      return {
        spaceId: typeof arg === 'number' ? arg : 42,
        page(id) { assert.equal(id, 'p1'); return page; },
        async finish(opts) { calls.push(['finish', opts]); },
      };
    },
  };
  return { calls, page, runtime };
}

test('readPageMetrics normalizes official w/h/sx/sy/pw/ph and degrades safely when page.info is missing or fails', async () => {
  assert.deepEqual(
    await readPageMetrics({ async info() { return { w: 1509, h: 743, sx: 0, sy: 120, pw: 1509, ph: 3000 }; } }),
    { viewport: { width: 1509, height: 743 }, scroll: { x: 0, y: 120, pageWidth: 1509, pageHeight: 3000 } }
  );
  assert.deepEqual(await readPageMetrics({}), {});
  assert.deepEqual(await readPageMetrics({ async info() { throw new Error('unsupported'); } }), {});
});

test('readJpegDimensions and readPngDimensions parse valid headers and reject invalid buffers', () => {
  assert.deepEqual(readJpegDimensions(makeMinimalJpeg(1497, 764)), { width: 1497, height: 764 });
  assert.equal(readJpegDimensions(Buffer.from('not a jpeg')), null);

  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(1200, 16);
  png.writeUInt32BE(800, 20);
  assert.deepEqual(readPngDimensions(png), { width: 1200, height: 800 });
  assert.equal(readPngDimensions(makeMinimalJpeg(10, 10)), null);
});

test('snapshot, screenshot fallback, click, fill and hover pass optional arguments and include viewport/scroll metrics', async () => {
  const { calls, runtime } = createMockRuntime();

  const snapFull = await dispatch({ action: 'snapshot', spaceId: 5, fullPage: true }, runtime);
  assert.equal(snapFull.snapshot, 'FULL_SNAPSHOT');
  assert.deepEqual(snapFull.viewport, { width: 1200, height: 800 });
  assert.deepEqual(snapFull.scroll, { x: 10, y: 250, pageWidth: 1200, pageHeight: 2400 });

  // Without page.cdp, screenshot gracefully falls back to PNG and normalizes .jpg -> .png
  const shot = await dispatch({ action: 'screenshot', spaceId: 5, fullPage: true, artifactPath: 'C:/tmp/a.jpg' }, runtime);
  assert.deepEqual(shot, {
    path: 'C:/tmp/a.png',
    format: 'png',
    mimeType: 'image/png',
    viewport: { width: 1200, height: 800 },
    scroll: { x: 10, y: 250, pageWidth: 1200, pageHeight: 2400 },
  });
  assert.deepEqual(calls.find(c => c[0] === 'screenshot'), ['screenshot', { path: 'C:/tmp/a.png', fullPage: true }]);

  await dispatch({
    action: 'click',
    spaceId: 5,
    selector: 'css:canvas',
    button: 'right',
    clickCount: 2,
    delay: 40,
    position: { x: 12, y: 34 },
    force: true,
    timeout: 4000,
  }, runtime);
  assert.deepEqual(calls.find(c => c[0] === 'click'), [
    'click',
    'css:canvas',
    { button: 'right', clickCount: 2, delay: 40, position: { x: 12, y: 34 }, force: true, timeout: 4000, label: 'perform requested browser action' },
  ]);

  await dispatch({ action: 'fill', spaceId: 5, selector: '@2', text: 'hello', timeout: 5000 }, runtime);
  assert.deepEqual(calls.find(c => c[0] === 'fill'), ['fill', '@2', 'hello', { timeout: 5000 }]);

  await dispatch({ action: 'hover', spaceId: 5, selector: '@3', position: { x: 5, y: 6 }, force: true, timeout: 1500 }, runtime);
  assert.deepEqual(calls.find(c => c[0] === 'hover'), [
    'hover',
    '@3',
    { position: { x: 5, y: 6 }, force: true, timeout: 1500, label: 'hover requested browser element' },
  ]);
});

test('screenshot uses CDP JPEG with 1/dpr CSS-pixel scale by default, supports explicit PNG, and falls back on CDP error', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ego-shot-unit-'));
  try {
    // 1. Default JPEG capture via CDP with DPR=1.5 -> scale=1/1.5
    const jpegBuf = makeMinimalJpeg(1200, 800);
    const cdpCalls = [];
    const { runtime } = createMockRuntime({
      async evaluate() { return 1.5; },
      async cdp(method, params) {
        cdpCalls.push([method, params]);
        return { data: jpegBuf.toString('base64') };
      },
    });
    const jpgPath = path.join(dir, 'shot.jpg');
    const res = await dispatch({ action: 'screenshot', spaceId: 5, artifactPath: jpgPath }, runtime);
    assert.equal(res.format, 'jpeg');
    assert.equal(res.mimeType, 'image/jpeg');
    assert.equal(res.width, 1200);
    assert.equal(res.height, 800);
    assert.equal(res.bytes, jpegBuf.length);
    assert.equal(res.path, jpgPath);
    assert.deepEqual(await readFile(jpgPath), jpegBuf);
    assert.deepEqual(cdpCalls, [[
      'Page.captureScreenshot',
      {
        format: 'jpeg',
        quality: 80,
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 10, y: 250, width: 1200, height: 800, scale: 1 / 1.5 },
      },
    ]]);

    // 2. Explicit PNG bypasses CDP completely
    const cdpCalls2 = [];
    const { calls: calls2, runtime: rt2 } = createMockRuntime({
      async cdp(method) { cdpCalls2.push(method); throw new Error('should not call cdp for png'); },
    });
    const pngPath = path.join(dir, 'explicit.png');
    const resPng = await dispatch({ action: 'screenshot', spaceId: 5, format: 'png', artifactPath: pngPath }, rt2);
    assert.equal(resPng.format, 'png');
    assert.equal(resPng.mimeType, 'image/png');
    assert.equal(cdpCalls2.length, 0);
    assert.deepEqual(calls2.find(c => c[0] === 'screenshot'), ['screenshot', { path: pngPath }]);

    // 3. CDP throwing or returning mismatched dimensions falls back cleanly to PNG (.jpg -> .png)
    const { calls: calls3, runtime: rt3 } = createMockRuntime({
      async cdp() { throw new Error('CDP disabled'); },
    });
    const resFallback = await dispatch({ action: 'screenshot', spaceId: 5, artifactPath: path.join(dir, 'fallback.jpg') }, rt3);
    assert.equal(resFallback.format, 'png');
    assert.equal(resFallback.mimeType, 'image/png');
    assert.ok(resFallback.path.endsWith('fallback.png'));
    assert.ok(calls3.some(c => c[0] === 'screenshot'));

    const { calls: calls4, runtime: rt4 } = createMockRuntime({
      async cdp() { return { data: makeMinimalJpeg(1800, 1200).toString('base64') }; },
    });
    const resDimFallback = await dispatch({ action: 'screenshot', spaceId: 5, artifactPath: path.join(dir, 'dim.jpg') }, rt4);
    assert.equal(resDimFallback.format, 'png');
    assert.equal(resDimFallback.mimeType, 'image/png');
    assert.ok(resDimFallback.path.endsWith('dim.png'));
    assert.ok(calls4.some(c => c[0] === 'screenshot'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mouse_drag releases mouse button in finally even when drag movement throws', async () => {
  const { calls, runtime } = createMockRuntime({
    mouse: {
      async move(x, y, opts) {
        calls.push(['mouse.move', x, y, opts]);
        if (x === 300) throw new Error('drag interrupted');
      },
    },
  });

  await assert.rejects(
    dispatch({ action: 'mouse_drag', spaceId: 5, x: 10, y: 20, toX: 300, toY: 400, button: 'right', steps: 15 }, runtime),
    /drag interrupted/
  );
  assert.deepEqual(calls, [
    ['taskSpace', 5],
    ['mouse.move', 10, 20, undefined],
    ['mouse.down', { button: 'right' }],
    ['mouse.move', 300, 400, { steps: 15, label: 'drag pointer across page' }],
    ['mouse.up', { button: 'right' }],
  ]);
});

test('mouse_wheel positions pointer via selector, explicit coordinates, or viewport center before scrolling', async () => {
  // 1. Selector targeting (without evaluate, and with evaluate geometry sync)
  {
    const { calls, runtime } = createMockRuntime();
    await dispatch({ action: 'mouse_wheel', spaceId: 5, selector: 'css:#panel', force: true, timeout: 2500, deltaX: 0, deltaY: 300 }, runtime);
    const seq = calls.filter(c => c[0] === 'hover' || c[0] === 'mouse.move' || c[0] === 'mouse.wheel');
    assert.deepEqual(seq, [
      ['hover', 'css:#panel', { force: true, timeout: 2500, label: 'focus scroll container' }],
      ['mouse.wheel', 0, 300, { label: 'scroll page with mouse wheel' }],
    ]);
  }
  {
    const { calls, runtime } = createMockRuntime({ async evaluate() { return { x: 153, y: 101 }; } });
    await dispatch({ action: 'mouse_wheel', spaceId: 5, selector: 'css:#panel', deltaX: 0, deltaY: 300 }, runtime);
    const seq = calls.filter(c => c[0] === 'hover' || c[0] === 'mouse.move' || c[0] === 'mouse.wheel');
    assert.deepEqual(seq, [
      ['hover', 'css:#panel', { label: 'focus scroll container' }],
      ['mouse.move', 153, 101, undefined],
      ['mouse.wheel', 0, 300, { label: 'scroll page with mouse wheel' }],
    ]);
  }

  // 2. Explicit x/y coordinates
  {
    const { calls, runtime } = createMockRuntime();
    await dispatch({ action: 'mouse_wheel', spaceId: 5, x: 420, y: 310, deltaX: -50, deltaY: 120 }, runtime);
    const seq = calls.filter(c => c[0] === 'hover' || c[0] === 'mouse.move' || c[0] === 'mouse.wheel');
    assert.deepEqual(seq, [
      ['mouse.move', 420, 310, undefined],
      ['mouse.wheel', -50, 120, { label: 'scroll page with mouse wheel' }],
    ]);
  }

  // 3. Default viewport center (1200x800 -> 600, 400)
  {
    const { calls, runtime } = createMockRuntime();
    await dispatch({ action: 'mouse_wheel', spaceId: 5, deltaX: 0, deltaY: 600 }, runtime);
    const seq = calls.filter(c => c[0] === 'hover' || c[0] === 'mouse.move' || c[0] === 'mouse.wheel');
    assert.deepEqual(seq, [
      ['mouse.move', 600, 400, undefined],
      ['mouse.wheel', 0, 600, { label: 'scroll page with mouse wheel' }],
    ]);
  }

  // 4. Fails cleanly when neither selector nor x/y is given and page.info is unavailable
  {
    const { runtime } = createMockRuntime({ info: undefined });
    await assert.rejects(
      dispatch({ action: 'mouse_wheel', spaceId: 5, deltaX: 0, deltaY: 600 }, runtime),
      /Unable to determine viewport center/
    );
  }
});

test('press and type_text route to keyboard.press, keyboard.insertText, and keyboard.type', async () => {
  const { calls, runtime } = createMockRuntime();

  await dispatch({ action: 'press', spaceId: 5, key: 'Escape', delay: 15 }, runtime);
  await dispatch({ action: 'type_text', spaceId: 5, text: 'instant text' }, runtime);
  await dispatch({ action: 'type_text', spaceId: 5, text: 'typed text', delay: 25 }, runtime);

  assert.deepEqual(calls.filter(c => c[0].startsWith('keyboard.')), [
    ['keyboard.press', 'Escape', { delay: 15 }],
    ['keyboard.insertText', 'instant text'],
    ['keyboard.type', 'typed text', { delay: 25 }],
  ]);
});

test('sniffRasterImage accepts PNG/JPEG/WebP/GIF/AVIF (incl. mif1+avif) and rejects HTML/SVG polyglots, JS, EXE, ZIP, and PDF', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const jpeg = makeMinimalJpeg(16, 16);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  const gif87 = Buffer.from('GIF87a0000000000');
  const gif89 = Buffer.from('GIF89a0000000000');

  const avif = Buffer.alloc(20);
  avif.writeUInt32BE(20, 0);
  avif.write('ftypavif', 4, 'ascii');
  avif.write('mif1', 16, 'ascii');

  const avis = Buffer.alloc(16);
  avis.writeUInt32BE(16, 0);
  avis.write('ftypavis', 4, 'ascii');

  const mif1Avif = Buffer.alloc(24);
  mif1Avif.writeUInt32BE(24, 0);
  mif1Avif.write('ftypmif1', 4, 'ascii');
  mif1Avif.write('miafavif', 16, 'ascii');

  const mif1NonAvif = Buffer.alloc(24);
  mif1NonAvif.writeUInt32BE(24, 0);
  mif1NonAvif.write('ftypmif1', 4, 'ascii');
  mif1NonAvif.write('heicmiaf', 16, 'ascii');

  assert.deepEqual(sniffRasterImage(png), { ext: '.png', mimeType: 'image/png' });
  assert.deepEqual(sniffRasterImage(jpeg), { ext: '.jpg', mimeType: 'image/jpeg' });
  assert.deepEqual(sniffRasterImage(webp), { ext: '.webp', mimeType: 'image/webp' });
  assert.deepEqual(sniffRasterImage(gif87), { ext: '.gif', mimeType: 'image/gif' });
  assert.deepEqual(sniffRasterImage(gif89), { ext: '.gif', mimeType: 'image/gif' });
  assert.deepEqual(sniffRasterImage(avif), { ext: '.avif', mimeType: 'image/avif' });
  assert.deepEqual(sniffRasterImage(avis), { ext: '.avif', mimeType: 'image/avif' });
  assert.deepEqual(sniffRasterImage(mif1Avif), { ext: '.avif', mimeType: 'image/avif' });

  for (const nonRaster of [
    Buffer.from('<!--ftypavif--><script>alert(1)</script>'),
    Buffer.from('<svgftypavif xmlns="http://www.w3.org/2000/svg"></svg>'),
    Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(8)]), // boxSize = 0
    mif1NonAvif,
    Buffer.from('<!doctype html><html><body>hi</body></html>'),
    Buffer.from('console.log("pwned");'),
    Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    Buffer.from('PK\x03\x04\x14\x00\x00\x00\x08\x00000000'),
    Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj'),
    Buffer.from('plain text payload'),
    Buffer.alloc(0),
    Buffer.from('short'),
  ]) {
    assert.equal(sniffRasterImage(nonRaster), null);
  }
});

test('saveVerifiedRasterImage derives extension from magic bytes, enforces max size, and auto-suffixes duplicates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ego-saveimg-unit-'));
  try {
    const jpeg = makeMinimalJpeg(32, 24);
    // Caller-supplied dangerous or wrong extensions are NEVER trusted
    const first = await saveVerifiedRasterImage(jpeg, {
      artifactDir: dir,
      filename: 'payload.exe',
      sourceUrl: 'https://cdn.example.com/pic',
      method: 'cdp-resource',
    });
    assert.equal(first.filename, 'payload_exe.jpg');
    assert.equal(first.mimeType, 'image/jpeg');
    assert.equal(first.size, jpeg.length);
    assert.equal(path.dirname(first.path), path.resolve(dir));

    const second = await saveVerifiedRasterImage(jpeg, {
      artifactDir: dir,
      filename: 'hero.png',
      sourceUrl: 'https://cdn.example.com/hero.png',
      method: 'cdp-resource',
    });
    assert.equal(second.filename, 'hero.jpg');

    const dup = await saveVerifiedRasterImage(jpeg, {
      artifactDir: dir,
      filename: 'hero',
      sourceUrl: 'https://cdn.example.com/hero',
      method: 'cdp-resource',
    });
    assert.equal(dup.filename, 'hero-1.jpg');

    // Enforce 25 MiB / custom maxImageBytes cap
    await assert.rejects(
      saveVerifiedRasterImage(jpeg, { artifactDir: dir, maxImageBytes: 8, sourceUrl: 'https://example.com/x', method: 'cdp-resource' }),
      /exceeds maximum allowed size/
    );

    // Reject HTML payload without creating any file
    const beforeFiles = await readdir(dir);
    await assert.rejects(
      saveVerifiedRasterImage(Buffer.from('<!doctype html><p>not an image</p>'), { artifactDir: dir, sourceUrl: 'https://example.com/', method: 'page-fetch' }),
      /not a supported raster image/
    );
    assert.deepEqual(await readdir(dir), beforeFiles);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('save_image prefers cdp-resource (including childFrames), falls back to page.fetch, and rejects non-image elements', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ego-dispatch-img-'));
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  try {
    // 1. Nested childFrame cdp-resource succeeds without calling page.fetch
    let fetchCalled = 0;
    const { runtime: rtCdp } = createMockRuntime({
      async cdp(method, params) {
        if (method === 'Page.getResourceTree') {
          return {
            frameTree: {
              frame: { id: 'main', url: 'https://main.test/' },
              resources: [],
              childFrames: [{
                frame: { id: 'child-1', url: 'https://frame.test/' },
                resources: [{ url: 'https://cdn.test/photo.png', type: 'Image', mimeType: 'image/png' }],
              }],
            },
          };
        }
        if (method === 'Page.getResourceContent' && params.frameId === 'child-1' && params.url === 'https://cdn.test/photo.png') {
          return { content: pngBuf.toString('base64'), base64Encoded: true };
        }
        throw new Error('not found');
      },
      async fetch() { fetchCalled++; throw new Error('should not fetch when cdp-resource matches'); },
    });
    const res1 = await dispatch({
      action: 'save_image',
      spaceId: 5,
      url: 'https://cdn.test/photo.png',
      artifactDir: dir,
      tempDir: dir,
    }, rtCdp);
    assert.equal(res1.method, 'cdp-resource');
    assert.equal(res1.filename, 'photo.png');
    assert.equal(res1.mimeType, 'image/png');
    assert.equal(fetchCalled, 0);
    assert.deepEqual(await readFile(res1.path), pngBuf);

    // 2. Not in Page.getResourceTree -> falls back cleanly to page.fetch
    const { runtime: rtFetch } = createMockRuntime({
      async cdp(method) {
        if (method === 'Page.getResourceTree') return { frameTree: { frame: { id: 'main' }, resources: [] } };
        throw new Error('not found');
      },
      async fetch(_url, opts) {
        await writeFile(opts.saveAs, pngBuf);
        return { ok: true, status: 200 };
      },
    });
    const res2 = await dispatch({
      action: 'save_image',
      spaceId: 5,
      url: 'https://main.test/direct-image',
      filename: 'direct',
      artifactDir: dir,
      tempDir: dir,
    }, rtFetch);
    assert.equal(res2.method, 'page-fetch');
    assert.equal(res2.filename, 'direct.png');
    assert.deepEqual(await readFile(res2.path), pngBuf);

    // 3. Tainted canvas falls back to clipped element PNG screenshot
    const { runtime: rtCanvas } = createMockRuntime({
      async evaluate() {
        return { tag: 'canvas', dataUrl: null, tainted: true, rect: { x: 10, y: 20, width: 100, height: 80 } };
      },
      async cdp(method) {
        if (method === 'Page.captureScreenshot') return { data: pngBuf.toString('base64') };
        if (method === 'Page.getLayoutMetrics') return { layoutViewport: { clientWidth: 1200 }, cssLayoutViewport: { clientWidth: 1200 } };
        throw new Error('unexpected cdp');
      },
    });
    const resCanvas = await dispatch({
      action: 'save_image',
      spaceId: 5,
      selector: 'css:#tainted',
      filename: 'tainted-art',
      artifactDir: dir,
      tempDir: dir,
    }, rtCanvas);
    assert.equal(resCanvas.method, 'canvas-export');
    assert.equal(resCanvas.filename, 'tainted-art.png');

    // 4. Non-image/non-canvas selector is rejected cleanly without clicking anything
    const { calls: btnCalls, runtime: rtBtn } = createMockRuntime({
      async evaluate() { return { tag: 'button' }; },
    });
    await assert.rejects(
      dispatch({ action: 'save_image', spaceId: 5, selector: 'css:#btn', artifactDir: dir, tempDir: dir }, rtBtn),
      /must target an <img> or <canvas>/
    );
    assert.equal(btnCalls.some(c => c[0] === 'click'), false);

    // 5. Untrusted DOM <img> src with file://, chrome://, blob:file://, or credentials is blocked before CDP or fetch
    for (const badDomSrc of [
      'file:///C:/Users/Public/secret.png',
      'chrome://resources/images/icon.png',
      'blob:file:///tmp/x',
      'http://user:pass@example.com/secret.png',
      'data:image/svg+xml,<svg></svg>',
    ]) {
      let cdpTouched = 0;
      let fetchTouched = 0;
      const { runtime: rtBadSrc } = createMockRuntime({
        async evaluate() { return { tag: 'img', src: badDomSrc, rect: { x: 0, y: 0, width: 10, height: 10 } }; },
        async cdp() { cdpTouched++; throw new Error('should never touch CDP'); },
        async fetch() { fetchTouched++; throw new Error('should never touch fetch'); },
      });
      await assert.rejects(
        dispatch({ action: 'save_image', spaceId: 5, selector: 'css:#evil', artifactDir: dir, tempDir: dir }, rtBadSrc),
        /Only HTTP, HTTPS|Only raster data:image|Only HTTP\/HTTPS blob|Credentials in URLs/
      );
      assert.equal(cdpTouched, 0, `CDP should not be called for ${badDomSrc}`);
      assert.equal(fetchTouched, 0, `fetch should not be called for ${badDomSrc}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
