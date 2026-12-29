import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, officialCliPath, startBridge, requestBridge, validate } from '../dsh/loopback/server.mjs';

test('desktop hosts resolve the installed CLI independently of PATH', () => {
  assert.equal(officialCliPath('darwin', '/Users/Mac User'), '/Users/Mac User/.local/bin/ego-browser');
  assert.equal(officialCliPath('win32', 'C:\\Users\\Win User'), 'C:\\Users\\Win User\\.local\\share\\ego\\active_version_dir\\ego-browser.exe');
  assert.throws(() => officialCliPath('linux', '/home/user'), /supports macOS and Windows/);
});

test('loopback rejects unauthenticated, browser-origin and foreign-space requests', async () => {
  let invoked = 0;
  const bridge = await startBridge({
    run: async request => {
      invoked++;
      return request.action === 'create'
        ? { spaceId: 7 }
        : request.action === 'spaces'
          ? { coverage: 'recent-tab-titles', spaces: [{ id: 0, recentTabTitles: ['Example'] }] }
          : { finished: true };
    },
  });
  try {
    assert.equal((await fetch(bridge.endpoint, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(bridge.endpoint, { method: 'POST', headers: { Origin: 'https://example.com', Authorization: 'Bearer ' + bridge.token }, body: '{}' })).status, 403);
    await assert.rejects(requestBridge(bridge, { action: 'snapshot', spaceId: 123 }), /does not own/);
    await assert.rejects(requestBridge(bridge, { action: 'mouse_click', spaceId: 123, x: 10, y: 20 }), /does not own/);
    assert.equal(invoked, 0);
    const health = await requestBridge(bridge, { action: 'health' });
    assert.deepEqual(health.ownedSpaces, []);
    assert.equal(health.browserInventory, 'use-spaces-action');
    assert.equal(health.arbitraryHostCode, false);
    assert.equal(Object.hasOwn(health, 'activeSpaces'), false);
    const spaces = await requestBridge(bridge, { action: 'spaces' });
    assert.deepEqual(spaces, { coverage: 'recent-tab-titles', spaces: [{ id: 0, recentTabTitles: ['Example'] }] });
    assert.equal(invoked, 1);
    assert.equal((await requestBridge(bridge, { action: 'create', name: 'test' })).spaceId, 7);
    await requestBridge(bridge, { action: 'finish', spaceId: 7 });
    await assert.rejects(requestBridge(bridge, { action: 'snapshot', spaceId: 7 }), /does not own/);
    assert.equal(invoked, 3);
  } finally {
    await bridge.close();
  }
});

test('requests allow only fixed browser operations and treat text as data', () => {
  for (const action of ['eval', 'run_js', 'shell', 'exec', 'cdp']) assert.throws(() => validate({ action }));
  for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'http://user:pass@example.com']) {
    assert.throws(() => validate({ action: 'navigate', spaceId: 7, url }));
  }
  const text = '中文 "); import("node:fs"); //';
  assert.equal(validate({ action: 'fill', spaceId: 7, selector: '#x', text, artifactPath: 'D:/bad' }).text, text);
  assert.equal(validate({ action: 'fill', spaceId: 7, selector: '#x', text, artifactPath: 'D:/bad' }).artifactPath, undefined);
});

test('0.5.0 action shapes remain backward compatible and new optional parameters validate strictly', () => {
  assert.equal(ACTIONS.length, 18);

  // Existing 0.5.0 shapes without new optional parameters
  assert.deepEqual(validate({ action: 'health' }), { action: 'health' });
  assert.deepEqual(validate({ action: 'spaces' }), { action: 'spaces' });
  assert.deepEqual(validate({ action: 'create', name: 'goal' }), { action: 'create', name: 'goal' });
  assert.deepEqual(validate({ action: 'navigate', spaceId: 1, url: 'about:blank' }), { action: 'navigate', spaceId: 1, url: 'about:blank' });
  assert.deepEqual(validate({ action: 'snapshot', spaceId: 1 }), { action: 'snapshot', spaceId: 1 });
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1 }), { action: 'screenshot', spaceId: 1 });
  assert.deepEqual(validate({ action: 'click', spaceId: 1, selector: '@5' }), { action: 'click', spaceId: 1, selector: '@5' });
  assert.deepEqual(validate({ action: 'fill', spaceId: 1, selector: '@5', text: '' }), { action: 'fill', spaceId: 1, selector: '@5', text: '' });
  assert.deepEqual(validate({ action: 'finish', spaceId: 1 }), { action: 'finish', spaceId: 1 });

  // Enhanced existing actions
  assert.deepEqual(validate({ action: 'snapshot', spaceId: 1, fullPage: true }), { action: 'snapshot', spaceId: 1, fullPage: true });
  assert.throws(() => validate({ action: 'snapshot', spaceId: 1, fullPage: 'yes' }), /fullPage/);
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1, fullPage: false }), { action: 'screenshot', spaceId: 1, fullPage: false });
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1, format: 'jpeg', quality: 80 }), { action: 'screenshot', spaceId: 1, format: 'jpeg', quality: 80 });
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1, quality: 40 }), { action: 'screenshot', spaceId: 1, quality: 40 });
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1, quality: 95 }), { action: 'screenshot', spaceId: 1, quality: 95 });
  assert.deepEqual(validate({ action: 'screenshot', spaceId: 1, format: 'png', fullPage: true }), { action: 'screenshot', spaceId: 1, format: 'png', fullPage: true });
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, fullPage: 1 }), /fullPage/);
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, format: 'webp' }), /format/);
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, quality: 39 }), /quality/);
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, quality: 96 }), /quality/);
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, quality: 80.5 }), /quality/);
  assert.throws(() => validate({ action: 'screenshot', spaceId: 1, format: 'png', quality: 80 }), /only supported for jpeg/);

  assert.deepEqual(
    validate({
      action: 'click',
      spaceId: 2,
      selector: 'css:canvas',
      button: 'right',
      clickCount: 2,
      delay: 50,
      position: { x: 100.5, y: 200 },
      force: true,
      timeout: 5000,
    }),
    {
      action: 'click',
      spaceId: 2,
      selector: 'css:canvas',
      button: 'right',
      clickCount: 2,
      delay: 50,
      position: { x: 100.5, y: 200 },
      force: true,
      timeout: 5000,
    }
  );
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', button: 'back' }), /button/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', clickCount: 4 }), /clickCount/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', clickCount: 1.5 }), /clickCount/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', delay: -1 }), /delay/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', delay: 2001 }), /delay/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', position: { x: -1, y: 0 } }), /position\.x/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', position: { x: 0, y: 100001 } }), /position\.y/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', force: 'true' }), /force/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', timeout: 99 }), /timeout/);
  assert.throws(() => validate({ action: 'click', spaceId: 2, selector: '@1', timeout: 30001 }), /timeout/);

  assert.deepEqual(validate({ action: 'fill', spaceId: 2, selector: '@1', text: 'abc', timeout: 10000 }), {
    action: 'fill', spaceId: 2, selector: '@1', text: 'abc', timeout: 10000,
  });
  assert.throws(() => validate({ action: 'fill', spaceId: 2, selector: '@1', text: 'abc', timeout: 50 }), /timeout/);

  // New actions: hover, mouse_click, mouse_move, mouse_drag, mouse_wheel, press, type_text
  assert.deepEqual(validate({ action: 'hover', spaceId: 2, selector: '@3', position: { x: 4, y: 5 }, force: true, timeout: 1200 }), {
    action: 'hover', spaceId: 2, selector: '@3', position: { x: 4, y: 5 }, force: true, timeout: 1200,
  });
  assert.throws(() => validate({ action: 'hover', spaceId: 2 }), /selector/);

  assert.deepEqual(validate({ action: 'mouse_click', spaceId: 2, x: 50, y: 80, button: 'middle', clickCount: 3, delay: 25 }), {
    action: 'mouse_click', spaceId: 2, x: 50, y: 80, button: 'middle', clickCount: 3, delay: 25,
  });
  assert.throws(() => validate({ action: 'mouse_click', spaceId: 2, x: Number.NaN, y: 10 }), /x/);
  assert.throws(() => validate({ action: 'mouse_click', spaceId: 2, x: 10, y: Number.POSITIVE_INFINITY }), /y/);

  assert.deepEqual(validate({ action: 'mouse_move', spaceId: 2, x: 0, y: 100000, steps: 12 }), {
    action: 'mouse_move', spaceId: 2, x: 0, y: 100000, steps: 12,
  });
  assert.throws(() => validate({ action: 'mouse_move', spaceId: 2, x: 1, y: 2, steps: 0 }), /steps/);
  assert.throws(() => validate({ action: 'mouse_move', spaceId: 2, x: 1, y: 2, steps: 51 }), /steps/);

  assert.deepEqual(validate({ action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: 300, toY: 400 }), {
    action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: 300, toY: 400, steps: 10,
  });
  assert.deepEqual(validate({ action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: 300, toY: 400, button: 'left', steps: 25 }), {
    action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: 300, toY: 400, button: 'left', steps: 25,
  });
  assert.throws(() => validate({ action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: -5, toY: 400 }), /toX/);
  assert.throws(() => validate({ action: 'mouse_drag', spaceId: 2, x: 10, y: 20, toX: 5, toY: 100001 }), /toY/);

  assert.deepEqual(validate({ action: 'mouse_wheel', spaceId: 2, deltaY: 500 }), {
    action: 'mouse_wheel', spaceId: 2, deltaX: 0, deltaY: 500,
  });
  assert.deepEqual(validate({ action: 'mouse_wheel', spaceId: 2, deltaX: -120, x: 100, y: 200 }), {
    action: 'mouse_wheel', spaceId: 2, deltaX: -120, deltaY: 0, x: 100, y: 200,
  });
  assert.deepEqual(validate({ action: 'mouse_wheel', spaceId: 2, deltaY: 240, selector: 'css:#list', force: true, timeout: 2000 }), {
    action: 'mouse_wheel', spaceId: 2, deltaX: 0, deltaY: 240, selector: 'css:#list', force: true, timeout: 2000,
  });
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2 }), /non-zero/);
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2, deltaX: 0, deltaY: 0 }), /non-zero/);
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2, deltaY: 20001 }), /deltaY/);
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2, deltaX: -20001 }), /deltaX/);
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2, deltaY: 100, x: 50 }), /both x and y/);
  assert.throws(() => validate({ action: 'mouse_wheel', spaceId: 2, deltaY: 100, selector: '@1', x: 50, y: 60 }), /not both/);

  assert.deepEqual(validate({ action: 'press', spaceId: 2, key: 'ControlOrMeta+a', delay: 20 }), {
    action: 'press', spaceId: 2, key: 'ControlOrMeta+a', delay: 20,
  });
  assert.throws(() => validate({ action: 'press', spaceId: 2, key: '   ' }), /key/);
  assert.throws(() => validate({ action: 'press', spaceId: 2, key: 'a'.repeat(65) }), /key/);
  assert.throws(() => validate({ action: 'press', spaceId: 2, key: 'Enter', delay: 2001 }), /delay/);

  assert.deepEqual(validate({ action: 'type_text', spaceId: 2, text: 'Hello', delay: 15 }), {
    action: 'type_text', spaceId: 2, text: 'Hello', delay: 15,
  });
  assert.throws(() => validate({ action: 'type_text', spaceId: 2, text: '' }), /1–16000/);
  assert.throws(() => validate({ action: 'type_text', spaceId: 2, text: 'a'.repeat(16001) }), /1–16000/);
  assert.throws(() => validate({ action: 'type_text', spaceId: 2, text: 'hi', delay: 501 }), /delay/);

  // list_images & save_image
  assert.deepEqual(validate({ action: 'list_images', spaceId: 2 }), { action: 'list_images', spaceId: 2 });
  assert.deepEqual(validate({ action: 'list_images', spaceId: 2, limit: 25 }), { action: 'list_images', spaceId: 2, limit: 25 });
  assert.throws(() => validate({ action: 'list_images', spaceId: 2, limit: 0 }), /limit/);
  assert.throws(() => validate({ action: 'list_images', spaceId: 2, limit: 101 }), /limit/);
  assert.throws(() => validate({ action: 'list_images', spaceId: 2, limit: 2.5 }), /limit/);

  assert.deepEqual(validate({ action: 'save_image', spaceId: 2, url: 'https://cdn.example.com/a.webp', filename: 'hero' }), {
    action: 'save_image', spaceId: 2, url: 'https://cdn.example.com/a.webp', filename: 'hero',
  });
  assert.deepEqual(validate({ action: 'save_image', spaceId: 2, selector: 'css:#hero' }), {
    action: 'save_image', spaceId: 2, selector: 'css:#hero',
  });
  assert.deepEqual(validate({ action: 'save_image', spaceId: 2, url: 'data:image/png;base64,iVBORw0KGgo=' }), {
    action: 'save_image', spaceId: 2, url: 'data:image/png;base64,iVBORw0KGgo=',
  });
  assert.deepEqual(validate({ action: 'save_image', spaceId: 2, url: 'blob:https://example.com/1234' }), {
    action: 'save_image', spaceId: 2, url: 'blob:https://example.com/1234',
  });
  assert.throws(() => validate({ action: 'save_image', spaceId: 2 }), /either url or selector/);
  assert.throws(() => validate({ action: 'save_image', spaceId: 2, url: 'https://example.com/a.png', selector: 'img' }), /not both/);
  for (const badUrl of [
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    'chrome://settings',
    'http://user:pass@example.com/a.png',
    'data:text/html,<h1>x</h1>',
    'data:image/svg+xml,<svg></svg>',
    'blob:file:///tmp/x',
  ]) {
    assert.throws(() => validate({ action: 'save_image', spaceId: 2, url: badUrl }), `Expected invalid save_image url to throw: ${badUrl}`);
  }
  for (const badName of ['../evil', 'a/b', 'a\\b', 'C:\\evil', 'bad\0name', 'bad:name', 'foo.', 'CON', 'CON.png', 'CON .png', 'nul.jpg', 'COM1', 'LPT9.webp', '.hidden']) {
    assert.throws(() => validate({ action: 'save_image', spaceId: 2, url: 'https://example.com/a.png', filename: badName }), `Expected invalid filename to throw: ${badName}`);
  }
  assert.throws(() => validate({ action: 'download', spaceId: 2, url: 'https://example.com/a.exe' }), /Unsupported action/);
  assert.throws(() => validate({ action: 'list_resources', spaceId: 2 }), /Unsupported action/);
});

test('bridge returns specific validation errors instead of opaque failures', async () => {
  const bridge = await startBridge({ run: async () => ({ ok: true }) });
  try {
    await assert.rejects(
      requestBridge(bridge, { action: 'mouse_wheel', spaceId: 1, deltaX: 0, deltaY: 0 }),
      /non-zero deltaX or deltaY/
    );
    await assert.rejects(
      requestBridge(bridge, { action: 'mouse_wheel', spaceId: 1, deltaY: 100, selector: '@1', x: 1, y: 2 }),
      /not both/
    );
  } finally {
    await bridge.close();
  }
});

test('native operations are serialized across HTTP clients', async () => {
  let active = 0, max = 0, count = 0;
  const bridge = await startBridge({
    run: async () => {
      active++;
      max = Math.max(max, active);
      await new Promise(r => setTimeout(r, 10));
      active--;
      return { spaceId: ++count };
    },
  });
  try {
    await Promise.all([requestBridge(bridge, { action: 'create', name: 'a' }), requestBridge(bridge, { action: 'create', name: 'b' })]);
    assert.equal(max, 1);
  } finally {
    await bridge.close();
  }
});
