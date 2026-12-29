import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm, mkdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  MAX_DATA_IMAGE_URL_LENGTH,
  validateFilenameStem,
} from './image-utils.mjs';

export const ACTIONS = [
  'health',
  'spaces',
  'create',
  'navigate',
  'snapshot',
  'click',
  'fill',
  'hover',
  'mouse_click',
  'mouse_move',
  'mouse_drag',
  'mouse_wheel',
  'press',
  'type_text',
  'screenshot',
  'list_images',
  'save_image',
  'finish',
];

export const BUTTONS = ['left', 'middle', 'right'];
export const IMAGE_FORMATS = ['jpeg', 'png'];

const pluginVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export function officialCliPath(platform = process.platform, home = homedir()) {
  if (platform === 'darwin') return path.posix.join(home, '.local/bin/ego-browser');
  if (platform === 'win32') return path.win32.join(home, '.local/share/ego/active_version_dir/ego-browser.exe');
  throw new Error('The official ego lite bridge supports macOS and Windows.');
}

function finiteInRange(value, min, max, message) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw Error(message);
  }
  return value;
}

function intInRange(value, min, max, message) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw Error(message);
  }
  return value;
}

function validateBoolean(value, message) {
  if (typeof value !== 'boolean') throw Error(message);
  return value;
}

function validateSelector(value) {
  if (typeof value !== 'string' || !value || value.length > 2000) {
    throw Error('Provide a selector from the latest snapshot');
  }
  return value;
}

function validateButton(value) {
  if (!BUTTONS.includes(value)) throw Error('button must be left, middle, or right');
  return value;
}

function validatePosition(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error('position must be an object with numeric x and y');
  }
  return {
    x: finiteInRange(value.x, 0, 100000, 'position.x must be a number between 0 and 100000'),
    y: finiteInRange(value.y, 0, 100000, 'position.y must be a number between 0 and 100000'),
  };
}

function validateSaveImageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw Error('Provide a valid image URL');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Error('Provide a valid image URL');
  }
  if (!['http:', 'https:', 'blob:', 'data:'].includes(parsed.protocol)) {
    throw Error('Only HTTP, HTTPS, blob:, and data:image/ URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw Error('Credentials in URLs are unsupported');
  }
  if (parsed.protocol === 'data:') {
    if (!/^data:image\/(?!svg\+xml)/i.test(raw)) {
      throw Error('Only raster data:image/ URLs (PNG, JPEG, WebP, GIF, AVIF) are allowed');
    }
    if (raw.length > MAX_DATA_IMAGE_URL_LENGTH) {
      throw Error(`data:image URL exceeds maximum length of ${MAX_DATA_IMAGE_URL_LENGTH} characters`);
    }
    return raw;
  }
  if (raw.length > 4096) {
    throw Error('Image URL exceeds maximum length of 4096 characters');
  }
  if (parsed.protocol === 'blob:') {
    if (!/^blob:https?:\/\//i.test(raw)) {
      throw Error('Only HTTP/HTTPS blob: URLs are allowed');
    }
    return raw;
  }
  return parsed.href;
}

export function validate(body) {
  if (!body || typeof body !== 'object' || !ACTIONS.includes(body.action)) throw Error('Unsupported action');
  const pick = { action: body.action };
  if (body.action === 'health' || body.action === 'spaces') return pick;
  if (body.action === 'create') {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) {
      throw Error('Provide a goal name of 1–100 characters');
    }
    pick.name = body.name;
    return pick;
  }

  if (!Number.isSafeInteger(body.spaceId) || body.spaceId < 0) throw Error('Provide the existing spaceId');
  pick.spaceId = body.spaceId;

  if (body.action === 'finish') return pick;

  if (body.action === 'navigate') {
    const url = new URL(body.url);
    if (!['http:', 'https:'].includes(url.protocol) && url.href !== 'about:blank') {
      throw Error('Only HTTP, HTTPS and about:blank navigation is allowed');
    }
    if (url.username || url.password) throw Error('Credentials in URLs are unsupported');
    pick.url = url.href;
    return pick;
  }

  if (body.action === 'snapshot') {
    if (body.fullPage !== undefined) {
      pick.fullPage = validateBoolean(body.fullPage, 'fullPage must be a boolean');
    }
    return pick;
  }

  if (body.action === 'screenshot') {
    if (body.fullPage !== undefined) {
      pick.fullPage = validateBoolean(body.fullPage, 'fullPage must be a boolean');
    }
    if (body.format !== undefined) {
      if (!IMAGE_FORMATS.includes(body.format)) throw Error('format must be jpeg or png');
      pick.format = body.format;
    }
    if (body.quality !== undefined) {
      if ((pick.format ?? 'jpeg') === 'png') throw Error('quality is only supported for jpeg screenshots');
      pick.quality = intInRange(body.quality, 40, 95, 'quality must be an integer between 40 and 95');
    }
    return pick;
  }

  if (body.action === 'list_images') {
    if (body.limit !== undefined) {
      pick.limit = intInRange(body.limit, 1, 100, 'limit must be an integer between 1 and 100');
    }
    return pick;
  }

  if (body.action === 'save_image') {
    const hasUrl = body.url !== undefined;
    const hasSelector = body.selector !== undefined;
    if (hasUrl === hasSelector) {
      throw Error('Provide either url or selector for save_image, not both');
    }
    if (hasUrl) {
      pick.url = validateSaveImageUrl(body.url);
    } else {
      pick.selector = validateSelector(body.selector);
    }
    if (body.filename !== undefined) {
      pick.filename = validateFilenameStem(body.filename);
    }
    return pick;
  }

  if (body.action === 'click') {
    pick.selector = validateSelector(body.selector);
    if (body.button !== undefined) pick.button = validateButton(body.button);
    if (body.clickCount !== undefined) pick.clickCount = intInRange(body.clickCount, 1, 3, 'clickCount must be an integer between 1 and 3');
    if (body.delay !== undefined) pick.delay = finiteInRange(body.delay, 0, 2000, 'delay must be a number between 0 and 2000');
    if (body.position !== undefined) pick.position = validatePosition(body.position);
    if (body.force !== undefined) pick.force = validateBoolean(body.force, 'force must be a boolean');
    if (body.timeout !== undefined) pick.timeout = intInRange(body.timeout, 100, 30000, 'timeout must be an integer between 100 and 30000');
    return pick;
  }

  if (body.action === 'fill') {
    pick.selector = validateSelector(body.selector);
    if (typeof body.text !== 'string' || body.text.length > 16000) throw Error('Text limit exceeded');
    pick.text = body.text;
    if (body.timeout !== undefined) pick.timeout = intInRange(body.timeout, 100, 30000, 'timeout must be an integer between 100 and 30000');
    return pick;
  }

  if (body.action === 'hover') {
    pick.selector = validateSelector(body.selector);
    if (body.position !== undefined) pick.position = validatePosition(body.position);
    if (body.force !== undefined) pick.force = validateBoolean(body.force, 'force must be a boolean');
    if (body.timeout !== undefined) pick.timeout = intInRange(body.timeout, 100, 30000, 'timeout must be an integer between 100 and 30000');
    return pick;
  }

  if (body.action === 'mouse_click') {
    pick.x = finiteInRange(body.x, 0, 100000, 'x must be a number between 0 and 100000');
    pick.y = finiteInRange(body.y, 0, 100000, 'y must be a number between 0 and 100000');
    if (body.button !== undefined) pick.button = validateButton(body.button);
    if (body.clickCount !== undefined) pick.clickCount = intInRange(body.clickCount, 1, 3, 'clickCount must be an integer between 1 and 3');
    if (body.delay !== undefined) pick.delay = finiteInRange(body.delay, 0, 2000, 'delay must be a number between 0 and 2000');
    return pick;
  }

  if (body.action === 'mouse_move') {
    pick.x = finiteInRange(body.x, 0, 100000, 'x must be a number between 0 and 100000');
    pick.y = finiteInRange(body.y, 0, 100000, 'y must be a number between 0 and 100000');
    if (body.steps !== undefined) pick.steps = intInRange(body.steps, 1, 50, 'steps must be an integer between 1 and 50');
    return pick;
  }

  if (body.action === 'mouse_drag') {
    pick.x = finiteInRange(body.x, 0, 100000, 'x must be a number between 0 and 100000');
    pick.y = finiteInRange(body.y, 0, 100000, 'y must be a number between 0 and 100000');
    pick.toX = finiteInRange(body.toX, 0, 100000, 'toX must be a number between 0 and 100000');
    pick.toY = finiteInRange(body.toY, 0, 100000, 'toY must be a number between 0 and 100000');
    if (body.button !== undefined) pick.button = validateButton(body.button);
    pick.steps = body.steps === undefined
      ? 10
      : intInRange(body.steps, 1, 50, 'steps must be an integer between 1 and 50');
    return pick;
  }

  if (body.action === 'mouse_wheel') {
    pick.deltaX = body.deltaX === undefined
      ? 0
      : finiteInRange(body.deltaX, -20000, 20000, 'deltaX must be a number between -20000 and 20000');
    pick.deltaY = body.deltaY === undefined
      ? 0
      : finiteInRange(body.deltaY, -20000, 20000, 'deltaY must be a number between -20000 and 20000');
    if (pick.deltaX === 0 && pick.deltaY === 0) {
      throw Error('Provide a non-zero deltaX or deltaY');
    }
    const hasCoords = body.x !== undefined || body.y !== undefined;
    const hasSelector = body.selector !== undefined;
    if (hasCoords && hasSelector) {
      throw Error('Provide either selector or x/y for mouse_wheel, not both');
    }
    if (hasCoords) {
      if (body.x === undefined || body.y === undefined) {
        throw Error('Provide both x and y when targeting coordinates for mouse_wheel');
      }
      pick.x = finiteInRange(body.x, 0, 100000, 'x must be a number between 0 and 100000');
      pick.y = finiteInRange(body.y, 0, 100000, 'y must be a number between 0 and 100000');
    }
    if (hasSelector) {
      pick.selector = validateSelector(body.selector);
    }
    if (body.force !== undefined) pick.force = validateBoolean(body.force, 'force must be a boolean');
    if (body.timeout !== undefined) pick.timeout = intInRange(body.timeout, 100, 30000, 'timeout must be an integer between 100 and 30000');
    return pick;
  }

  if (body.action === 'press') {
    if (typeof body.key !== 'string' || !body.key.trim() || body.key.length > 64) {
      throw Error('Provide a key or shortcut chord of 1–64 characters');
    }
    pick.key = body.key;
    if (body.delay !== undefined) pick.delay = finiteInRange(body.delay, 0, 2000, 'delay must be a number between 0 and 2000');
    return pick;
  }

  if (body.action === 'type_text') {
    if (typeof body.text !== 'string' || body.text.length < 1 || body.text.length > 16000) {
      throw Error('Provide text of 1–16000 characters');
    }
    pick.text = body.text;
    if (body.delay !== undefined) pick.delay = finiteInRange(body.delay, 0, 500, 'delay must be a number between 0 and 500');
    return pick;
  }

  return pick;
}

export async function runOfficial(request, {
  cli,
  signal,
  artifactDir,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ego-loopback-round-'));
  try {
    const payload = { ...request };
    if (request.action === 'screenshot') {
      await mkdir(artifactDir, { recursive: true });
      const ext = request.format === 'png' ? '.png' : '.jpg';
      payload.artifactPath = path.join(artifactDir, randomBytes(12).toString('hex') + ext);
    }
    if (request.action === 'save_image') {
      await mkdir(artifactDir, { recursive: true });
      payload.artifactDir = artifactDir;
      payload.maxImageBytes = maxImageBytes;
      payload.tempDir = dir;
    }
    const script = path.join(dir, 'round.mjs');
    const resultFile = path.join(dir, 'result.json');
    const moduleUrl = new URL('./browser-action.mjs', import.meta.url).href;
    await writeFile(script, 'const fs=await import("node:fs/promises");\nlet reply;try{const {dispatch}=await import('+JSON.stringify(moduleUrl)+');reply={ok:true,result:await dispatch(JSON.parse('+JSON.stringify(JSON.stringify(payload))+'))};}catch(error){reply={ok:false,error:error.message};}\nawait fs.writeFile('+JSON.stringify(resultFile)+',JSON.stringify(reply),"utf8");\n', 'utf8');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|PASSWORD|SECRET|TOKEN/i.test(key)));
    const entry = 'await import(' + JSON.stringify(pathToFileURL(script).href) + ')';
    await new Promise((resolve, reject) => execFile(cli, ['nodejs','-e', entry], { windowsHide: true, encoding: 'utf8', env, timeout: 45000, maxBuffer: 4*1024*1024, signal }, (error, out, err) => {
      if (error?.code === 'ENOENT') {
        reject(new Error(`Official ego-browser CLI not found at ${cli}. Open ego lite and complete its first-run setup.`));
        return;
      }
      if (error) { reject(new Error('Official CLI failed: '+(err || out || error.message).slice(-1800))); return; }
      resolve(out);
    }));
    const reply = JSON.parse(await readFile(resultFile,'utf8'));
    if (!reply.ok) throw Error(reply.error);
    const result = reply.result;
    if (request.action === 'screenshot') {
      const artifactPath = result.path || payload.artifactPath;
      const buf = await readFile(artifactPath);
      result.image = buf.toString('base64');
      result.mimeType = result.mimeType || (artifactPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
      if (result.bytes === undefined) result.bytes = buf.length;
    }
    return result;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function startBridge(options = {}) {
  const token = randomBytes(32).toString('base64url');
  const artifactDir = options.artifactDir || path.join(homedir(),'Desktop','ego-loopback-artifacts');
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const run = options.run || (request => runOfficial(request, {
    cli: options.cli || officialCliPath(),
    artifactDir,
    maxImageBytes,
  }));
  const spaces = new Set(options.initialSpaces || []);
  let queue = Promise.resolve(), closed = false;
  const server = http.createServer(async (req, res) => {
    const send = (status, data) => { if (!res.destroyed) res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' }).end(JSON.stringify(data)); };
    if (req.headers.host !== '127.0.0.1:'+server.address().port || req.headers.origin) return send(403, { error:'Local non-browser client required' });
    const actual = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer '+token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return send(401, { error:'Unauthorized' });
    if (req.method !== 'POST' || req.url !== '/browser') return send(404,{error:'Not found'});
    let bytes = 0, text = '';
    try {
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 65536) return send(413,{error:'Request too large'}); text += chunk; }
      const request = validate(JSON.parse(text));
      const work = queue.then(async () => {
        if (closed) throw Error('Bridge closed');
        if (request.action === 'health') return { pluginVersion, transport:'authenticated-loopback-http', bootstrap:'official-cli-on-host', ownedSpaces:[...spaces], ownedSpacesScope:'created-by-this-plugin-instance-only', browserInventory:'use-spaces-action', arbitraryHostCode:false };
        if (!['create','spaces'].includes(request.action) && !spaces.has(request.spaceId)) throw Error('This bridge does not own the supplied spaceId');
        const result = await run(request);
        if (request.action === 'create') { if (!Number.isSafeInteger(result.spaceId)) throw Error('Invalid official task space'); spaces.add(result.spaceId); }
        if (request.action === 'finish') spaces.delete(request.spaceId);
        return result;
      });
      queue = work.catch(() => {});
      try { send(200,{ ok:true,result:await work }); } catch(error) { send(400,{ok:false,error:error.message}); }
    } catch (error) {
      send(400, { ok: false, error: error instanceof SyntaxError ? 'Invalid JSON request' : (error?.message || 'Invalid request') });
    }
  });
  server.requestTimeout = 10000;
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  const endpoint = 'http://127.0.0.1:'+server.address().port+'/browser';
  return { endpoint, token, async close() {
    closed = true;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await queue;
  } };
}

export async function requestBridge(bridge, request, signal) {
  const response = await fetch(bridge.endpoint, { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+bridge.token }, body:JSON.stringify(request), signal: signal || AbortSignal.timeout(60000), redirect:'error' });
  const result = await response.json();
  if (!response.ok || !result.ok) throw Error(result.error || 'Bridge request failed');
  return result.result;
}
