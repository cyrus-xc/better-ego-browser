const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const { createRequire, registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');

const manifestPath = process.env.DSH_TEST_SDK_MANIFEST;
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

function createDshLoader() {
  const req = createRequire(manifestPath);
  const load = name => import(pathToFileURL(req.resolve(name)).href);
  const mcp = pathToFileURL(req.resolve('@deepseek-ai/dsh-mcp-client')).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === '@deepseek-ai/dsh-mcp-client' ? mcp : specifier, context);
    },
  });
  return { req, load, hook };
}

test('DSH compatibility check accepts 0.2.x, 0.3.x, and 0.4.x versions and peerDependencies match prereleases', {
  skip: !manifestPath && 'Set DSH_TEST_SDK_MANIFEST to run against the real DSH runtime',
}, async () => {
  const { req, load, hook } = createDshLoader();
  try {
    const { evaluatePluginCompatibility, getDshRuntimeVersion } = await load('@deepseek-ai/dsh-app-boot');
    const semver = req('semver');
    const runtimeVersion = getDshRuntimeVersion();

    for (const version of ['0.2.0-rc.1', '0.2.2-rc.5', '0.2.3-alpha.1', '0.3.0-alpha.1', '0.3.0-rc.4', '0.3.0', '0.4.0-alpha.1', '0.4.0-rc.2', '0.4.0', runtimeVersion]) {
      assert.equal(
        evaluatePluginCompatibility(pkg, {}, version),
        undefined,
        `Expected engines.dsh compatibility for ${version}`
      );
      assert.equal(
        semver.satisfies(version, pkg.peerDependencies['@deepseek-ai/dsh-mcp-client']),
        true,
        `Expected peerDependencies to satisfy ${version} without includePrerelease`
      );
    }

    // Verify DSH Plugin Manager detail/locale resolution reads our package cleanly
    const { localFiles, readPackageDocument, languageChain } = await load('@deepseek-ai/dsh-plugin-detail');
    const pkgRoot = path.join(__dirname, '..');
    const files = localFiles(pkgRoot);
    for (const locale of ['en', 'zh']) {
      const doc = await readPackageDocument(files, '', languageChain(locale), 1024 * 1024, AbortSignal.timeout(5000));
      assert.ok(doc && doc.origin === 'readme' && typeof doc.markdown === 'string' && doc.markdown.length > 0, `Expected readable detail doc for locale ${locale}`);
    }
  } finally {
    hook.deregister();
  }
});

test('DSH ToolsService registers ego_loopback_browser in Native and PTC registries with host independent and zero approvals', {
  skip: !manifestPath && 'Set DSH_TEST_SDK_MANIFEST to run against the real DSH runtime',
}, async () => {
  const { load, hook } = createDshLoader();
  const { Context } = await load('@deepseek-ai/cordis');
  const { ToolsService, projectToolSchema } = await load('@deepseek-ai/dsh-tools');
  const { ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline');
  const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-native');
  const { PtcToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-ptc');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const plugin = await import('../dsh/plugin.mjs');

  const world = new Context();
  const cleanups = [];
  const gates = [];

  try {
    // Provide minimal services required by ToolsService and dsh/plugin.mjs
    world.provide('systemPrompt', { tools() { return () => {}; } });
    world.provide('agents', { list() { return []; } });
    const toolsHost = world.plugin(ToolsService);
    const skillHost = world.plugin(SkillRegistry);
    await toolsHost;
    await skillHost;
    cleanups.push(() => skillHost.dispose(), () => toolsHost.dispose());
    world.on('tools/pre-execute', async (_exec, next) => {
      const gate = await next();
      gates.push(gate);
      return gate;
    });

    const nativeRoot = new NativeToolRegistry();
    const removeNative = world.tools.setRoot(nativeRoot);
    cleanups.push(removeNative);

    const pluginFork = world.plugin(plugin);
    await pluginFork;

    const nativeTool = world.tools.get('ego_loopback_browser');
    assert.ok(nativeTool, 'Expected ego_loopback_browser in NativeToolRegistry');
    assert.equal(nativeTool.host, 'independent');

    const projected = projectToolSchema(nativeTool, false);
    assert.equal(projected.name, 'ego_loopback_browser');
    assert.equal(Object.hasOwn(projected, 'host'), false);

    // Execute health directly through real DSH ToolsService pipeline
    const batch = await world.tools.execute({
      calls: [{
        type: 'tool_call',
        id: 'call_health_1',
        name: 'ego_loopback_browser',
        arguments: JSON.stringify({ action: 'health' }),
      }],
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(batch.results.length, 1);
    const healthRes = batch.results[0].result;
    assert.equal(healthRes.isError, false, `health failed: ${JSON.stringify(healthRes)}`);
    const healthPayload = JSON.parse(healthRes.content.find(b => b.type === 'text').text);
    assert.equal(healthPayload.pluginVersion, pkg.version);
    assert.equal(healthPayload.transport, 'authenticated-loopback-http');
    assert.equal(healthPayload.bootstrap, 'official-cli-on-host');
    assert.equal(healthPayload.arbitraryHostCode, false);
    assert.deepEqual(gates, [{ kind: 'allow' }]);

    // Switch root to PtcToolRegistry and verify PTC projection includes all 16 actions & structured params
    removeNative();
    const mockRuntime = {
      language: 'typescript',
      programFormat: 'module',
      retainsState: false,
      sandboxMode: 'workspace-write',
      async run() { throw new Error('not invoked in projection test'); },
      async release() {},
    };
    const ptcRoot = new PtcToolRegistry(world, { name: 'run_code', runtime: mockRuntime });
    const removePtc = world.tools.setRoot(ptcRoot);
    cleanups.push(removePtc);

    assert.deepEqual(world.tools.getAll().map(t => t.name), ['run_code']);
    assert.equal(world.tools.get('ego_loopback_browser'), undefined);
    const bindings = ptcRoot.bindings();
    assert.ok(bindings.some(b => b.name === 'ego_loopback_browser' && b.host === 'independent'));

    const fakeAgent = { id: 'ptc-test-agent', session: { id: 'session-test' } };
    const step = ToolStep.capture(world.tools, fakeAgent);
    const sdkText = ptcRoot.renderSdk(step);
    assert.match(sdkText, /ego_loopback_browser:/);
    for (const token of [
      '"health"', '"hover"', '"mouse_click"', '"mouse_move"', '"mouse_drag"',
      '"mouse_wheel"', '"press"', '"type_text"', '"screenshot"',
      '"list_images"', '"save_image"',
      'toX?:', 'deltaY?:', 'position?:', 'force?:', 'fullPage?:', 'key?:',
      'format?:', 'quality?:', 'limit?:', 'filename?:',
    ]) {
      assert.ok(sdkText.includes(token), `Expected PTC SDK declaration to include ${token}`);
    }

    // Unload plugin cleanly
    await pluginFork.dispose();
    assert.equal(ptcRoot.bindings().some(b => b.name === 'ego_loopback_browser'), false);
  } finally {
    for (const fn of cleanups.reverse()) {
      await fn?.();
    }
    hook.deregister();
  }
});

const TEST_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Better Ego Browser Interactive Fixture</title>
<style>
  html, body { margin: 0; padding: 0; font-family: sans-serif; height: 2600px; }
  #board { position: fixed; left: 40px; top: 40px; width: 400px; height: 200px; border: 1px solid #222; background: #f4f7fb; z-index: 2; }
  #hud { position: fixed; left: 40px; top: 255px; width: 400px; background: #fff; }
  #panel { margin-left: 470px; padding-top: 20px; width: 420px; }
  #overlay-wrap { position: relative; width: 160px; height: 44px; margin: 12px 0; }
  #under-btn { width: 160px; height: 44px; }
  #blocker { position: absolute; inset: 0; background: rgba(255, 0, 0, 0.25); z-index: 5; }
  #scroll-box { width: 260px; height: 110px; overflow-y: auto; border: 1px solid #444; margin: 12px 0; }
  #scroll-inner { height: 700px; padding: 8px; }
  #bottom-marker { position: absolute; top: 2450px; left: 40px; }
</style>
</head>
<body>
  <canvas id="board" width="400" height="200"></canvas>
  <div id="hud">
    <p>Canvas: <span id="canvas-log">idle</span></p>
    <p>Hover: <span id="hover-log">idle</span></p>
    <p>OverlayBtn: <span id="btn-log">idle</span></p>
    <p>BoxScroll: <span id="box-scroll">0</span></p>
    <p>Key: <span id="key-log">idle</span></p>
    <p>Input: <span id="input-log"></span></p>
  </div>
  <div id="panel">
    <button id="hover-btn" type="button">Hover Me</button>
    <div id="overlay-wrap">
      <button id="under-btn" type="button">Covered Action</button>
      <div id="blocker">Blocking Overlay</div>
    </div>
    <div id="scroll-box">
      <div id="scroll-inner">Scrollable inner container</div>
    </div>
    <input id="text-input" type="text" placeholder="Type here" />
  </div>
  <div id="bottom-marker">BOTTOM_OF_FULL_PAGE</div>
<script>
  const canvas = document.getElementById('board');
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 400, 200);
  grad.addColorStop(0, '#2a5298');
  grad.addColorStop(0.5, '#f7971e');
  grad.addColorStop(1, '#1e3c72');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 400, 200);
  for (let i = 0; i < 60; i++) {
    ctx.fillStyle = 'hsl(' + ((i * 29) % 360) + ', 75%, 52%)';
    ctx.fillRect((i * 37) % 360, (i * 23) % 160, 32, 32);
  }
  const canvasLog = document.getElementById('canvas-log');
  const events = [];
  let dragStart = null;
  let movedWhileDown = 0;

  function rel(e) {
    const r = canvas.getBoundingClientRect();
    return [Math.round(e.clientX - r.left), Math.round(e.clientY - r.top)];
  }
  canvas.addEventListener('mousedown', e => {
    dragStart = rel(e);
    movedWhileDown = 0;
  });
  canvas.addEventListener('mousemove', e => {
    const [x, y] = rel(e);
    if (dragStart) movedWhileDown++;
    else if (events[events.length - 1] !== 'move:' + x + ',' + y) {
      // record explicit mouse_move without spamming
      canvas.dataset.lastMove = x + ',' + y;
    }
  });
  canvas.addEventListener('mouseup', e => {
    if (!dragStart) return;
    const end = rel(e);
    if (movedWhileDown > 0 && (end[0] !== dragStart[0] || end[1] !== dragStart[1])) {
      events.push('drag:' + dragStart[0] + ',' + dragStart[1] + '->' + end[0] + ',' + end[1]);
      canvasLog.textContent = events.join(' | ');
    }
    dragStart = null;
  });
  canvas.addEventListener('click', e => {
    const [x, y] = rel(e);
    events.push('click:' + x + ',' + y);
    canvasLog.textContent = events.join(' | ');
  });

  document.getElementById('hover-btn').addEventListener('mouseenter', () => {
    document.getElementById('hover-log').textContent = 'hovered';
  });
  document.getElementById('overlay-wrap').addEventListener('click', () => {
    document.getElementById('btn-log').textContent = 'forced-clicked';
  });
  const box = document.getElementById('scroll-box');
  box.addEventListener('scroll', () => {
    document.getElementById('box-scroll').textContent = String(Math.round(box.scrollTop));
  });
  const input = document.getElementById('text-input');
  input.addEventListener('input', () => {
    document.getElementById('input-log').textContent = input.value;
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' || e.key === 'ArrowDown') {
      document.getElementById('key-log').textContent = e.key;
    }
  });
</script>
</body>
</html>`;

test('DSH live ego lite E2E cycle exercises Canvas, drag, scroll, overlay force, hover, keyboard, and fullPage with zero approvals', {
  skip: (!manifestPath || process.env.EGO_LIVE_E2E !== '1')
    && 'Set DSH_TEST_SDK_MANIFEST and EGO_LIVE_E2E=1 to run live ego lite E2E',
}, async () => {
  const { load, hook } = createDshLoader();
  const { Context } = await load('@deepseek-ai/cordis');
  const { ToolsService } = await load('@deepseek-ai/dsh-tools');
  const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-native');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const { LocalAttachmentStore } = await load('@deepseek-ai/dsh-attachment-local');
  const plugin = await import('../dsh/plugin.mjs');

  const tmpAttachHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-dsh-attach-'));
  // Local test fixture server on 127.0.0.1
  const fixtureServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TEST_PAGE_HTML);
  });
  await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;

  const world = new Context();
  let createdSpaceId;
  const screenshotPaths = [];
  const gates = [];
  const fakeVisionAgent = {
    id: 'e2e-vision-agent',
    options: { provider: 'e2e-provider', model: 'e2e-vision-model' },
    session: { id: 'e2e-session', requestHeader() { return undefined; } },
  };

  const invokeRaw = async (id, args) => {
    const batch = await world.tools.execute({
      calls: [{ type: 'tool_call', id, name: 'ego_loopback_browser', arguments: JSON.stringify(args) }],
      agent: fakeVisionAgent,
      signal: AbortSignal.timeout(45000),
    });
    return batch.results[0].result;
  };

  const invoke = async (id, args) => {
    const res = await invokeRaw(id, args);
    assert.equal(res.isError, false, `Action ${args.action} failed: ${JSON.stringify(res.content)}`);
    const textBlock = res.content.find(b => b.type === 'text');
    return { result: res, data: JSON.parse(textBlock.text) };
  };

  world.provide('systemPrompt', { tools() { return () => {}; } });
  world.provide('agents', { list() { return []; } });
  world.provide('llm', { async resolveModelInfo() { return { inputModalities: ['text', 'image'] }; } });
  const attachHost = world.plugin(LocalAttachmentStore, { dshHome: tmpAttachHome });
  const toolsHost = world.plugin(ToolsService);
  const skillHost = world.plugin(SkillRegistry);
  await attachHost;
  await toolsHost;
  await skillHost;
  world.on('tools/pre-execute', async (_exec, next) => {
    const gate = await next();
    gates.push(gate);
    return gate;
  });
  const removeRoot = world.tools.setRoot(new NativeToolRegistry());
  const pluginFork = world.plugin(plugin);
  await pluginFork;

  try {
    const health = await invoke('e2e_health', { action: 'health' });
    assert.equal(health.data.pluginVersion, pkg.version);
    assert.equal(health.data.arbitraryHostCode, false);

    const spaces = await invoke('e2e_spaces', { action: 'spaces' });
    assert.equal(spaces.data.source, 'official-space-summary');
    assert.ok(Array.isArray(spaces.data.spaces));

    const created = await invoke('e2e_create', { action: 'create', name: `dsh-canvas-e2e-${Date.now()}` });
    assert.ok(Number.isSafeInteger(created.data.spaceId));
    createdSpaceId = created.data.spaceId;

    // 1. Navigate & verify viewport + scroll metrics
    const nav = await invoke('e2e_nav', { action: 'navigate', spaceId: createdSpaceId, url: fixtureUrl });
    assert.match(nav.data.title, /Interactive Fixture/);
    assert.ok(nav.data.viewport?.width > 0 && nav.data.viewport?.height > 0, 'Expected CSS-pixel viewport metrics');
    assert.equal(nav.data.scroll?.y, 0);
    assert.ok(nav.data.scroll?.pageHeight >= 2000, 'Expected tall pageHeight in scroll metrics');

    // 2. Default screenshot returns exact 1:1 CSS-pixel JPEG ingested cleanly into DSH ctx.attachments
    const shotJpeg = await invoke('e2e_shot_jpeg', { action: 'screenshot', spaceId: createdSpaceId });
    assert.ok(typeof shotJpeg.data.path === 'string' && shotJpeg.data.path.endsWith('.jpg') && fs.existsSync(shotJpeg.data.path));
    screenshotPaths.push(shotJpeg.data.path);
    assert.equal(shotJpeg.data.format, 'jpeg');
    assert.equal(shotJpeg.data.mimeType, 'image/jpeg');
    assert.equal(shotJpeg.data.width, shotJpeg.data.viewport.width, 'JPEG width must match CSS viewport width 1:1');
    assert.equal(shotJpeg.data.height, shotJpeg.data.viewport.height, 'JPEG height must match CSS viewport height 1:1');
    const jpegBytes = fs.readFileSync(shotJpeg.data.path);
    assert.deepEqual([...jpegBytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'Expected JPEG magic bytes');
    const jpegAttachBlock = shotJpeg.result.content.find(b => b?.type === 'image' && b.attachment);
    assert.ok(jpegAttachBlock, `Expected DSH ctx.attachments image block for JPEG: ${JSON.stringify(shotJpeg.result.content)}`);
    assert.equal(jpegAttachBlock.attachment.mediaType, 'image/jpeg');
    assert.equal(jpegAttachBlock.attachment.width, shotJpeg.data.viewport.width);
    assert.equal(jpegAttachBlock.attachment.height, shotJpeg.data.viewport.height);

    // 2b. Explicit format: 'png' returns valid lossless PNG with identical CSS-pixel dimensions & larger size than JPEG
    const shotPng = await invoke('e2e_shot_png', { action: 'screenshot', spaceId: createdSpaceId, format: 'png' });
    assert.ok(typeof shotPng.data.path === 'string' && shotPng.data.path.endsWith('.png') && fs.existsSync(shotPng.data.path));
    screenshotPaths.push(shotPng.data.path);
    assert.equal(shotPng.data.format, 'png');
    assert.equal(shotPng.data.mimeType, 'image/png');
    assert.equal(shotPng.data.width, shotPng.data.viewport.width, 'PNG width must match CSS viewport width 1:1');
    assert.equal(shotPng.data.height, shotPng.data.viewport.height, 'PNG height must match CSS viewport height 1:1');
    const pngBytes = fs.readFileSync(shotPng.data.path);
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'Expected PNG magic bytes');
    const pngAttachBlock = shotPng.result.content.find(b => b?.type === 'image' && b.attachment);
    assert.ok(pngAttachBlock, `Expected DSH ctx.attachments image block for PNG: ${JSON.stringify(shotPng.result.content)}`);
    assert.equal(pngAttachBlock.attachment.mediaType, 'image/png');
    assert.equal(pngAttachBlock.attachment.width, shotPng.data.viewport.width);
    assert.equal(pngAttachBlock.attachment.height, shotPng.data.viewport.height);
    assert.ok(jpegBytes.length < pngBytes.length, `Expected JPEG (${jpegBytes.length}B) < PNG (${pngBytes.length}B)`);
    console.log('E2E_SCREENSHOT_BENCHMARK=' + JSON.stringify({
      viewport: shotJpeg.data.viewport,
      jpeg: { width: shotJpeg.data.width, height: shotJpeg.data.height, bytes: jpegBytes.length, attachMediaType: jpegAttachBlock.attachment.mediaType },
      png: { width: shotPng.data.width, height: shotPng.data.height, bytes: pngBytes.length, attachMediaType: pngAttachBlock.attachment.mediaType },
      reductionPct: Number(((1 - jpegBytes.length / pngBytes.length) * 100).toFixed(1)),
    }));

    // 3. Full-page snapshot reaches below-the-fold marker
    const fullSnap = await invoke('e2e_fullsnap', { action: 'snapshot', spaceId: createdSpaceId, fullPage: true });
    assert.match(fullSnap.data.snapshot, /BOTTOM_OF_FULL_PAGE/);

    // 4. Canvas interactions: mouse_click, click with position, mouse_drag, mouse_move
    const mc = await invoke('e2e_mclick', { action: 'mouse_click', spaceId: createdSpaceId, x: 120, y: 110 });
    assert.match(mc.data.snapshot, /click:80,70/);

    const posClick = await invoke('e2e_posclick', {
      action: 'click',
      spaceId: createdSpaceId,
      selector: 'css:#board',
      position: { x: 150, y: 90 },
    });
    assert.match(posClick.data.snapshot, /click:150,90/);

    const drag = await invoke('e2e_drag', {
      action: 'mouse_drag',
      spaceId: createdSpaceId,
      x: 100,
      y: 100,
      toX: 260,
      toY: 160,
      steps: 8,
    });
    assert.match(drag.data.snapshot, /drag:60,60->220,120/);

    await invoke('e2e_mmove', { action: 'mouse_move', spaceId: createdSpaceId, x: 200, y: 120, steps: 4 });

    // 5. Hover on DOM element
    const hov = await invoke('e2e_hover', { action: 'hover', spaceId: createdSpaceId, selector: 'css:#hover-btn' });
    assert.match(hov.data.snapshot, /hovered/);

    // 6. Overlay pointer-interception check: normal click fails, force: true succeeds
    const blockedRes = await invokeRaw('e2e_blocked_click', {
      action: 'click',
      spaceId: createdSpaceId,
      selector: 'css:#under-btn',
      timeout: 1500,
    });
    assert.equal(blockedRes.isError, true, 'Expected covered button click without force to fail');
    const blockedText = blockedRes.content.map(b => b.text || '').join('\n');
    assert.match(blockedText, /intercepts pointer events/i);

    const forced = await invoke('e2e_forced_click', {
      action: 'click',
      spaceId: createdSpaceId,
      selector: 'css:#under-btn',
      force: true,
    });
    assert.match(forced.data.snapshot, /forced-clicked/);

    // 7. Wheel scrolling: inner scroll container via selector, then main page via viewport center
    const boxWheel = await invoke('e2e_box_wheel', {
      action: 'mouse_wheel',
      spaceId: createdSpaceId,
      selector: 'css:#scroll-box',
      deltaY: 300,
    });
    assert.match(boxWheel.data.snapshot, /BoxScroll:"\s+"[1-9]\d*/);
    assert.equal(boxWheel.data.scroll?.y, 0, 'Inner container scroll should not scroll outer window');

    const pageWheel = await invoke('e2e_page_wheel', {
      action: 'mouse_wheel',
      spaceId: createdSpaceId,
      deltaY: 600,
    });
    assert.ok(pageWheel.data.scroll?.y > 0, `Expected page scroll.y > 0, got ${JSON.stringify(pageWheel.data.scroll)}`);

    const shotScrolled = await invoke('e2e_shot_scrolled', { action: 'screenshot', spaceId: createdSpaceId });
    assert.ok(typeof shotScrolled.data.path === 'string' && shotScrolled.data.path.endsWith('.jpg') && fs.existsSync(shotScrolled.data.path));
    screenshotPaths.push(shotScrolled.data.path);
    assert.equal(shotScrolled.data.format, 'jpeg');
    assert.equal(shotScrolled.data.width, shotScrolled.data.viewport.width);
    assert.equal(shotScrolled.data.height, shotScrolled.data.viewport.height);

    // 8. Keyboard: press('Escape') on page, then focus input, type_text (insertText + delay>0), and press('ArrowDown')
    const esc = await invoke('e2e_press_esc', { action: 'press', spaceId: createdSpaceId, key: 'Escape' });
    assert.match(esc.data.snapshot, /Key:"\s+"Escape"/);

    await invoke('e2e_focus_input', { action: 'click', spaceId: createdSpaceId, selector: 'css:#text-input' });
    const typed1 = await invoke('e2e_type1', { action: 'type_text', spaceId: createdSpaceId, text: 'Hello Canvas' });
    assert.match(typed1.data.snapshot, /Hello Canvas/);

    const typed2 = await invoke('e2e_type2', { action: 'type_text', spaceId: createdSpaceId, text: '!', delay: 10 });
    assert.match(typed2.data.snapshot, /Hello Canvas!/);

    const arrow = await invoke('e2e_press_down', { action: 'press', spaceId: createdSpaceId, key: 'ArrowDown' });
    assert.match(arrow.data.snapshot, /Key:"\s+"ArrowDown"/);

    // 9. Finish cleanly & assert zero approval prompts across the entire run
    const finished = await invoke('e2e_finish', { action: 'finish', spaceId: createdSpaceId });
    assert.equal(finished.data.finished, true);
    createdSpaceId = undefined;

    assert.ok(gates.length >= 15 && gates.every(g => g.kind === 'allow'), 'Every action must execute with zero approvals');
  } finally {
    if (createdSpaceId !== undefined) {
      try { await invokeRaw('e2e_cleanup', { action: 'finish', spaceId: createdSpaceId }); } catch {}
    }
    for (const p of screenshotPaths) {
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
    await new Promise(resolve => {
      fixtureServer.close(resolve);
      fixtureServer.closeAllConnections?.();
    });
    await pluginFork.dispose();
    removeRoot();
    await skillHost.dispose();
    await toolsHost.dispose();
    await attachHost.dispose();
    hook.deregister();
    try {
      fs.rmSync(tmpAttachHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

test('DSH live ego lite two-origin E2E verifies list_images and security-hardened save_image across CDN, same-origin, data:, canvas, and rejects HTML', {
  skip: (!manifestPath || process.env.EGO_LIVE_E2E !== '1')
    && 'Set DSH_TEST_SDK_MANIFEST and EGO_LIVE_E2E=1 to run live ego lite E2E',
}, async () => {
  const { load, hook } = createDshLoader();
  const { Context } = await load('@deepseek-ai/cordis');
  const { ToolsService } = await load('@deepseek-ai/dsh-tools');
  const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-native');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const plugin = await import('../dsh/plugin.mjs');

  const pngCross = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64'
  );
  const pngSame = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==',
    'base64'
  );
  const pngInline = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

  // Port B: cross-origin CDN with NO Access-Control-Allow-Origin header
  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/cdn-photo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' });
      res.end(pngCross);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnPort = cdnServer.address().port;
  const cdnImageUrl = `http://127.0.0.1:${cdnPort}/cdn-photo.png`;

  // Port A: main page + same-origin image + HTML page
  const mainServer = http.createServer((req, res) => {
    if (req.url === '/same-origin.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' });
      res.end(pngSame);
      return;
    }
    if (req.url === '/not-an-image') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>HTML Not Image</h1></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <img id="cdn-img" src="${cdnImageUrl}" alt="Cross-origin CDN image" />
        <img id="inline-img" src="data:image/png;base64,${pngInline.toString('base64')}" alt="Inline PNG" />
        <canvas id="art-canvas" width="120" height="80"></canvas>
        <button id="plain-btn" type="button">Not an image</button>
        <script>
          const ctx = document.getElementById('art-canvas').getContext('2d');
          ctx.fillStyle = '#3366ff';
          ctx.fillRect(0, 0, 120, 80);
        </script>
      </body></html>`);
  });
  await new Promise(resolve => mainServer.listen(0, '127.0.0.1', resolve));
  const mainPort = mainServer.address().port;
  const mainUrl = `http://127.0.0.1:${mainPort}/`;
  const sameOriginUrl = `http://127.0.0.1:${mainPort}/same-origin.png`;
  const htmlNotImageUrl = `http://127.0.0.1:${mainPort}/not-an-image`;

  const tmpArtifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-saveimg-e2e-'));
  const prevArtifactEnv = process.env.EGO_LOOPBACK_ARTIFACT_DIR;
  process.env.EGO_LOOPBACK_ARTIFACT_DIR = tmpArtifactDir;

  const world = new Context();
  let createdSpaceId;
  const invokeRaw = async (id, args) => {
    const batch = await world.tools.execute({
      calls: [{ type: 'tool_call', id, name: 'ego_loopback_browser', arguments: JSON.stringify(args) }],
      signal: AbortSignal.timeout(45000),
    });
    return batch.results[0].result;
  };
  const invoke = async (id, args) => {
    const res = await invokeRaw(id, args);
    assert.equal(res.isError, false, `Action ${args.action} failed: ${JSON.stringify(res.content)}`);
    const textBlock = res.content.find(b => b.type === 'text');
    return { result: res, data: JSON.parse(textBlock.text) };
  };

  world.provide('systemPrompt', { tools() { return () => {}; } });
  world.provide('agents', { list() { return []; } });
  const toolsHost = world.plugin(ToolsService);
  const skillHost = world.plugin(SkillRegistry);
  await toolsHost;
  await skillHost;
  const removeRoot = world.tools.setRoot(new NativeToolRegistry());
  const pluginFork = world.plugin(plugin);
  await pluginFork;

  try {
    const created = await invoke('img_create', { action: 'create', name: `dsh-img-e2e-${Date.now()}` });
    createdSpaceId = created.data.spaceId;
    await invoke('img_nav', { action: 'navigate', spaceId: createdSpaceId, url: mainUrl });

    // 1. list_images discovers cross-origin CDN img, inline data: img, and canvas
    const listed = await invoke('img_list', { action: 'list_images', spaceId: createdSpaceId });
    assert.ok(listed.data.images.some(i => i.type === 'img' && i.url === cdnImageUrl && i.width === 4 && i.height === 4));
    assert.ok(listed.data.images.some(i => i.type === 'img' && i.url.startsWith('data:image/png')));
    assert.ok(listed.data.images.some(i => i.type === 'canvas' && i.selector === 'css:#art-canvas' && i.width === 120));

    // 2. Cross-origin no-CORS CDN image via url -> cdp-resource, exact SHA256, NO image block attached
    const savedCross = await invoke('img_save_cross', { action: 'save_image', spaceId: createdSpaceId, url: cdnImageUrl });
    assert.equal(savedCross.data.method, 'cdp-resource');
    assert.equal(savedCross.data.mimeType, 'image/png');
    assert.equal(savedCross.data.sha256, sha256(pngCross));
    assert.equal(savedCross.data.filename, 'cdn-photo.png');
    assert.equal(savedCross.result.content.some(b => b.type === 'image'), false, 'save_image must NOT attach base64 image block');
    assert.equal(savedCross.result.value?.content?.some(b => b.type === 'image'), false);

    // 3. Cross-origin CDN image via selector -> cdp-resource, auto-suffixed duplicate
    const savedCrossSel = await invoke('img_save_cross_sel', { action: 'save_image', spaceId: createdSpaceId, selector: 'css:#cdn-img' });
    assert.equal(savedCrossSel.data.method, 'cdp-resource');
    assert.equal(savedCrossSel.data.sha256, sha256(pngCross));
    assert.equal(savedCrossSel.data.filename, 'cdn-photo-1.png');

    // 4. Same-origin unrendered image via url -> page-fetch, exact SHA256
    const savedSame = await invoke('img_save_same', { action: 'save_image', spaceId: createdSpaceId, url: sameOriginUrl });
    assert.equal(savedSame.data.method, 'page-fetch');
    assert.equal(savedSame.data.mimeType, 'image/png');
    assert.equal(savedSame.data.sha256, sha256(pngSame));
    assert.equal(savedSame.data.filename, 'same-origin.png');

    // 5. data:image/png URL with .exe extension attempt -> canonical .png derived from magic bytes
    const savedData = await invoke('img_save_data', {
      action: 'save_image',
      spaceId: createdSpaceId,
      url: `data:image/png;base64,${pngInline.toString('base64')}`,
      filename: 'inline-dot.exe',
    });
    assert.equal(savedData.data.method, 'data-url');
    assert.equal(savedData.data.filename, 'inline-dot_exe.png');
    assert.equal(savedData.data.sha256, sha256(pngInline));

    // 6. <canvas> export via selector -> valid PNG
    const savedCanvas = await invoke('img_save_canvas', {
      action: 'save_image',
      spaceId: createdSpaceId,
      selector: 'css:#art-canvas',
      filename: 'my-canvas',
    });
    assert.equal(savedCanvas.data.method, 'canvas-export');
    assert.equal(savedCanvas.data.mimeType, 'image/png');
    assert.equal(savedCanvas.data.filename, 'my-canvas.png');
    const canvasBytes = fs.readFileSync(savedCanvas.data.path);
    assert.deepEqual([...canvasBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 7. Non-image HTML URL is rejected cleanly and writes zero non-image files
    const filesBeforeHtml = fs.readdirSync(tmpArtifactDir).sort();
    const htmlReject = await invokeRaw('img_reject_html', { action: 'save_image', spaceId: createdSpaceId, url: htmlNotImageUrl });
    assert.equal(htmlReject.isError, true, 'Expected HTML URL to be rejected by save_image');
    assert.match(htmlReject.content.map(b => b.text || '').join('\n'), /not a supported raster image/i);
    assert.deepEqual(fs.readdirSync(tmpArtifactDir).sort(), filesBeforeHtml);

    await invoke('img_finish', { action: 'finish', spaceId: createdSpaceId });
    createdSpaceId = undefined;
  } finally {
    if (createdSpaceId !== undefined) {
      try { await invokeRaw('img_cleanup', { action: 'finish', spaceId: createdSpaceId }); } catch {}
    }
    if (prevArtifactEnv === undefined) delete process.env.EGO_LOOPBACK_ARTIFACT_DIR;
    else process.env.EGO_LOOPBACK_ARTIFACT_DIR = prevArtifactEnv;
    await new Promise(resolve => {
      mainServer.close(resolve);
      mainServer.closeAllConnections?.();
    });
    await new Promise(resolve => {
      cdnServer.close(resolve);
      cdnServer.closeAllConnections?.();
    });
    await pluginFork.dispose();
    removeRoot();
    await skillHost.dispose();
    await toolsHost.dispose();
    hook.deregister();
    try {
      fs.rmSync(tmpArtifactDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});
