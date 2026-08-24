---
name: record-replay-suite
description: 演示录制与技能沉淀套件的路由入口。当用户想把一次人工操作演示固化成可复用技能（"看我做一遍""录一下这个流程""把这个手工活自动化"），或需要管理/审查/可视化已有录制时，从这里进入并按闭环调度四个子能力。
license: MIT
---

# 演示录制与技能沉淀套件

把「一次人工演示」变成「一个可复用技能」。底座是 [ugarchance/record-and-replay](https://github.com/ugarchance/record-and-replay-skill)（MIT）的录制引擎，套件在它之上补齐了脱敏、资产管理、可视化三块——这三块原引擎完全没有，而在企业场景（内网系统、含登录态、敏感数据）里恰恰是必需的。

## 四个能力与调度时机

| Skill | 职责 | 什么时候用 |
|---|---|---|
| `record-and-replay` | 录制引擎（浏览器 / 桌面） | 用户要演示流程时 |
| `recording-redact` | 敏感信息审查与脱敏 | 录完，**生成技能之前** |
| `recording-storyboard` | 单文件离线 HTML 故事板 | 要看画面 / 给人复核 / 确认选择器 |
| `recording-vault` | 录制资产库管理 | 录制攒多了、要清理、要查占用 |

## 标准闭环

```
① 录制         record-and-replay：选模式 → 启动 → 校验一次 → 结束回合（不轮询）
      ↓
② 判定可用     有效动作 < 3 或 status=discarded → 停，不生成技能
      ↓
③ 脱敏审查     recording-redact：只读扫描 → 报告给用户 → 确认后处理
      ↓
④ 可视复核     recording-storyboard：生成故事板，确认每步用哪个选择器
      ↓
⑤ 生成技能     优先用连接器/API/CLI 达成同一结果；确需 UI 才写 Playwright 回放
      ↓
⑥ 归档清理     recording-vault：prune-trace / archive / purge
```

第③步不能跳。桌面模式录制**每个按键都是明文**，浏览器 trace **完全不脱敏**——直接拿去生成技能很容易把凭据写进产物。

## 通用路径

```bash
NODE=/Users/changruixiao/.workbuddy/binaries/node/versions/22.22.2/bin/node
SUITE=~/.workbuddy/plugins/marketplaces/local-suites/plugins/record-replay-suite/skills
ENGINE=~/.workbuddy/skills/record-and-replay      # 依赖装在这里，脚本从这里跑

# 录制（浏览器）
cd $ENGINE && nohup $NODE scripts/recorder.mjs --minutes 30 --name <slug> > ~/.agents/recordings/recorder.log 2>&1 &
# 录制（桌面）
cd $ENGINE && $NODE scripts/desktop-record.mjs start <slug> 30

# 审查 / 故事板 / 资产库
$NODE $SUITE/recording-redact/scripts/redact-scan.mjs   ~/.agents/recordings/<slug>
$NODE $SUITE/recording-storyboard/scripts/storyboard.mjs ~/.agents/recordings/<slug>
$NODE $SUITE/recording-vault/scripts/vault.mjs list
```

录制引擎的依赖（playwright、`.venv-desktop`）装在 `~/.workbuddy/skills/record-and-replay/`，**录制脚本要从那个目录跑**。套件里的三个新工具是纯 Node 标准库，任意目录都能跑。

## 本机环境（已就绪，勿重复安装）

| 项 | 状态 |
|---|---|
| playwright | 已装；本机有 Chrome，走 `channel: 'chrome'`，无需 Chromium |
| `.venv-desktop` | 已建（Python 3.12 + pynput/mss/pillow/pyobjc） |
| 双自检 | 均 PASS |
| macOS TCC 权限 | ⚠️ **未授予** — 桌面模式当前录不到东西，需 `$NODE scripts/desktop-record.mjs permissions`，注意 `grantTo` 指向承载 agent 的 .app 且授权后要重启它 |

## 贯穿全套件的三条硬规矩

**1. 取消看内容，不看 endReason。** 有效动作太少就当用户取消了，确认一声，不生成也不更新技能。

**2. 录制目录全程视为敏感。** 只在本地看，不上传不提交。生成的技能里绝不出现字面密钥，一律环境变量或占位符。`.browser-profile` 里是活的登录态，任何复用它的回放技能都带着用户登录态在跑。

**3. 破坏性操作先给预览、后拿确认。** `purge`、`--strip-trace`、`--strip-screens`、`--apply` 都不要在同一轮里自作主张执行。

## 一条经验

**事前暂停 > 事后脱敏。** 用户要输密码、看余额、开财务系统时，主动 `touch <outDir>/PAUSE` 跳过这段，比录完再去擦干净可靠得多——尤其桌面模式的截图根本擦不掉。
