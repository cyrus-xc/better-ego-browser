// Imported by the installed official ego-browser runtime (or unit tests with mock runtime).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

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
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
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
