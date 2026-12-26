# Avatar

SoulMate 的 **Web / 桌面虚拟形象**内核：用 [Live2D Cubism](https://www.live2d.com/) Web SDK 在页面里渲染 Live2D 模型，同时暴露一套 HTTP + SSE 控制 API，供 SoulMate 等编排层驱动「探出头 → 进入界面 → 说话/做动作 → 告别 → 走出」。

内核（Node.js）只做状态机、命令队列和把指令通过 SSE 交给浏览器；**不播放音频、不渲染画面**。浏览器页面负责加载模型、播放 WAV、嘴巴开合（口型同步）、显示气泡和执行表情/动作。

## 快速开始

需要 Node.js 20+（本地用 Node 24 验证）和 pnpm。

```powershell
pnpm install
pnpm build            # 生成 dist/（仓库内已提交当前构建产物）
pnpm start            # 等价于 node src/server.js，默认 127.0.0.1:50030
```

打开 <http://127.0.0.1:50030> 查看独立页面（带调试面板）；`?embed=1` 可用于需要透明内嵌的第三方页面，SoulMate 面板本身不再嵌入 Avatar。

开发模式 `pnpm dev` 会启动 Vite（5173），并把 `/api` 代理到 50030 的内核。

常用参数 / 环境变量：`--host`、`--port`（或 `AVATAR_HOST` / `AVATAR_PORT`，默认 `127.0.0.1:50030`）、`--config`（或 `AVATAR_CONFIG`，默认仓库根 `avatar.config.json`）。

## 桌面悬浮窗（Windows）

安装桌面依赖建议使用 Node.js 22.12+ 和 pnpm。Web 服务仍可独立运行，不需要 Electron。

```powershell
pnpm install
pnpm desktop:install   # 首次或升级 Electron 后下载运行时
pnpm desktop           # 同时启动内核与桌面窗口，替代 pnpm start
```

已有内核占用端口时，不要再运行 `pnpm desktop`。直接在 SoulMate 的「模块管理 → Avatar → 形象显示模式」选择 **桌面悬浮窗** 或 **Web 网页**。更新代码后需重启旧版内核及 SoulMate，并刷新已打开的旧页面。窗口默认置顶、不抢焦点、鼠标完全穿透。右键系统托盘的 A 图标，勾选「允许拖动」即可移动窗口，移动后取消勾选恢复穿透；位置按服务端口记忆。可从托盘移回右下角或退出桌面模式，退出窗口不停止 Node 服务。

桌面端使用同一套 WebGL 渲染、动作和音频逻辑。模型就绪后才切换，已连接的网页会暂停渲染并隐藏形象，切回 Web 时恢复。若没有已打开的网页，SoulMate 会请求系统浏览器打开。正在执行指令时请等待完成再切换。若依赖缺失或模型加载失败，原网页仍可用。

## 配置

`avatar.config.json` 在服务启动时读取一次（`/api/config` 返回同一份数据；浏览器端动态读取）：

| 字段 | 作用 |
| --- | --- |
| `name` / `title` | 模型名与展示标题 |
| `model.url` | 模型 `model3.json` 地址（默认 `/models/Haru/Haru.model3.json`） |
| `defaultExpression` / `idleMotionGroup` | 默认表情 / 待机动作组 |
| `actions` | 对外暴露的动作能力：`name`、`type`（`expression`/`motion`）、`target`（模型内名称或动作组）、`index`、`description` |
| `enter` | 探出头/进入动画参数：`peekMs`、`enterMs`、`peekShift`（0.2–0.95）、`peekClipBottom`（0–90，裁切后只露上半部分的百分比） |
| `leave` | 离场：`action`（告别动作名，默认 `bye`）、`slideMs` |
| `speech` | `bubble`（是否显示对话气泡） |

内置 Haru 模型示例动作：表情 `smile/sad/angry/surprised/shy/neutral`（对应 Haru 的 `F05/F08/F03/F06/F07/F01`），动作 `wave/nod/bow/bye`（`TapBody` 0–3）。要更换模型，把模型文件放进 `public/models/`，更新 `avatar.config.json` 后执行 `pnpm build`（或直接放进 `dist/models/` 并重启内核）。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查；`ready_clients` 只统计当前模式可用的显示端，另有 `display_mode`、`web_ready`（数量）、`desktop_ready`（布尔值）、`phase`、`visible` |
| POST | `/api/display` | 本机回环控制端专用，要求 `X-Avatar-Control: 1` 且无 Origin；请求 `{"mode":"web"}` 或 `{"mode":"desktop"}`，返回显示模式和就绪状态。忙碌时返回 409 |
| GET | `/api/state` | 展示状态、主客户端、队列/在途命令数量、`capabilities` 和待发命令 |
| GET | `/api/capabilities` | 供编排层构建提示词的模型/动作能力（`actions`、`defaultExpression`、`speechBubble`） |
| GET | `/api/config` | 当前配置 |
| GET | `/api/stream?client=<id>` | SSE；事件 `hello`（连接）、`command`（下发指令）、`state`（状态变化），每 15 秒心跳 |
| POST | `/api/command` | 入队一条指令；`?wait=1&timeout=<ms>` 时等到浏览器 `ack` 或超时 |
| POST | `/api/ready` | 渲染页模型加载完成并声明可接收指令：`{client, mode: "embed"|"standalone"|"desktop", phase, visible}` |
| POST | `/api/report` | 渲染页报告相位/可见性变化 |
| POST | `/api/ack` | 渲染页确认指令完成/失败：`{client, id, ok, error, phase, visible}` |
| GET | `/api/audio/<id>.wav` | 取出随 `speak` 指令上传的 WAV 音频 |

指令体（`POST /api/command`）：

| `type` | 字段 | 说明 | 队列 TTL |
| --- | --- | --- | --- |
| `enter` | `force` | 从侧边探出头并进入界面；`force` 会重置状态，让新开页面也重播入场动画 | 持久（直到有渲染页就绪） |
| `speak` | `text`、`audio`（base64 WAV）、`muted`、`actions` | 播放音频或展示文本；`actions` 在说话时触发表情/动作 | 30 秒 |
| `leave` | `text`、`audio`、`muted`、`actions` | 告别：播放下发音频/文本（气泡）、触发告别动作，然后滑出并隐藏 | 60 秒 |
| `action` | `name`、`actions` | 立即执行一个配置里的动作 | 10 秒 |
| `stop` | `reason` | 停止当前播报/动作，回到 idle/hidden | 5 秒 |
| `ping` | — | 探活 | 5 秒 |

`wait=1` 的响应形如 `{ok, id, status: "completed"|"failed"|"expired"|"timeout"}`。没有就绪的渲染页时指令会留在队列中（超过 TTL 才过期）；渲染页中途断开时，最多重新投递 3 次。

## 浏览器渲染页

页面的展示相位：`hidden` → `peeking`（探出头）→ `entering`（进入界面）→ `idle` / `speaking` → `leaving`（告别+走出）→ `hidden`。

- `enter` 先向右偏移并裁切底部（只露出探出的上半部分），再滑入并展开完整形象。
- `speak` 播放 WAV（`muted: true` 时静音，仅用来驱动口型），期间按音频 RMS 驱动 Live2D 口型，同时执行随指令附带的表情/动作；`speech.bubble` 为真时显示气泡字幕。
- `leave` 在说话阶段先执行告别动作并播放告别文本，再滑出页面并置为 `hidden`。
- `?embed=1` 时页面透明、无调试面板、点击穿透，供外部页面内嵌；默认是独立模式，右下角有调试按钮（探出头 / 挥手 / 退场）。SoulMate 面板不再使用内嵌模式。
- 桌面模式只向受管桌面窗口发送指令；Web 模式有多个渲染页时优先选用 `embed` 页面。

## 与 SoulMate 集成

SoulMate 的 `avatar` 模块默认指向 `http://127.0.0.1:50030`：

- SoulMate 面板不内嵌 Avatar；保存的 `modules.avatar.display_mode` 默认为 `web`。`--open` 启动时按偏好打开网页或桌面窗口。没有就绪显示端时按原有语音策略回退。
- 启用启动欢迎语与形象动作时，SoulMate 调用 `/api/display` 并附带 `standby: true`，让空闲显示端隐藏待命、不自动入场。新建显示端通过 `?standby=1` 在屏幕外加载并报告就绪。欢迎语首段合成后，SoulMate 下发非强制 `enter`，等待入场确认后再发送 `speak`；手动切换显示模式时仍正常显示。
- 退出服务时，若独立渲染页已就绪，SoulMate 下发 `leave`，等待告别与走出动画确认（`ack`）后才继续关闭。
- 对话时 SoulMate 把 `/api/capabilities` 里的动作列表和 TTS 音色传给 Animus；Animus 回复中的 `<avatar>` 控制块会被剥离并解析成 `speech`（含可选 `voice`/`speed`）与 `actions`，再随 `speak` 指令调用这里的 `/api/command`。

模型与内核源码目录：

```text
src/kernel.js          # 状态机、命令队列、SSE 分发、音频缓存
src/server.js          # HTTP API + 静态文件服务
src/config.js          # 配置加载
src/client/            # Live2D 渲染页（TypeScript + Vite）
  avatar-app.ts        # 相位动画、指令执行、口型/气泡/表情驱动
  live2d/             # Live2D 适配层（基于 Cubism Web Framework）
public/                # 模型、Cubism Core、着色器、框架源码
dist/                  # pnpm build 产物（已提交，方便直接 pnpm start）
test/                  # node --test
third_party/live2d/    # Live2D 各组件的许可证文本
```

## 测试

```powershell
pnpm test             # node --test，包含桌面切换、失败回退与控制接口测试
```

覆盖指令校验与排队、离线重投递、`enter` 的 `force`、WAV 校验、HTTP 接口、SSE 下发与 `wait` 确认、音频存取。

## 许可

本仓库自有代码以 MIT 发布，见 [LICENSE](LICENSE)。**但下列第三方组件不适用 MIT**：

- Live2D Cubism Core（`public/core/live2dcubismcore.min.js`）适用 [Live2D Proprietary Software License](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html)；
- Cubism Web Framework 源码（`src/client/live2d/framework/`）属于 Live2D Cubism Components，适用 Live2D Open Software License / Cubism SDK Release License。
- 示例模型 Haru（`public/models/Haru/`）是 Live2D 官方原创角色样本，适用 [Live2D Free Material License Agreement](https://www.live2d.com/eula/live2d-free-material-license-agreement_en.html) 与 [Terms of Use for Live2D Cubism Sample Data](https://www.live2d.com/en/learn/sample/model-terms/)；个人用户及年营收低于 1000 万日元的小规模事业者可免费商用，更大规模企业需另行确认许可。使用时应保留 Live2D 的样本数据版权声明。

相关许可证原文放在 `third_party/live2d/`。商业使用前请自行确认 Live2D 的许可条款。
