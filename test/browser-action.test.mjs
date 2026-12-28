import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, readPageMetrics } from '../dsh/loopback/browser-action.mjs';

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

test('snapshot, screenshot, click, fill and hover pass optional arguments and include viewport/scroll metrics', async () => {
  const { calls, runtime } = createMockRuntime();

  const snapFull = await dispatch({ action: 'snapshot', spaceId: 5, fullPage: true }, runtime);
  assert.equal(snapFull.snapshot, 'FULL_SNAPSHOT');
  assert.deepEqual(snapFull.viewport, { width: 1200, height: 800 });
  assert.deepEqual(snapFull.scroll, { x: 10, y: 250, pageWidth: 1200, pageHeight: 2400 });

  const shot = await dispatch({ action: 'screenshot', spaceId: 5, fullPage: true, artifactPath: 'C:/tmp/a.png' }, runtime);
  assert.deepEqual(shot, {
    path: 'C:/tmp/a.png',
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
