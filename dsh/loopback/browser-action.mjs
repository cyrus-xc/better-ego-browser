// Imported by the installed official ego-browser runtime (or unit tests with mock runtime).
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  parseDataImageUrl,
  saveVerifiedRasterImage,
  validateImageSourceUrl,
} from './image-utils.mjs';

function omitUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

export function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function readJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && length >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

export async function readPageMetrics(page) {
  if (typeof page?.info !== 'function') return {};
  try {
    const info = await page.info();
    if (!info || typeof info !== 'object') return {};
    const width = Number.isFinite(info.viewport?.width) ? info.viewport.width : info.w;
    const height = Number.isFinite(info.viewport?.height) ? info.viewport.height : info.h;
    const scrollX = Number.isFinite(info.scroll?.x) ? info.scroll.x : info.sx;
    const scrollY = Number.isFinite(info.scroll?.y) ? info.scroll.y : info.sy;
    const pageWidth = Number.isFinite(info.scroll?.pageWidth)
      ? info.scroll.pageWidth
      : Number.isFinite(info.scroll?.width) ? info.scroll.width : info.pw;
    const pageHeight = Number.isFinite(info.scroll?.pageHeight)
      ? info.scroll.pageHeight
      : Number.isFinite(info.scroll?.height) ? info.scroll.height : info.ph;
    const metrics = {};
    if (Number.isFinite(width) && Number.isFinite(height)) {
      metrics.viewport = { width, height };
    }
    if (Number.isFinite(scrollX) && Number.isFinite(scrollY)) {
      metrics.scroll = {
        x: scrollX,
        y: scrollY,
        ...(Number.isFinite(pageWidth) ? { pageWidth } : {}),
        ...(Number.isFinite(pageHeight) ? { pageHeight } : {}),
      };
    }
    return metrics;
  } catch {
    return {};
  }
}

async function readDevicePixelRatio(page) {
  if (typeof page?.evaluate === 'function') {
    try {
      const dpr = await page.evaluate(() => window.devicePixelRatio);
      if (typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0) return dpr;
    } catch {
      // Fall back to CDP layout metrics if page evaluation is unavailable.
    }
  }
  if (typeof page?.cdp === 'function') {
    try {
      const lm = await page.cdp('Page.getLayoutMetrics');
      const physW = lm?.layoutViewport?.clientWidth;
      const cssW = lm?.cssLayoutViewport?.clientWidth;
      if (Number.isFinite(physW) && Number.isFinite(cssW) && physW > 0 && cssW > 0) {
        return physW / cssW;
      }
    } catch {
      // Fall back to 1 when layout metrics are unavailable.
    }
  }
  return 1;
}

async function captureJpegScreenshot(page, { artifactPath, fullPage, quality, metrics }) {
  if (typeof page?.cdp !== 'function') return null;
  if (!metrics.viewport || metrics.viewport.width <= 0 || metrics.viewport.height <= 0) return null;

  const clipX = fullPage ? 0 : (metrics.scroll?.x ?? 0);
  const clipY = fullPage ? 0 : (metrics.scroll?.y ?? 0);
  const targetWidth = fullPage ? (metrics.scroll?.pageWidth ?? metrics.viewport.width) : metrics.viewport.width;
  const targetHeight = fullPage ? (metrics.scroll?.pageHeight ?? metrics.viewport.height) : metrics.viewport.height;
  if (!Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) || targetWidth <= 0 || targetHeight <= 0) {
    return null;
  }

  const dpr = await readDevicePixelRatio(page);
  const captured = await page.cdp('Page.captureScreenshot', {
    format: 'jpeg',
    quality,
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: clipX,
      y: clipY,
      width: targetWidth,
      height: targetHeight,
      scale: 1 / dpr,
    },
  });
  if (typeof captured?.data !== 'string' || captured.data.length === 0) return null;

  const buf = Buffer.from(captured.data, 'base64');
  const dims = readJpegDimensions(buf);
  if (!dims) return null;
  if (Math.abs(dims.width - Math.round(targetWidth)) > 1 || Math.abs(dims.height - Math.round(targetHeight)) > 1) {
    return null;
  }

  if (typeof artifactPath === 'string' && artifactPath.length > 0) {
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, buf);
  }
  return {
    path: artifactPath,
    format: 'jpeg',
    mimeType: 'image/jpeg',
    width: dims.width,
    height: dims.height,
    bytes: buf.length,
    ...metrics,
  };
}

async function syncMouseToHoveredElement(page) {
  if (typeof page?.evaluate !== 'function') return;
  try {
    const point = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll(':hover'));
      let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight;
      let found = false;
      for (let i = els.length - 1; i >= 0; i--) {
        const el = els[i];
        if (el === document.documentElement || el === document.body) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const style = getComputedStyle(el);
        const clips = /auto|scroll|hidden|clip/.test(`${style.overflow} ${style.overflowX} ${style.overflowY}`);
        if (!found || clips) {
          left = Math.max(left, r.left);
          top = Math.max(top, r.top);
          right = Math.min(right, r.right);
          bottom = Math.min(bottom, r.bottom);
          found = true;
        }
      }
      if (!found || right <= left || bottom <= top) return null;
      return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
    });
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      await page.mouse.move(point.x, point.y);
    }
  } catch {
    // Keep hover position if read-only geometry lookup is unavailable.
  }
}

async function listPageImages(page, limit = 50) {
  if (typeof page?.evaluate !== 'function') {
    throw new Error('Page image inspection is unavailable in this browser runtime');
  }
  return await page.evaluate((maxItems) => {
    function cssEscape(value) {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
      return String(value).replace(/([^\w-])/g, '\\$1');
    }

    function uniqueSelector(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.id) {
        const byId = '#' + cssEscape(el.id);
        try {
          if (document.querySelectorAll(byId).length === 1) return 'css:' + byId;
        } catch {}
      }
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 6) {
        const tag = cur.tagName.toLowerCase();
        if (cur.id) {
          const byId = '#' + cssEscape(cur.id);
          try {
            if (document.querySelectorAll(byId).length === 1) {
              parts.unshift(byId);
              break;
            }
          } catch {}
        }
        let idx = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) idx++;
          sib = sib.previousElementSibling;
        }
        parts.unshift(`${tag}:nth-of-type(${idx})`);
        cur = cur.parentElement;
      }
      return 'css:' + parts.join(' > ');
    }

    function resolveImageUrl(raw) {
      if (!raw || typeof raw !== 'string') return '';
      const trimmed = raw.trim();
      if (!trimmed) return '';
      try {
        const u = new URL(trimmed, document.baseURI);
        if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'blob:') return u.href;
        if (u.protocol === 'data:' && /^data:image\/(?!svg\+xml)/i.test(u.href)) return u.href;
        return '';
      } catch {
        return '';
      }
    }

    const items = [];
    const seenUrls = new Set();

    for (const img of document.querySelectorAll('img')) {
      if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
      const url = resolveImageUrl(img.currentSrc || img.getAttribute('src') || '');
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      items.push({
        type: 'img',
        url,
        alt: (img.getAttribute('alt') || '').trim().slice(0, 160),
        width: img.naturalWidth,
        height: img.naturalHeight,
        selector: uniqueSelector(img),
      });
    }

    for (const canvas of document.querySelectorAll('canvas')) {
      if (canvas.width <= 0 || canvas.height <= 0) continue;
      items.push({
        type: 'canvas',
        url: null,
        width: canvas.width,
        height: canvas.height,
        selector: uniqueSelector(canvas),
      });
    }

    return {
      total: items.length,
      truncated: items.length > maxItems,
      images: items.slice(0, maxItems),
    };
  }, limit);
}

function collectFrameIdsForResource(frameTree, targetUrl, matches = []) {
  if (!frameTree) return matches;
  const frameId = frameTree.frame?.id;
  if (frameId) {
    const hasMatch = frameTree.frame?.url === targetUrl ||
      (Array.isArray(frameTree.resources) && frameTree.resources.some(r => r?.url === targetUrl));
    if (hasMatch && !matches.includes(frameId)) {
      matches.push(frameId);
    }
  }
  for (const child of frameTree.childFrames || []) {
    collectFrameIdsForResource(child, targetUrl, matches);
  }
  return matches;
}

async function tryReadCdpImageResource(page, url, maxImageBytes) {
  if (typeof page?.cdp !== 'function') return null;
  const tree = await page.cdp('Page.getResourceTree');
  const frameIds = collectFrameIdsForResource(tree?.frameTree, url);
  for (const frameId of frameIds) {
    try {
      const res = await page.cdp('Page.getResourceContent', { frameId, url });
      if (typeof res?.content !== 'string' || res.content.length === 0) continue;
      const estimatedBytes = res.base64Encoded
        ? Math.floor((res.content.length * 3) / 4)
        : Buffer.byteLength(res.content, 'utf8');
      if (estimatedBytes > maxImageBytes) {
        throw new Error(`Image exceeds maximum allowed size of ${maxImageBytes} bytes`);
      }
      const buf = Buffer.from(res.content, res.base64Encoded ? 'base64' : 'utf8');
      if (buf.length > maxImageBytes) {
        throw new Error(`Image exceeds maximum allowed size of ${maxImageBytes} bytes`);
      }
      return buf;
    } catch (error) {
      if (/exceeds maximum allowed size/i.test(error?.message || '')) throw error;
    }
  }
  return null;
}

async function fetchImageViaPage(page, url, { tempDir, maxImageBytes, credentials }) {
  if (typeof page?.fetch !== 'function') {
    throw new Error('page.fetch is unavailable in this browser runtime');
  }
  const tempPath = path.join(tempDir, `imgfetch-${randomBytes(8).toString('hex')}.part`);
  try {
    const res = await page.fetch(url, omitUndefined({ saveAs: tempPath, credentials, timeout: 30000 }));
    if (!res?.ok) {
      throw new Error(`Image fetch failed with HTTP ${res?.status ?? 'unknown'}`);
    }
    const info = await stat(tempPath);
    if (info.size === 0) throw new Error('Fetched image was empty');
    if (info.size > maxImageBytes) {
      throw new Error(`Image exceeds maximum allowed size of ${maxImageBytes} bytes`);
    }
    return await readFile(tempPath);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

async function saveImageByUrl(page, rawUrl, { artifactDir, maxImageBytes, tempDir, filename }) {
  const url = validateImageSourceUrl(rawUrl, { maxHttpLength: 4096, maxDataLength: null });
  if (url.startsWith('data:')) {
    const buffer = parseDataImageUrl(url, maxImageBytes);
    return await saveVerifiedRasterImage(buffer, {
      artifactDir,
      maxImageBytes,
      filename,
      sourceUrl: url.slice(0, url.indexOf(',') + 1) + '[data]',
      method: 'data-url',
      fallbackStem: 'image',
    });
  }

  if (url.startsWith('blob:')) {
    const buffer = await fetchImageViaPage(page, url, { tempDir, maxImageBytes });
    return await saveVerifiedRasterImage(buffer, {
      artifactDir,
      maxImageBytes,
      filename,
      sourceUrl: url,
      method: 'page-fetch',
      fallbackStem: 'image',
    });
  }

  // HTTP/HTTPS: Tier 1 = Chromium already-loaded resource cache (ignores CORS, zero network hit, zero cookie read)
  try {
    const cdpBuf = await tryReadCdpImageResource(page, url, maxImageBytes);
    if (cdpBuf) {
      return await saveVerifiedRasterImage(cdpBuf, {
        artifactDir,
        maxImageBytes,
        filename,
        sourceUrl: url,
        method: 'cdp-resource',
        fallbackStem: 'image',
      });
    }
  } catch (error) {
    if (/exceeds maximum allowed size|not a supported raster image/i.test(error?.message || '')) {
      throw error;
    }
  }

  // Tier 2 = page.fetch (strictly obeys browser CORS; never runs host fetch or reads cookies)
  const fetchedBuf = await fetchImageViaPage(page, url, { tempDir, maxImageBytes, credentials: 'include' });
  return await saveVerifiedRasterImage(fetchedBuf, {
    artifactDir,
    maxImageBytes,
    filename,
    sourceUrl: url,
    method: 'page-fetch',
    fallbackStem: 'image',
  });
}

async function captureElementClipPng(page, rect) {
  if (typeof page?.cdp !== 'function' || !rect || rect.width <= 0 || rect.height <= 0) return null;
  const dpr = await readDevicePixelRatio(page);
  const captured = await page.cdp('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: Math.max(0, rect.x),
      y: Math.max(0, rect.y),
      width: rect.width,
      height: rect.height,
      scale: 1 / dpr,
    },
  });
  if (typeof captured?.data !== 'string' || !captured.data) return null;
  return Buffer.from(captured.data, 'base64');
}

async function handleSaveImageAction(page, request) {
  const artifactDir = request.artifactDir;
  if (!artifactDir) throw new Error('artifactDir is not configured');
  const maxImageBytes = request.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const tempDir = request.tempDir || tmpdir();

  if (request.url !== undefined) {
    return await saveImageByUrl(page, request.url, {
      artifactDir,
      maxImageBytes,
      tempDir,
      filename: request.filename,
    });
  }

  if (typeof page?.evaluate !== 'function') {
    throw new Error('Element inspection is unavailable in this browser runtime');
  }
  const rawSelector = request.selector;
  if (rawSelector.startsWith('@') || /^(role:|text=|xpath=|loc=)/i.test(rawSelector)) {
    throw new Error('save_image selector must be a CSS selector (for example from list_images), or pass url directly');
  }
  const cssSelector = rawSelector.startsWith('css:') ? rawSelector.slice(4) : rawSelector;

  const target = await page.evaluate((sel) => {
    let el;
    try {
      el = document.querySelector(sel);
    } catch {
      return { error: 'Invalid CSS selector' };
    }
    if (!el) return { error: 'No element matched selector' };
    const tag = el.tagName.toLowerCase();
    const rect = el.getBoundingClientRect();
    const bounds = { x: rect.left + window.scrollX, y: rect.top + window.scrollY, width: rect.width, height: rect.height };
    if (tag === 'canvas') {
      let dataUrl = null;
      let tainted = false;
      try {
        dataUrl = el.toDataURL('image/png');
      } catch {
        tainted = true;
      }
      return { tag: 'canvas', dataUrl, tainted, rect: bounds };
    }
    if (tag === 'img') {
      const raw = el.currentSrc || el.getAttribute('src') || '';
      let src = '';
      if (raw) {
        try { src = new URL(raw, document.baseURI).href; } catch {}
      }
      return { tag: 'img', src, rect: bounds };
    }
    return { tag };
  }, cssSelector);

  if (target?.error) throw new Error(target.error);
  if (target?.tag === 'canvas') {
    const pageUrl = await page.url();
    if (typeof target.dataUrl === 'string' && target.dataUrl.startsWith('data:image/')) {
      const buf = parseDataImageUrl(target.dataUrl, maxImageBytes);
      return await saveVerifiedRasterImage(buf, {
        artifactDir,
        maxImageBytes,
        filename: request.filename,
        sourceUrl: pageUrl,
        method: 'canvas-export',
        fallbackStem: 'canvas',
      });
    }
    const clipped = await captureElementClipPng(page, target.rect);
    if (clipped) {
      return await saveVerifiedRasterImage(clipped, {
        artifactDir,
        maxImageBytes,
        filename: request.filename,
        sourceUrl: pageUrl,
        method: 'canvas-export',
        fallbackStem: 'canvas',
      });
    }
    throw new Error('Unable to export canvas element');
  }

  if (target?.tag === 'img') {
    if (!target.src) throw new Error('Target <img> element has no loaded source URL');
    return await saveImageByUrl(page, target.src, {
      artifactDir,
      maxImageBytes,
      tempDir,
      filename: request.filename,
    });
  }

  throw new Error('save_image selector must target an <img> or <canvas> element');
}

export async function dispatch(request, runtime) {
  const resolveTaskSpace = runtime?.taskSpace ?? (typeof taskSpace === 'function' ? taskSpace : undefined);
  const resolveListTaskSpaces = runtime?.listTaskSpaces ?? (typeof listTaskSpaces === 'function' ? listTaskSpaces : undefined);
  if (typeof resolveTaskSpace !== 'function') throw new Error('Official ego browser helpers unavailable');

  const { action } = request;
  if (action === 'spaces') {
    return { source: 'official-space-summary', coverage: 'recent-tab-titles', spaces: await resolveListTaskSpaces() };
  }
  if (action === 'create') {
    const task = await resolveTaskSpace(request.name);
    return { spaceId: task.spaceId, page: 'p1' };
  }

  const task = await resolveTaskSpace(request.spaceId);
  if (action === 'finish') {
    await task.finish({ keep: [] });
    return { finished: true };
  }

  const page = task.page('p1');
  if (action === 'list_images') {
    const listed = await listPageImages(page, request.limit ?? 50);
    return {
      spaceId: task.spaceId,
      title: await page.title(),
      url: await page.url(),
      ...listed,
    };
  }

  if (action === 'save_image') {
    return await handleSaveImageAction(page, request);
  }

  if (action === 'navigate') {
    await page.goto(request.url);
  } else if (action === 'click') {
    await page.click(request.selector, omitUndefined({
      button: request.button,
      clickCount: request.clickCount,
      delay: request.delay,
      position: request.position,
      force: request.force,
      timeout: request.timeout,
      label: 'perform requested browser action',
    }));
  } else if (action === 'fill') {
    if (request.timeout !== undefined) {
      await page.fill(request.selector, request.text, { timeout: request.timeout });
    } else {
      await page.fill(request.selector, request.text);
    }
  } else if (action === 'hover') {
    await page.hover(request.selector, omitUndefined({
      position: request.position,
      force: request.force,
      timeout: request.timeout,
      label: 'hover requested browser element',
    }));
  } else if (action === 'mouse_click') {
    await page.mouse.click(request.x, request.y, omitUndefined({
      button: request.button,
      clickCount: request.clickCount,
      delay: request.delay,
      label: 'click requested page coordinates',
    }));
  } else if (action === 'mouse_move') {
    await page.mouse.move(request.x, request.y, omitUndefined({
      steps: request.steps,
      label: 'move pointer to requested coordinates',
    }));
  } else if (action === 'mouse_drag') {
    const buttonOpt = omitUndefined({ button: request.button });
    await page.mouse.move(request.x, request.y);
    await page.mouse.down(buttonOpt);
    try {
      await page.mouse.move(request.toX, request.toY, omitUndefined({
        steps: request.steps ?? 10,
        label: 'drag pointer across page',
      }));
    } finally {
      await page.mouse.up(buttonOpt).catch(() => {});
    }
  } else if (action === 'mouse_wheel') {
    if (request.selector !== undefined) {
      await page.hover(request.selector, omitUndefined({
        force: request.force,
        timeout: request.timeout,
        label: 'focus scroll container',
      }));
      await syncMouseToHoveredElement(page);
    } else if (request.x !== undefined && request.y !== undefined) {
      await page.mouse.move(request.x, request.y);
    } else {
      const { viewport } = await readPageMetrics(page);
      if (!viewport) throw new Error('Unable to determine viewport center for mouse_wheel; supply x/y or selector');
      await page.mouse.move(Math.round(viewport.width / 2), Math.round(viewport.height / 2));
    }
    await page.mouse.wheel(request.deltaX ?? 0, request.deltaY ?? 0, { label: 'scroll page with mouse wheel' });
  } else if (action === 'press') {
    await page.keyboard.press(request.key, omitUndefined({ delay: request.delay }));
  } else if (action === 'type_text') {
    if (request.delay > 0) {
      await page.keyboard.type(request.text, { delay: request.delay });
    } else {
      await page.keyboard.insertText(request.text);
    }
  } else if (action === 'screenshot') {
    const metrics = await readPageMetrics(page);
    const requestedFormat = request.format ?? 'jpeg';
    if (requestedFormat === 'jpeg') {
      try {
        const jpeg = await captureJpegScreenshot(page, {
          artifactPath: request.artifactPath,
          fullPage: Boolean(request.fullPage),
          quality: request.quality ?? 80,
          metrics,
        });
        if (jpeg) return jpeg;
      } catch {
        // Fall back gracefully to official PNG screenshot if CDP JPEG capture is unavailable.
      }
    }
    const pngPath = typeof request.artifactPath === 'string'
      ? request.artifactPath.replace(/\.jpe?g$/i, '.png')
      : request.artifactPath;
    const shotPath = await page.screenshot(omitUndefined({
      path: pngPath,
      fullPage: request.fullPage,
    }));
    let pngDims = null;
    let pngBytes;
    if (typeof shotPath === 'string') {
      try {
        const buf = await readFile(shotPath);
        pngBytes = buf.length;
        pngDims = readPngDimensions(buf);
      } catch {
        // Mock runtimes may not write a file on disk.
      }
    }
    return {
      path: shotPath,
      format: 'png',
      mimeType: 'image/png',
      ...(pngDims ? { width: pngDims.width, height: pngDims.height } : {}),
      ...(pngBytes !== undefined ? { bytes: pngBytes } : {}),
      ...metrics,
    };
  } else if (action !== 'snapshot') {
    throw new Error('Unsupported browser operation');
  }

  const metrics = await readPageMetrics(page);
  const snapshot = action === 'snapshot' && request.fullPage
    ? await page.snapshot({ scope: 'full_page' })
    : await page.snapshot();
  return {
    spaceId: task.spaceId,
    title: await page.title(),
    url: await page.url(),
    ...metrics,
    snapshot,
  };
}
