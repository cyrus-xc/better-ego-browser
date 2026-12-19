const test = require('node:test');
const assert = require('node:assert/strict');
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

test('DSH compatibility check accepts 0.2.x and 0.3.x versions and peerDependencies match prereleases', {
  skip: !manifestPath && 'Set DSH_TEST_SDK_MANIFEST to run against the real DSH runtime',
}, async () => {
  const { req, load, hook } = createDshLoader();
  try {
    const { evaluatePluginCompatibility, getDshRuntimeVersion } = await load('@deepseek-ai/dsh-app-boot');
    const semver = req('semver');
    const runtimeVersion = getDshRuntimeVersion();

    for (const version of ['0.2.0-rc.1', '0.2.2-rc.5', '0.3.0-alpha.1', '0.3.0-rc.4', '0.3.0', runtimeVersion]) {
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
    assert.deepEqual(gates, [{ kind: 'allow' }]);

    // Switch root to PtcToolRegistry and verify PTC projection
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
    assert.match(sdkText, /"health"/);
    assert.match(sdkText, /"screenshot"/);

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

test('DSH live ego lite E2E cycle through real ToolsService completes with zero approvals', {
  skip: (!manifestPath || process.env.EGO_LIVE_E2E !== '1')
    && 'Set DSH_TEST_SDK_MANIFEST and EGO_LIVE_E2E=1 to run live ego lite E2E',
}, async () => {
  const { load, hook } = createDshLoader();
  const { Context } = await load('@deepseek-ai/cordis');
  const { ToolsService } = await load('@deepseek-ai/dsh-tools');
  const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-native');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const plugin = await import('../dsh/plugin.mjs');

  const world = new Context();
  let createdSpaceId;
  let screenshotPath;

  const invoke = async (id, args) => {
    const batch = await world.tools.execute({
      calls: [{ type: 'tool_call', id, name: 'ego_loopback_browser', arguments: JSON.stringify(args) }],
      signal: AbortSignal.timeout(45000),
    });
    const res = batch.results[0].result;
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
    const health = await invoke('e2e_health', { action: 'health' });
    assert.equal(health.data.pluginVersion, pkg.version);

    const spaces = await invoke('e2e_spaces', { action: 'spaces' });
    assert.equal(spaces.data.source, 'official-space-summary');
    assert.ok(Array.isArray(spaces.data.spaces));

    const created = await invoke('e2e_create', { action: 'create', name: `dsh-compat-e2e-${Date.now()}` });
    assert.ok(Number.isSafeInteger(created.data.spaceId));
    createdSpaceId = created.data.spaceId;

    const nav = await invoke('e2e_nav', { action: 'navigate', spaceId: createdSpaceId, url: 'https://example.com' });
    assert.match(nav.data.url, /example\.com/i);
    assert.match(nav.data.title, /Example Domain/i);

    const snap = await invoke('e2e_snap', { action: 'snapshot', spaceId: createdSpaceId });
    assert.ok(typeof snap.data.snapshot === 'string' && snap.data.snapshot.length > 0);

    const shot = await invoke('e2e_shot', { action: 'screenshot', spaceId: createdSpaceId });
    assert.ok(typeof shot.data.path === 'string' && fs.existsSync(shot.data.path));
    screenshotPath = shot.data.path;
    const pngBytes = fs.readFileSync(screenshotPath);
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mcpImage = shot.result.value?.content?.find(b => b?.type === 'image');
    assert.ok(mcpImage && mcpImage.mimeType === 'image/png' && typeof mcpImage.data === 'string' && mcpImage.data.length > 100,
      'Expected canonical PNG MCP image block in tool result value'
    );

    const finished = await invoke('e2e_finish', { action: 'finish', spaceId: createdSpaceId });
    assert.equal(finished.data.finished, true);
    createdSpaceId = undefined;
  } finally {
    if (createdSpaceId !== undefined) {
      try { await invoke('e2e_cleanup', { action: 'finish', spaceId: createdSpaceId }); } catch {}
    }
    if (screenshotPath && fs.existsSync(screenshotPath)) {
      try { fs.unlinkSync(screenshotPath); } catch {}
    }
    await pluginFork.dispose();
    removeRoot();
    await skillHost.dispose();
    await toolsHost.dispose();
    hook.deregister();
  }
});
