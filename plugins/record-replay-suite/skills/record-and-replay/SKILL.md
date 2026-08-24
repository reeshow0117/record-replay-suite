---
name: record-and-replay
description: 录制用户的实际操作——浏览器模式（Playwright 事件流 + trace）或桌面模式（键鼠事件 + 活动窗口 + 点击截图流），支持 macOS/Windows/Linux，单次最长 30 分钟，然后把这次演示转成可复用的 agent skill。当用户说"看我操作一遍""录一下这个流程""把我这套操作做成技能""帮我把这个手工活自动化"时使用。录制完成后应交给 recording-redact 做脱敏审查、recording-storyboard 做可视化复核。
license: MIT
---

# 演示录制引擎（浏览器 + 桌面）

把用户演示的一次操作变成可复用技能。两种模式，**能用浏览器模式就别用桌面模式**——浏览器模式抓到的是语义选择器，桌面模式只有坐标和 AX 描述，生成的技能稳定性差一个量级。

## 本机已就绪状态（实测，勿重复安装）

安装位置 `~/.workbuddy/skills/record-and-replay/`，依赖已装好：

| 项目 | 状态 |
|---|---|
| playwright npm 包 | 已装（node_modules 18MB） |
| 浏览器 | 本机有 `/Applications/Google Chrome.app`，recorder 走 `channel: 'chrome'`，**不需要下载 Chromium** |
| 桌面 Python 环境 | `.venv-desktop` 已建（Python 3.12 + pynput 1.8.2 / mss 10.2.0 / pillow 12.3.0 / pyobjc 12.2.2） |
| uv | `/opt/homebrew/bin/uv` |
| 自检 | 浏览器与桌面双自检均 PASS |
| macOS TCC 权限 | ⚠️ **未授予**（inputMonitoring=false, screenRecording=false）——桌面模式当前会录到空 |

Node 用绝对路径调用，避免 PATH 问题：

```
NODE=/Users/changruixiao/.workbuddy/binaries/node/versions/22.22.2/bin/node
SKILL=~/.workbuddy/skills/record-and-replay
```

已装好就不要再跑 `setup.mjs`。也**不需要**跑 `install.mjs`——那是软链到 `~/.claude`、`~/.codex`、`~/.config/opencode` 的，对 WorkBuddy 无意义。

## 模式选择

先问清楚工作流发生在哪里，再选模式，不要默认开桌面模式：

- 全程在网页里（内网系统、SaaS 后台、表单填报）→ **浏览器模式**
- 涉及原生应用（Excel、微信、财务客户端、CAD）→ **桌面模式**，且必须先解决权限
- 跨两者（从网页复制到本地 Excel）→ 可同时开，但先想清楚生成的技能要用什么执行层

## 浏览器模式

### 启动

必须传 `--name <slug>`，否则输出目录不可预知：

```bash
cd ~/.workbuddy/skills/record-and-replay
nohup $NODE scripts/recorder.mjs --minutes 30 --name <slug> [--url <起始网址>] \
  > ~/.agents/recordings/recorder.log 2>&1 &
```

有原生后台执行能力的话（Bash 的 `run_in_background`）直接用，比 nohup 干净。输出到 `~/.agents/recordings/<slug>/`。

trace 参数按需要给：默认 `light`（每个动作一份完整 DOM 快照，不连续截屏，CPU 低）；`--trace full` 加连续截图，只在用户明确要像素级证据时用；`--trace off` 完全关掉。

### 启动校验（只查一次，不要轮询）

启动后约 2-3 秒，确认 `~/.agents/recordings/<slug>/session.json` 存在且 `"status": "recording"`。日志里也会打一行 `{"status":"recording",...}`。

失败要读日志说实话，别嘴上说"已开始录制"：
- `recording_already_active`（退出码 2）→ 有别的录制占着锁，问用户是用那个还是先停掉
- `launch_failed` / 缺模块 → 环境有问题

### 校验通过后立刻结束回合

**不要 sleep、不要轮询、不要等**。告诉用户：
- 录制已开始，时限多少分钟
- 右下角有个悬浮控制窗，带计时器和 **暂停/继续**、**停止**、**丢弃**（点两次确认）按钮
- 暂停期间什么都不录，事件流和 trace 一起停
- 控制窗误关会自己重开；关掉主浏览器窗口也会结束会话
- **别用 Cmd+Q 退浏览器**，可能丢最后一分钟的 trace（其余靠 60 秒检查点保住）

环境特殊时可以启动时加 `--badge`，用页内角标代替悬浮窗。

### 暂停与停止

```bash
touch ~/.agents/recordings/<slug>/PAUSE    # 2 秒内暂停，删掉文件即继续
touch ~/.agents/recordings/<slug>/STOP     # 优雅停止，2 秒内收尾
```

用户要进敏感环节（输密码、看余额）时主动帮他暂停，这比事后脱敏可靠。

停止后读 `session.json`：
- `status: "recording"` → 还在录
- `"completed"` → 产物已定稿
- `"discarded"` → 用户按了丢弃，证据已删，**绝对不要**据此生成技能

`endReason` 取值：`user_stopped` / `user_discarded` / `browser_closed` / `stop_file` / `time_limit` / `signal` / `event_limit`。

### 读取证据

```bash
$NODE scripts/summarize.mjs ~/.agents/recordings/<slug>          # 紧凑时间线
$NODE scripts/summarize.mjs ~/.agents/recordings/<slug> --full   # 全量
npx playwright show-trace ~/.agents/recordings/<slug>/trace-*.zip  # DOM 级真相
```

**回复用户之前必须先看过事件**，再按需直接读 `events.jsonl` 抠细节。

## 事件流怎么读

`events.jsonl` 是主证据，每行一个事件 `{seq, t（相对毫秒）, kind, type, url, ...}`。`session.json` 只给时间和路径。trace chunk 是 DOM 级 ground truth，`traceChunks` 按顺序列出。

- `kind: "page"` — 导航、下载、弹窗、标签开关。**导航天然把工作流切成阶段**，用它来分步骤。
- `kind: "dom"` — 用户动作。`target.selectors` 给多个候选，生成回放代码时按这个优先级挑：`testId` > `role`（`{role, name}`）> `id` > `nameAttr` > `text` > `css`。**css 是最后手段**。
- `type: "input"` 已做防抖，每个字段一条，值是最终值（失焦/回车/change/提交时刷出）。密码、卡号、OTP 类字段（中英土耳其语名都覆盖）到达时已是 `***MASKED***` + `masked: true`。
- `selection` 和 `copy` 事件揭示用户在处理什么内容——用户说"这个""我刚选的那个"时，这里往往是唯一线索。像密钥的选中内容会被遮蔽。
- `paste` 只记长度和词数，不记内容。

### 敏感数据的真实边界（务必如实告知用户）

脱敏是启发式的，不是保证，而且**只作用于 `events.jsonl`**。

**trace chunk 完全没有脱敏**：DOM 快照里是原始输入值（包括在 JSONL 里已遮蔽的那些），截图会拍下屏幕上一切可见内容——已显形的 token、2FA 码、账户余额。

所以把整个 `~/.agents/recordings/<slug>/` 当敏感目录：只在本地看，不上传不提交，总结和生成的技能里**绝不引用字面密钥**，用占位符或泛化描述。录完建议交给 `recording-redact` 扫一遍。

## 桌面模式（macOS / Windows / Linux X11）

### 先解决 macOS 权限，否则录到空

```bash
$NODE scripts/desktop-record.mjs permissions
```

它会弹系统对话框并打开对应设置面板，返回 `permissions: {inputMonitoring, screenRecording, grantTo}`。

**`grantTo` 是关键**：TCC 授权绑定在承载 agent 的 `.app` bundle 上，**不是绑在 Python 上**。原样把 `grantTo` 转达给用户，然后告诉他**授权后必须重启那个 app**。别说"授权给你的终端"，多半是错的。

`start` 在检测到缺权限时会自动跑这套流程，`--no-permission-prompt` 可关掉。

### 引擎特性

单进程（CPU 0-3%）：键鼠事件流 + 活动窗口/标题变化 + 每次点击一张半分辨率 JPEG（最快 1/700ms）→ `desktop-events.jsonl` + `screens/`。

macOS 上每次点击还会带光标下元素的辅助功能描述（`kind: "target"` 行，用 `forSeq` 关联到点击），拿到的是 `AXButton "Save"` 这种语义目标，而不是一个裸坐标。截图和 AX 查询跑在工作线程——**绝不能放进输入回调**，在 macOS 的 CGEventTap 线程里阻塞会让事件 tap 被静默禁用，录制中途无声无息地断掉。

这是刻意对齐 Codex 的设计：只录事件/上下文流，**不录视频**。别试图加连续录屏，原始帧管线能把机器压垮。

### 流程

```bash
$NODE scripts/desktop-record.mjs start <slug> [分钟]   # 后台由脚本自己处理
$NODE scripts/desktop-record.mjs status <slug>
$NODE scripts/desktop-record.mjs pause <slug>
$NODE scripts/desktop-record.mjs resume <slug>
$NODE scripts/desktop-record.mjs stop <slug>
~/.workbuddy/skills/record-and-replay/.venv-desktop/bin/python scripts/desktop-summarize.py <录制目录>
```

1. `start` 只在采集真正就绪后才返回（READY 握手），打印 `{"status":"recording",...}`。遇到 `recording_already_active` / `start_failed` 要报真实原因。**输出里带 `warning` 说明采集在跑但产不出有用东西**——先把 warning 和 `grantTo` 转达清楚，再让用户开始操作。
2. 约 10 秒后校验一次 `status`：用户明明在操作但 `actionEvents` 还是 0，就是权限没给，报 `warning`/`grantTo`。然后同浏览器模式一样结束回合，别轮询。
3. 暂停是分段式的（挂起进程会悄悄杀死 macOS 事件 tap），`pause` 关闭当前段、`resume` 开新段，summarizer 会按顺序合并并标出暂停点。
4. `stop` 在所有平台都是无信号的（监听 STOP 文件优雅收尾），到时限也自动停，从暂停态也能停。输出里 `cleanStop: false` 表示用了兜底 kill。
5. summarize 产出 markdown 时间线：按窗口标题分节、打字已合并、点击带语义目标和截图引用。再挑关键时刻的几张 JPEG 看画面。

### 桌面模式的硬限制

- **完全没有脱敏**：每个按键、每张截图都是原始的。`desktop-events.jsonl` 和 `screens/` 视为全敏感，绝不引用字面密钥。录完**务必**跑 `recording-redact`。
- 桌面证据本质弱于浏览器选择器。优先用捕获到的 AX 目标（`role` + `title`/`description`/`value`），坐标只在完全没有目标时兜底。生成回放技能时映射到 `computer-use` 类的语义工具（辅助功能树查找 + 点击/输入）。
- 同时只能有一个桌面录制（锁文件 `~/.agents/recordings/.desktop-lock`）。浏览器和桌面并行只在工作流真的横跨两者时才做。
- 同 slug 重启会把上一轮的分段和 `screens/` 归档为 `.bak`，旧证据不会串进新时间线。

## 取消判定：看内容，不看 endReason

不管 `endReason` 是什么，如果录制里几乎没有 `kind: "dom"` 事件（桌面模式看 `actionEvents`），就当作用户取消了。确认一声，**不要生成也不要更新技能**。

## 由录制生成技能

生成前先读 `skill-creator`（如果环境里有）。要产出真正可被发现的技能（一个含 `SKILL.md` 的目录），不是一份 Markdown 说明书，而且**报告完成前先做完校验**。

核心原则：

- 把录制当作**用户意图的证据**，不是逐像素复刻的脚本。如果有连接器 / API / CLI / MCP 工具能在语义上达成同一结果（建日程、开 PR、发消息），**优先用它**，别做 UI 自动化。
- 确实需要 UI 回放时，基于 `scripts/replay-template.mjs` 生成：语义定位器（`getByTestId` > `getByRole` > `getByLabel` > `getByText`）、每个关键动作后加一步验证、密钥从环境变量读。**除非事件流实在没有更好的目标，不要用裸坐标。**
- 录制器的持久化 profile（`~/.agents/recordings/.browser-profile`）会跨会话保住登录，所以生成的技能通常不需要登录步骤。**安全提醒**：那个目录里是活的已认证会话材料（cookie / localStorage；Playwright 用 mock keychain 启动 Chrome，所以按明文凭据对待）。绝不提交、分享或未加密备份——并且要意识到任何复用它的回放技能都是**带着用户的登录态在跑**。在不可信或高敏感站点录制时，用一次性 profile（`--out` 配临时 profile）或事后清空。
- 会变的参数化（日期、金额、人名），不变的写死。在生成的 SKILL.md 里明确写清工作流目的和验证标准。

录制太薄或太模糊时**不要猜**。说清楚哪里不明确，问用户补齐。

反过来，如果录制里信息足够识别出一个可复用工作流，**默认就去创建或改进技能**——哪怕用户没明说。不要只交一份总结或回放计划就停下。

## 与套件内其他能力的衔接

| 时机 | 调用 |
|---|---|
| 录完，生成技能之前 | `recording-redact` — 扫残留敏感信息，出风险报告 |
| 需要看画面全貌 / 给人复核 | `recording-storyboard` — 生成单文件离线 HTML 故事板 |
| 录制攒多了 / 要清理 | `recording-vault` — 列表、体积、敏感分级、安全删除 |

## 文件清单

| 文件 | 用途 |
|---|---|
| `scripts/recorder.mjs` | 浏览器录制器。`--self-test` 跑无头端到端自检（用一次性 profile）。 |
| `scripts/summarize.mjs` | `events.jsonl` → 紧凑 markdown 时间线（`--full` 出全量）。 |
| `scripts/replay-template.mjs` | 生成浏览器回放脚本的骨架。 |
| `scripts/desktop-record.mjs` | 桌面录制驱动：`start/pause/resume/stop/status <slug>`、`permissions`，跨平台。 |
| `scripts/desktop-lite-recorder.py` | 桌面引擎：事件/窗口/点击截图/AX 目标流（CPU 0-3%）。 |
| `scripts/desktop-permissions.py` | macOS 权限预检；`--request` 弹系统对话框 + 设置面板。 |
| `scripts/desktop-selftest.py` | 桌面引擎端到端自检（伪造 pynput，无需权限）。 |
| `scripts/desktop-summarize.py` | `desktop-events.jsonl` → markdown 时间线（合并分段、关联 AX 目标）。 |
| `bench/` | 两个录制器的性能测试脚本。 |
| `setup.mjs` / `install.mjs` | 跨平台初始化 / 软链到各 agent 目录（**本机已初始化完毕，无需再跑**）。 |

上游：[ugarchance/record-and-replay-skill](https://github.com/ugarchance/record-and-replay-skill)（MIT）。
