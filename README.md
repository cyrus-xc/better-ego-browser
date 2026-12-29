# 最还原官方ego-lite使用体验的DSH插件（Windows & MAC）

**简体中文** | [English](README.en.md)

## 直接用上你已经登录的官方浏览器

- 🔐 **无需重新导入登录态。** 继续使用官方 ego lite 中已有的 profile 和网站登录环境，切换到 DSH 不用再搬一次 Cookie。
- 🪟 **就是本机安装的官方应用。** 用户空间和 DSH 任务空间都显示在熟悉的 ego lite 窗口中，无需另起一个 `ego-linux` 实例。
- ✅ **浏览器操作无需提权。** DSH 通过带认证的本机 loopback HTTP 调用浏览器，不需要为每一轮操作把 shell 切换到完整访问模式。
- ⚡ **保留 ego-browser 闪电般的浏览与操作体验。** 导航、语义快照、点击、填写、截图都交给官方 ego-browser。像使用 Codex、Claude Code 的原生接入一样，描述目标就能开始。

面向 Windows 和 Mac 端的官方 ego lite 浏览器。

## 演示

![Windows 官方 ego lite 中，用户空间与 DSH 创建的仓库任务空间共存](docs/images/ego-lite-windows-spaces.png)

## 与其他实现的区别

| 方案 | 浏览器后端 | DSH 接入方式 | 优势 |
| --- | --- | --- | --- |
| **🚀 better-ego-browser** | 本机安装的官方ego(lite）浏览器 | 带认证的 loopback HTTP → 宿主侧官方 CLI | ✅ 无需重新导入登录态；✅ 浏览器操作无需提权；✅ 官方应用、登录环境与任务空间的体验和原生接入一致 |
| [Fisfzy/dsh-ego-browser](https://github.com/Fisfzy/dsh-ego-browser/tree/feb87d60d8fc16349a0373de5209b6f35032b741) | 内置 `ego-linux` 移植 runtime，连接 Chrome/Chromium | Node runtime 与结构化工具 | ⚠️ 独立 profile，需要为这套环境准备登录态或做导入；不是本机官方ego(lite）浏览器 |
| [Da1dr1em/dsh-ego-browser](https://github.com/Da1dr1em/dsh-ego-browser/tree/25ab028307072e2745fbab3764b234aa893a71c5) | `ego-windows-host` 桥接宿主，后端 Edge/Chrome | 宿主侧 CLI，stdin/stdout 管道传递脚本 | ⚠️ 需要额外准备桥接宿主及独立 profile；默认使用 CDP 端口 9522 |
| [官方 DSH Skill 适配器](https://github.com/citrolabs/ego-lite/blob/bacaece43900e8ca68eea3b6f1663835ea38df9e/plugins/ego/dsh/src/index.js) | 官方 ego lite | Skill 引导模型执行 CLI 命令 | ⚠️ DSH的安全沙箱中直接连接 CLI bootstrap 可能需要额外权限 |

**直接继续使用官方应用，不需要额外完成这次环境迁移。** 网站本身的登录有效期和授权要求仍由官方应用与网站处理。

## 安装

先安装 [官方的ego lite](https://lite.ego.app/)，完成首次启动，并在需要使用的 profile 中登录网站。支持 DSH `0.2.0-rc.1` – `0.3.x`（以及更新兼容版本）、Node.js 22 或更新版本，以及可用的 macOS 或 Windows 桌面环境。

### 从源码安装

```bash
git clone https://github.com/cyrus-xc/better-ego-browser.git
cd better-ego-browser
dsh plugin --profile desktop add "file:$(node -p 'process.cwd()')"
```

CLI 安装后，确认该 profile 的 `package.json` 中，`dsh.profile.bundles` 列表包含 `@cyrusxc5/better-ego-browser`，并保留其他插件条目。`desktop` 可替换为你使用的 profile 名。

重启 DSH，开启新会话，即可使用 `/ego-browser`。

### 通过 npm 安装

📦 在 DSH 插件管理界面输入 **`@cyrusxc5/better-ego-browser`** 添加并启用，也可以使用：

```bash
dsh plugin --profile desktop add @cyrusxc5/better-ego-browser
```

## 使用

**打开网页、阅读并截图：**

```text
/ego-browser 打开 https://github.com/cyrus-xc/better-ego-browser，读取仓库说明并截图，完成后结束本次任务空间。
```

**搜索与填写：**

```text
/ego-browser 打开我指定的网站，找到搜索框，输入关键词并点击搜索，整理结果后结束任务。
```

**查看已有空间：**

```text
/ego-browser 看看现在有哪些浏览器空间和近期标签标题，不接管我的用户空间。
```

无需手工配置 HTTP 地址、端口或认证 token。截图直接返回对话，并保存在 `~/Desktop/ego-loopback-artifacts`；通过 `save_image` 保存的已校验网页位图（PNG/JPEG/WebP/GIF/AVIF）同样保存在 `~/Desktop/ego-loopback-artifacts`（仅返回 JSON 元数据，不附加 base64 图片负载）。截图时保持 ego lite 窗口非最小化即可。

## 能做什么

| 你要做的事 | 对应操作 |
| --- | --- |
| 查看浏览器空间与近期标签标题 | `spaces` |
| 打开页面、读取语义快照（支持 `fullPage` 及 `viewport`/`scroll` 信息） | `navigate`、`snapshot` |
| 点击（支持 `position`/`force`/`button`/`clickCount`/`delay`/`timeout`）、悬停与填写表单 | `click`、`hover`、`fill` |
| Canvas / 地图 / 游戏坐标鼠标点击、移动、拖拽与滚轮滚动 | `mouse_click`、`mouse_move`、`mouse_drag`、`mouse_wheel` |
| 按键/快捷键与焦点文本输入 | `press`、`type_text` |
| 获取页面截图（默认 1:1 CSS 像素 JPEG，可选 `format: "png"`、`quality`、`fullPage`） | `screenshot` |
| 列出页面已加载图片与 Canvas | `list_images` |
| 保存经魔数校验的网页位图或 Canvas（仅 PNG/JPEG/WebP/GIF/AVIF） | `save_image` |
| 创建、结束独立任务空间 | `create`、`finish` |
| 检查浏览器连接 | `health` |

一个浏览目标使用一个独立空间，成功后结束。用户接管或出现错误时停止操作，保留空间供后续处理。

`spaces` 提供空间摘要与近期标题，不是完整标签页或全部 URL 清单。任意宿主 JavaScript、原始 CDP、文件上传与任意文件下载暂未开放（仅支持通过 `save_image` 保存经魔数校验的网页位图）；日常浏览体验与完整 CLI 的 API 覆盖范围需区分。

## DSH 模式支持与排查（0.2.x – 0.3.x）

- **Standard（Native）模式**：模型直接调用 `ego_loopback_browser`，由 DSH 插件宿主通过认证 loopback 执行；在默认的 `workspace-write` + `ask` 下无需任何审批或提权。
- **PTC（`run_code`）模式**：`run_code` 内通过 `await tools.ego_loopback_browser(...)` 调用，工具本体仍通过 RPC 在非受限插件宿主进程执行（无需提权），可在单次 `run_code` 中合并多个连续步骤并通过 `inspect(...)` 查看截图。
- **Chat 模式（DSH `0.3.0-rc.2+`）**：该预设默认仅开放 `web_search` 与 `web_fetch`，不暴露第三方工具；请切换到 **Standard** 或 **PTC** 模式使用 `/ego-browser`。
- **Windows 上 PTC 模式反复弹出 `danger-full-access` 审批 / `EPERM: operation not permitted, lstat 'C:\'`**：这是 DSH 的 Windows Low-IL ACL 沙箱在启动 `run_code` worker 进程时，与盘符根目录（如 `C:\`、`D:\`、`E:\`）或 `C:\Users` 上由其他 AppContainer 工具写入的外部包 SID（`S-1-15-2-*`）ACE 冲突所致，并非 `ego_loopback_browser` 需要提权。
  - **立即解决（无需修改系统 ACL）**：将会话预设切换为 **Standard**，即可立即恢复 0 审批执行。
  - **自助排查与恢复受限 PTC 沙箱**：可在自己的终端中以只读方式运行 `icacls C:\` 和 `icacls C:\Users`，确认是哪个第三方 AppContainer 应用写入了 `S-1-15-2-*` 条目后再决定是否移除；若你仍在使用该应用的沙箱功能，请勿盲目删除其 ACE。

<details>
<summary>🔧 连接方式</summary>

```text
DSH /ego-browser
  → ego_loopback_browser
  → 127.0.0.1 随机端口 + Bearer 认证
  → 插件宿主侧的官方 ego-browser CLI
  → 官方 Windows/Mac ego lite
```

loopback 负责 DSH 到宿主代理的通信，官方 CLI 与浏览器之间的原生 IPC 仍由官方实现完成。浏览器调用无需放宽 DSH shell 的权限；DSH 其他工具的权限规则保持原样。

</details>

本项目由社区维护，采用 [MIT 许可](LICENSE)。官方浏览器与 CLI 独立安装、独立更新；上游资源的来源和许可见 [UPSTREAM.json](UPSTREAM.json) 与 [THIRD_PARTY_LICENSE.txt](THIRD_PARTY_LICENSE.txt)。
