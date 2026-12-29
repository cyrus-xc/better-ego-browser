import {registerEgoBrowserSkill} from './skill.mjs';
import { startBridge, requestBridge, ACTIONS, BUTTONS, IMAGE_FORMATS } from './loopback/server.mjs';
export const name = 'ego';
export const inject = ['tools', 'skills', 'agents'];
export async function apply(ctx, config = {}) {
  const { createMcpToolDefinition } = await import('@deepseek-ai/dsh-mcp-client');
  const artifactDir = config?.artifactDir || process.env.EGO_LOOPBACK_ARTIFACT_DIR || undefined;
  const bridge = await startBridge({
    ...(artifactDir ? { artifactDir } : {}),
    ...(config?.maxImageBytes !== undefined ? { maxImageBytes: config.maxImageBytes } : {}),
  });
  ctx.effect(() => () => bridge.close());
  const tool = Object.assign(createMcpToolDefinition(ctx, {
    name:'ego_loopback_browser', rawName:'ego_loopback_browser',
    description:'Operate the installed official ego lite directly through this tool. The plugin host runs the official CLI, temporary scripts, browser connection, screenshot files, and verified webpage image saves outside the agent sandbox; call this tool without preparing files or executing shell commands. In Standard mode call it directly; in PTC (run_code) mode call await tools.ego_loopback_browser(args), batch sequential steps where sensible, and pass screenshot results to inspect(...). Supports task spaces (health, spaces, create, finish), navigation/snapshots/screenshots (default 1:1 CSS-pixel JPEG with optional format/quality/fullPage and viewport/scroll metrics), DOM interaction (click with optional position/force/button/clickCount/delay/timeout, fill, hover), Canvas/coordinate mouse actions (mouse_click, mouse_move, mouse_drag, mouse_wheel), keyboard input (press, type_text), and verified raster image saving (list_images, save_image — saves verified PNG/JPEG/WebP/GIF/AVIF webpage images or canvases into ~/Desktop/ego-loopback-artifacts and returns JSON metadata without base64 payloads). Call health first. For Canvas/map/game UIs, inspect a screenshot with its CSS-pixel viewport and use coordinate mouse actions rather than blindly clicking css:canvas. If click reports pointer interception, inspect a screenshot before dismissing overlays or using force:true. Stop on user control or inactive space errors, retaining spaceId. If an operation or run_code worker startup fails (for example Windows ACL EPERM on lstat C:\\), report the exact error and stop instead of requesting danger-full-access or broader sandbox permissions.',
    inputSchema:{
      type:'object',
      properties:{
        action:{type:'string',enum:ACTIONS,description:'Structured browser operation to execute.'},
        name:{type:'string',description:'Unique goal name for create (1–100 chars).'},
        spaceId:{type:'integer',description:'Owned task spaceId returned by create.'},
        url:{type:'string',description:'HTTP/HTTPS/about:blank URL for navigate, or HTTP/HTTPS/blob:/data:image/ URL for save_image.'},
        selector:{type:'string',description:'Snapshot ref (e.g. @12) or locator/CSS selector for click, fill, hover, mouse_wheel; CSS selector for <img> or <canvas> in save_image.'},
        text:{type:'string',description:'Text content for fill or type_text.'},
        key:{type:'string',description:'Key or shortcut chord for press (e.g. Enter, Escape, Space, ArrowDown, ControlOrMeta+a).'},
        x:{type:'number',description:'CSS-pixel X coordinate (0–100000) for mouse_click, mouse_move, mouse_drag start, or mouse_wheel.'},
        y:{type:'number',description:'CSS-pixel Y coordinate (0–100000) for mouse_click, mouse_move, mouse_drag start, or mouse_wheel.'},
        toX:{type:'number',description:'CSS-pixel destination X coordinate (0–100000) for mouse_drag.'},
        toY:{type:'number',description:'CSS-pixel destination Y coordinate (0–100000) for mouse_drag.'},
        deltaX:{type:'number',description:'Horizontal wheel scroll delta in CSS pixels (-20000–20000) for mouse_wheel.'},
        deltaY:{type:'number',description:'Vertical wheel scroll delta in CSS pixels (-20000–20000) for mouse_wheel.'},
        button:{type:'string',enum:BUTTONS,description:'Mouse button for click, mouse_click, or mouse_drag (left, middle, right).'},
        clickCount:{type:'integer',description:'Click count (1–3) for click or mouse_click.'},
        delay:{type:'number',description:'Input delay in ms (0–2000 for click/mouse_click/press; 0–500 for type_text).'},
        steps:{type:'integer',description:'Pointer interpolation steps (1–50) for mouse_move or mouse_drag (default 10).'},
        position:{
          type:'object',
          description:'CSS-pixel offset from element top-left corner for click or hover.',
          properties:{x:{type:'number'},y:{type:'number'}},
          required:['x','y'],
          additionalProperties:false,
        },
        force:{type:'boolean',description:'Bypass pointer-interception checks for click, hover, or mouse_wheel with selector.'},
        timeout:{type:'integer',description:'Element wait timeout in ms (100–30000) for click, fill, hover, or mouse_wheel with selector.'},
        fullPage:{type:'boolean',description:'Capture the full scrollable page for snapshot or screenshot.'},
        format:{type:'string',enum:IMAGE_FORMATS,description:'Screenshot image format: jpeg (default, compact 1:1 CSS-pixel capture) or png (lossless).'},
        quality:{type:'integer',description:'JPEG quality (40–95, default 80) for screenshot when format is jpeg.'},
        limit:{type:'integer',description:'Maximum images/canvases to return from list_images (1–100, default 50).'},
        filename:{type:'string',description:'Optional safe filename stem (no path separators or traversal; extension derived from verified raster magic bytes) for save_image.'},
      },
      required:['action'],
      additionalProperties:false,
    },
    async call(args, execution) {
      const result = await requestBridge(bridge,args,execution.signal);
      const {image,...metadata}=result;
      return {content:[{type:'text',text:JSON.stringify(metadata)},...(image?[{type:'image',data:image,mimeType:result.mimeType||'image/png'}]:[])]};
    }
  }), { host: 'independent' });
  ctx.effect(() => ctx.tools.register(tool));
  registerEgoBrowserSkill(ctx);
}
