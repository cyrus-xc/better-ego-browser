// Run after a real DSH browser task:
// node scripts/verify-dsh-session.cjs session-<uuid> [minimum-completed-turns] [required-actions...]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_SKIPPABLE_MASK = 0xFFFFFFF0;
const ZSTD_SKIPPABLE_MAGIC = 0x184D2A50;

function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const payloadSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + payloadSize;
      if (end > buffer.length) return { frames, tornStart: start };
      offset = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`Corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`Corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }

  return { frames };
}

function decodeZstdSession(buffer) {
  const { frames, tornStart } = scanZstdFrames(buffer);
  const chunks = frames.map(({ start, end }) => zlib.zstdDecompressSync(buffer.subarray(start, end)));
  if (tornStart !== undefined) {
    try {
      const prefix = zlib.zstdDecompressSync(buffer.subarray(tornStart), {
        finishFlush: zlib.constants.ZSTD_e_flush,
      });
      if (prefix.length > 0) chunks.push(prefix);
    } catch {
      // Ignore unrecoverable trailing bytes from an interrupted write.
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), hasTornFrame: tornStart !== undefined };
}

function parseSessionRows(buffer) {
  const { text, hasTornFrame } = decodeZstdSession(buffer);
  const lines = text.split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (error) {
      if (hasTornFrame && i === lines.length - 1) break;
      throw error;
    }
  }
  return rows;
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : { _raw: raw };
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

function verifySessionRows(rows, {
  sessionId,
  minimumTurns = 1,
  requiredActions = [],
  expectedVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version,
} = {}) {
  const approvals = rows.filter(row => row.type === 'approval/asked');
  const resultsByCallId = new Map();
  for (const row of rows) {
    if (row.type !== 'tool/result') continue;
    const callId = row.data?.message?.toolCallId || row.data?.callId || row.data?.toolCallId;
    if (!callId) continue;
    resultsByCallId.set(callId, {
      content: row.data?.message?.content ?? row.data?.content ?? [],
      isError: Boolean(row.data?.message?.isError ?? row.data?.isError ?? row.data?.error),
    });
  }

  const allInvocations = rows
    .filter(row => row.type === 'tool/call' || row.type === 'tool/ptc-dispatch')
    .map(row => ({
      row,
      name: row.data?.name,
      arguments: parseArguments(row.data?.arguments),
    }));

  const escalations = allInvocations.filter(inv =>
    /danger-full-access|require_escalated/.test(String(inv.arguments?.sandbox_permissions || ''))
  );

  const dispatches = allInvocations.filter(inv =>
    inv.row.type === 'tool/ptc-dispatch' || inv.name !== 'run_code'
  );
  const shells = dispatches.filter(inv => /^(pwsh|bash|shell|exec_command|terminal.*)$/.test(inv.name || ''));
  const completed = rows.filter(row => row.type === 'turn/end' && row.data?.reason?.kind === 'completed');
  const skills = rows.filter(row => row.type === 'user/message' && row.data?.source?.kind === 'skill-invocation' && row.data.source.name === 'ego-browser');

  const browserCalls = dispatches
    .filter(inv => inv.name === 'ego_loopback_browser')
    .map(inv => {
      if (inv.row.type === 'tool/ptc-dispatch') {
        return {
          mode: 'ptc',
          arguments: inv.arguments,
          isError: Boolean(inv.row.data?.isError),
          content: Array.isArray(inv.row.data?.content) ? inv.row.data.content : [],
        };
      }
      const callId = inv.row.data?.callId || inv.row.data?.id;
      const paired = callId ? resultsByCallId.get(callId) : undefined;
      const content = paired?.content ?? (Array.isArray(inv.row.data?.content) ? inv.row.data.content : []);
      const isError = paired ? paired.isError : Boolean(inv.row.data?.isError);
      return {
        mode: 'native',
        arguments: inv.arguments,
        isError,
        hasResult: Boolean(paired || Array.isArray(inv.row.data?.content)),
        content,
      };
    });

  const actions = browserCalls.map(call => call.arguments.action);
  const sandboxModes = rows.filter(row => row.type === 'sandbox/mode').map(row => row.data?.mode);
  const approvalPolicies = rows.filter(row => row.type === 'approval/policy').map(row => row.data?.policy);
  const selectedPreset = rows.filter(row => row.type === 'agent-preset/selected').at(-1)?.data?.agentPreset
    || rows.find(row => row.type === 'session')?.agentPreset
    || 'unknown';

  assert.ok(sandboxModes.length > 0 && sandboxModes.every(mode => mode === 'workspace-write'), 'Verification must keep workspace-write throughout');
  assert.ok(approvalPolicies.length > 0 && approvalPolicies.every(policy => policy === 'ask'), 'Verification must keep approval prompts enabled');
  assert.equal(approvals.length, 0, `Browser task requested approval (${approvals.length})`);
  assert.equal(
    escalations.length,
    0,
    `Browser task requested sandbox escalation (${escalations.length}: ${[...new Set(escalations.map(e => e.name))].join(', ')})`
  );
  assert.equal(shells.length, 0, 'Browser task used a shell instead of loopback');
  assert.ok(completed.length >= minimumTurns, 'Required browser turns did not complete');
  assert.ok(skills.length > 0, 'No /ego-browser Skill invocation recorded');
  assert.ok(skills.every(row => row.data.content.some(block => block.text?.includes('ego_loopback_browser'))), 'An invocation loaded the old CLI Skill');
  assert.ok(browserCalls.length > 0, 'No real loopback calls recorded');
  assert.ok(browserCalls.every(call => call.hasResult !== false), 'A native loopback call had no matching tool/result');
  assert.ok(browserCalls.every(call => !call.isError), 'A loopback operation failed');

  const healthResults = browserCalls
    .filter(call => call.arguments.action === 'health')
    .map(call => {
      const textBlock = call.content.find(block => block.type === 'text' && typeof block.text === 'string');
      assert.ok(textBlock, 'Missing text payload in health result');
      return JSON.parse(textBlock.text);
    });
  assert.ok(healthResults.length > 0 && healthResults.every(result => result.pluginVersion === expectedVersion), 'DSH loaded a stale plugin version');
  for (const action of requiredActions) assert.ok(actions.includes(action), `Missing real browser action: ${action}`);

  return {
    verdict: 'PASS',
    sessionId,
    agentPreset: selectedPreset,
    callModes: [...new Set(browserCalls.map(call => call.mode))],
    pluginVersion: expectedVersion,
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
    completedTurns: completed.length,
    skillInvocations: skills.length,
    approvalRequests: approvals.length,
    escalations: escalations.length,
    shellCalls: shells.length,
    actions,
  };
}

function findSessionFile(id, dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  const sessionsRoot = path.join(dshHome, 'sessions');
  const matches = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(sessionsRoot, entry.name, id, 'session.v4.jsonl.zstd'))
    .filter(file => fs.existsSync(file));
  assert.equal(matches.length, 1, 'Expected one persisted session');
  return matches[0];
}

function verifySessionFile(filePath, options = {}) {
  const rows = parseSessionRows(fs.readFileSync(filePath));
  return verifySessionRows(rows, options);
}

if (require.main === module) {
  const [id, minimumTurns = '1', ...requiredActions] = process.argv.slice(2);
  assert.match(id || '', /^session-[a-f0-9-]+$/i, 'Provide an exact DSH session id');
  assert.ok(Number.isSafeInteger(Number(minimumTurns)) && Number(minimumTurns) > 0, 'Invalid turn count');
  const filePath = findSessionFile(id);
  const summary = verifySessionFile(filePath, {
    sessionId: id,
    minimumTurns: Number(minimumTurns),
    requiredActions,
  });
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = {
  scanZstdFrames,
  decodeZstdSession,
  parseSessionRows,
  parseArguments,
  verifySessionRows,
  verifySessionFile,
  findSessionFile,
};
