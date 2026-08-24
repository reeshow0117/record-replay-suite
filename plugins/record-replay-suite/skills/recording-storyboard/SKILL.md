---
name: recording-storyboard
description: 把 record-and-replay 的录制转成单文件离线 HTML 故事板，内嵌点击截图、按阶段拆分的动作时间线、每步的选择器候选与质量分级。当用户想直观看录制内容、需要给别人复核演示流程、或在生成技能前要确认每步该用哪个选择器时使用。产物零依赖可双击打开。
license: MIT
---

# 录制故事板

上游 `summarize.mjs` 只出 markdown 时间线：看不到画面，也看不出每步有哪些选择器候选可用。而生成技能时恰恰要在「这一步点了什么」和「用哪个选择器最稳」之间来回对照——纯文本很吃力。

故事板把两者放在一起：截图、动作、选择器候选（带质量分级）在同一屏。

## 用法

```bash
NODE=/Users/changruixiao/.workbuddy/binaries/node/versions/22.22.2/bin/node
SB=~/.workbuddy/plugins/marketplaces/local-suites/plugins/record-replay-suite/skills/recording-storyboard/scripts/storyboard.mjs

$NODE "$SB" ~/.agents/recordings/<slug>
# → 默认写入 <录制目录>/storyboard-<slug>.html

$NODE "$SB" ~/.agents/recordings/<slug> -o ~/Desktop/流程复核.html
$NODE "$SB" ~/.agents/recordings/<slug> --max-shots 15   # 限制内嵌截图数（默认 40）
$NODE "$SB" ~/.agents/recordings/<slug> --no-shots        # 完全不内嵌截图，产物最小
```

脚本返回 JSON 摘要：产物路径、体积、模式、可用性、阶段数、内嵌截图数、**自动遮蔽的敏感值处数**、警告数。

生成后用 `present_files` 展示给用户。

## 产物特性

- **单文件、零外部依赖**：截图 base64 内嵌，CSS 内联，交互是几行原生 JS（点图放大、Esc 关闭）。双击即开，可离线归档、可直接发给同事。
- **浅色 SaaS 风格**：主色 `#185FA5`，浅灰底 + 白卡片，无 emoji、无渐变。
- 截图单张超过 1.5MB 自动跳过，避免产物膨胀到打不开。

## 内容组织

**浏览器模式**按导航切阶段——这跟上游的判断一致：导航天然把工作流分段。每步显示时间、动作类型、元素标签、输入值，以及**全部选择器候选按优先级排列**：

| 标记 | 选择器 | 含义 |
|---|---|---|
| 绿色 | `testId`、`role+name` | 首选，语义稳定，生成回放代码优先用 |
| 灰色 | `id`、`name`、`text` | 次选，可用但可能变 |
| 红色 | `css` | 最后手段，页面改版即失效 |

第一个候选会打「首选」徽章——直接照它写回放代码。

**桌面模式**按活动窗口切段，每次点击显示：AX 语义目标（`AXCell "B3 交付评分"`）、坐标、以及那一刻的截图。**没有 AX 目标的点击会明确标注「无语义目标，回放稳定性差」**——这是判断该不该用桌面回放的关键信号。

连续按键会合并成一条输入，不会一个字符一行。暂停/继续标记保留在时间线上。

## 内置的敏感值遮蔽

故事板可能被分享，所以它**自带一层遮蔽**，不依赖上游：AWS/腾讯云/阿里云密钥、GitHub Token、`sk-` 密钥、Slack Token、JWT、Bearer、私钥块、身份证、银行卡、手机号、数据库连接串、URL 内嵌凭据——命中的显示为 `[已遮蔽]`，JSON 摘要里报告遮蔽处数。

**但这只覆盖文字。内嵌截图是原始像素，遮蔽不了。** 故事板顶部会挂警告条列出所有风险项（桌面流零脱敏、trace 未脱敏、截图无法脱敏等）。

要给外部人看，先跑 `recording-redact` 审查，或者用 `--no-shots` 生成纯文字版。

## 可用性判定

顶部指标卡直接给「可用 / 不可用」结论，规则同 `recording-vault`：`status: discarded` 或有效动作 < 3 判为不可用，并在警告条里说明原因。**不可用的录制不要拿去生成技能。**

## 典型用法

```
录完 → recording-redact 审查 → recording-storyboard 生成故事板
     → 看故事板确认每步选择器 → 写 SKILL.md + 回放脚本
```

给人复核时，故事板比 markdown 时间线有效得多——对方能直接看到「哦这一步是点了这个按钮」。
