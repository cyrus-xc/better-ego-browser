import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  scanZstdFrames,
  parseSessionRows,
  verifySessionRows,
} = require('../scripts/verify-dsh-session.cjs');

const version = require('../package.json').version;

function baseRows(preset = 'standard') {
  return [
    { type: 'session', version: 4, id: 'session-00000000-0000-0000-0000-000000000001', agentPreset: preset },
    { type: 'agent-preset/selected', data: { agentPreset: preset } },
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'skill-invocation', name: 'ego-browser' },
        content: [{ type: 'text', text: 'ROUTE: EGO_LOOPBACK_ONLY Use ego_loopback_browser' }],
      },
    },
  ];
}

function encodeFrames(groups, withChecksum = true) {
  const opts = withChecksum ? { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } } : {};
  return Buffer.concat(
    groups.map(rows => zlib.zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8'), opts))
  );
}

test('single-frame Zstd Native (standard) session pairs tool/call and tool/result cleanly', () => {
  const rows = [
    ...baseRows('standard'),
    {
      type: 'tool/call',
      data: { callId: 'call_1', name: 'ego_loopback_browser', arguments: JSON.stringify({ action: 'health' }) },
    },
    {
      type: 'tool/result',
      data: {
        message: {
          toolCallId: 'call_1',
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ pluginVersion: version, transport: 'authenticated-loopback-http' }) }],
        },
      },
    },
    {
      type: 'tool/call',
      data: { callId: 'call_2', name: 'ego_loopback_browser', arguments: JSON.stringify({ action: 'spaces' }) },
    },
    {
      type: 'tool/result',
      data: {
        message: {
          toolCallId: 'call_2',
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ spaces: [] }) }],
        },
      },
    },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];

  const encoded = encodeFrames([rows], false);
  assert.equal(scanZstdFrames(encoded).frames.length, 1);
  const parsed = parseSessionRows(encoded);
  const result = verifySessionRows(parsed, {
    sessionId: 'session-00000000-0000-0000-0000-000000000001',
    minimumTurns: 1,
    requiredActions: ['health', 'spaces'],
    expectedVersion: version,
  });

  assert.equal(result.verdict, 'PASS');
  assert.equal(result.agentPreset, 'standard');
  assert.deepEqual(result.callModes, ['native']);
  assert.deepEqual(result.actions, ['health', 'spaces']);
});

test('multi-frame checksummed Zstd PTC session decodes and verifies cleanly', () => {
  const frameGroups = [
    baseRows('ptc'),
    [
      {
        type: 'tool/call',
        data: { callId: 'call_ptc_1', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.ego_loopback_browser({action:"health"})' }) },
      },
      {
        type: 'tool/ptc-dispatch',
        data: {
          name: 'ego_loopback_browser',
          arguments: { action: 'health' },
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ pluginVersion: version, transport: 'authenticated-loopback-http' }) }],
        },
      },
    ],
    [
      {
        type: 'tool/ptc-dispatch',
        data: {
          name: 'ego_loopback_browser',
          arguments: { action: 'create', name: 'test-goal' },
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ spaceId: 5, page: 'p1' }) }],
        },
      },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ],
  ];

  const encoded = encodeFrames(frameGroups, true);
  assert.equal(scanZstdFrames(encoded).frames.length, 3);
  const parsed = parseSessionRows(encoded);
  const result = verifySessionRows(parsed, {
    sessionId: 'session-00000000-0000-0000-0000-000000000002',
    minimumTurns: 1,
    requiredActions: ['health', 'create'],
    expectedVersion: version,
  });

  assert.equal(result.verdict, 'PASS');
  assert.equal(result.agentPreset, 'ptc');
  assert.deepEqual(result.callModes, ['ptc']);
  assert.deepEqual(result.actions, ['health', 'create']);
});

test('verifier catches run_code sandbox_permissions escalation in JSON-string arguments', () => {
  const rows = [
    ...baseRows('ptc'),
    {
      type: 'tool/call',
      data: {
        callId: 'call_esc',
        name: 'run_code',
        arguments: JSON.stringify({
          code: 'await tools.ego_loopback_browser({ action: "health" })',
          sandbox_permissions: 'danger-full-access',
        }),
      },
    },
    {
      type: 'tool/ptc-dispatch',
      data: {
        name: 'ego_loopback_browser',
        arguments: { action: 'health' },
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ pluginVersion: version }) }],
      },
    },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];

  assert.throws(
    () => verifySessionRows(rows, { expectedVersion: version }),
    /Browser task requested sandbox escalation \(1: run_code\)/
  );
});

test('verifier fails when a native tool/result reports an error', () => {
  const rows = [
    ...baseRows('standard'),
    {
      type: 'tool/call',
      data: { callId: 'call_err', name: 'ego_loopback_browser', arguments: JSON.stringify({ action: 'health' }) },
    },
    {
      type: 'tool/result',
      data: {
        message: {
          toolCallId: 'call_err',
          isError: true,
          content: [{ type: 'text', text: 'Bridge failed' }],
        },
      },
    },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];

  assert.throws(
    () => verifySessionRows(rows, { expectedVersion: version }),
    /A loopback operation failed/
  );
});

test('multi-frame decoder recovers cleanly when a trailing Zstd frame is truncated', () => {
  const complete = encodeFrames([
    [{ type: 'session', version: 4, id: 'session-1' }],
    [{ type: 'sandbox/mode', data: { mode: 'workspace-write' } }],
  ], true);
  const third = zlib.zstdCompressSync(Buffer.from('{"type":"turn/end","data":{"reason":{"kind":"completed"}}}\n'));
  const truncated = Buffer.concat([complete, third.subarray(0, 6)]);

  const scan = scanZstdFrames(truncated);
  assert.equal(scan.frames.length, 2);
  assert.equal(scan.tornStart, complete.length);

  const parsed = parseSessionRows(truncated);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].type, 'session');
  assert.equal(parsed[1].type, 'sandbox/mode');
});
