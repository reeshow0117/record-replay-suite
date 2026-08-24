---
name: recording-vault
description: 管理 record-and-replay 的录制资产库，列出所有录制及其体积、动作数、敏感等级和可用性，识别空录/已丢弃/过期录制，支持归档、删除 trace、安全清理。当用户问"我录过哪些""录制占了多少空间""哪些录制能删了""清理一下录制"时使用。
license: MIT
---

# 录制资产库管理

上游引擎只管录，不管录完之后的事。一个 30 分钟浏览器录制几十 MB，桌面模式的 `screens/` 能堆到几百 MB，攒几周就没人知道 `~/.agents/recordings/` 里躺着什么了——而里面每一个目录都可能含未脱敏的凭据。

## 用法

```bash
NODE=/Users/changruixiao/.workbuddy/binaries/node/versions/22.22.2/bin/node
VAULT=~/.workbuddy/plugins/marketplaces/local-suites/plugins/record-replay-suite/skills/recording-vault/scripts/vault.mjs

$NODE "$VAULT" list                      # 总览表：体积/动作数/敏感等级/可用性
$NODE "$VAULT" list --sort size           # 按体积排（找谁占空间）
$NODE "$VAULT" show <slug>                # 单个录制详情
$NODE "$VAULT" stale --days 30            # 30 天未更新的录制（只读列表）
$NODE "$VAULT" prune-trace <slug>         # 只删 trace-*.zip，保留事件流
$NODE "$VAULT" archive <slug>             # 打包 tar.gz 到 ~/.agents/recordings-archive/
$NODE "$VAULT" purge <slug>               # 预览删除影响（不加 --yes 不会删）
$NODE "$VAULT" purge <slug> --yes         # 确认删除（走系统废纸篓）
```

加 `--json` 拿结构化输出。

## 可用性判定：看内容，不看 endReason

这是和上游一致的原则。`list` 里的「可用」列这样算：

| 判定 | 条件 |
|---|---|
| 不可用 | `status: discarded`（用户按了丢弃，**禁止据此生成技能**） |
| 不可用 | 有效动作数 < 3（不管 endReason 是什么，按内容视为取消/空录） |
| 进行中 | `status: recording` |
| 可用 | 其余 |

有效动作数 = 浏览器 `kind: "dom"` 事件数 + 桌面事件行数。

## 敏感等级怎么定

| 等级 | 触发条件 |
|---|---|
| 高敏感 | 存在桌面事件流（零脱敏）**或** trace 分片（未脱敏）**或** 截图（未脱敏） |
| 中敏感 | 只有 `events.jsonl`（启发式脱敏，有漏网可能） |
| 低 | 没有事件证据（通常是已丢弃的空壳） |

`list` 会单列一节「高敏感录制」并说明具体是哪类资产。看到高敏感项，先跑 `recording-redact` 审查再决定去留。

## 全局资产提醒

`list` 末尾会报告 `~/.agents/recordings/` 下的全局项：

- **`.browser-profile`** — 活的登录态（cookie + localStorage）。Playwright 用 mock keychain 启动 Chrome，所以等同明文凭据。任何复用它的回放技能都**带着用户的登录态在跑**。绝不可提交、分享或未加密备份。
- **`.lock` / `.desktop-lock`** — 录制锁。如果没有录制在跑但锁还在，就是残留锁，会让下次启动报 `recording_already_active`。

## 清理决策

按这个顺序，从最安全到最激进：

1. **`prune-trace`** — 删掉未脱敏的 trace，保留事件流。技能已经生成完、不需要人工看 DOM 快照时，这是性价比最高的一步（trace 通常占录制体积的大头）。
2. **`archive`** — 打包成 tar.gz 存到归档目录，原目录保留待手动确认。注意**归档包同样含未脱敏内容**，别放进云同步目录。
3. **`purge`** — 删除整个录制。默认走系统废纸篓（macOS 用 Finder，Linux 用 `gio trash`）；不加 `--yes` 只打印影响预览不动手。

## 破坏性操作的规矩

- `purge` 和 `archive` 前**先把影响预览给用户看，拿到明确确认再执行**。不要在同一轮里自作主张删除。
- 不加 `--yes` 的 `purge` 是安全的——只打印目录、体积、文件数、动作数，不删任何东西。用它给用户看清楚要删什么。
- `prune-trace` 会直接删（trace 可从事件流侧重建价值有限），但只碰 `trace-*.zip`，不动 `events.jsonl` 和 `screens/`。
- 废纸篓不可用时**不会**退化成 `rm -rf`，而是打印命令让用户自己决定。

## 和套件其他能力的配合

```
list 发现高敏感项  →  recording-redact 审查  →  确认后 prune-trace / purge
list 发现不可用项  →  直接 purge（丢弃的、空录的没有保留价值）
要给人看录制内容  →  recording-storyboard 生成离线 HTML
```
