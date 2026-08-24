---
name: recording-redact
description: 审查 record-and-replay 录制目录里的敏感信息残留，检测密钥、令牌、身份证、银行卡、手机号、数据库连接串等，输出分级风险报告，并可改写事件流或删除无法脱敏的 trace 与截图。当用户录制完演示准备生成技能时、要分享或提交录制产物前、或问"这个录制里有没有敏感信息"时使用。
license: MIT
---

# 录制脱敏审查

上游录制引擎的脱敏是**启发式的，而且只作用于 `events.jsonl`**。这个 skill 补的就是它漏掉的部分。

## 为什么必须做这一步

| 证据类型 | 上游脱敏情况 | 实际风险 |
|---|---|---|
| `events.jsonl` | 只按字段名词表遮蔽 | 字段名不在词表里（如 `note`、`remark`、自定义 input）就原样落盘 |
| `desktop-events.jsonl` | **完全没有** | 每个按键都是明文，包括在终端里敲的 token、密码 |
| `trace-*.zip` | **完全没有** | DOM 快照含原始输入值（包括 JSONL 里已遮蔽的那些）；截图拍下屏幕一切可见内容 |
| `screens/*.jpg` | **完全没有** | 点击瞬间原始像素，已显形的 token、2FA 码、账户余额 |
| `.browser-profile` | 不适用 | 活的登录 cookie + localStorage，等同明文凭据 |

所以「events.jsonl 里看到 `***MASKED***`」**不代表这次录制安全**。

## 用法

```bash
NODE=/Users/changruixiao/.workbuddy/binaries/node/versions/22.22.2/bin/node
SCAN=~/.workbuddy/plugins/marketplaces/local-suites/plugins/record-replay-suite/skills/recording-redact/scripts/redact-scan.mjs

# 1. 只读扫描（默认，不动任何文件）—— 先跑这个
$NODE "$SCAN" ~/.agents/recordings/<slug>

# 2. 需要结构化结果时
$NODE "$SCAN" ~/.agents/recordings/<slug> --json

# 3. 确认后再处理
$NODE "$SCAN" ~/.agents/recordings/<slug> --apply          # 改写事件流命中值 → ***REDACTED***
$NODE "$SCAN" ~/.agents/recordings/<slug> --strip-trace    # 删除未脱敏的 trace-*.zip
$NODE "$SCAN" ~/.agents/recordings/<slug> --strip-screens  # 删除 screens/ 原始截图
```

**先扫描、报告给用户、拿到确认再改**。不要在同一轮里直接带 `--apply` 跑——那是破坏性操作，且 `--strip-*` 删掉的证据无法恢复。

`--apply` 会先把原文件备份成 `<name>.preredact.bak` 才改写。改写只替换命中的敏感值，JSON 结构、选择器、时序这些生成技能真正需要的信息全部保留。

## 判定与退出码

| 判定 | 含义 | 退出码 |
|---|---|---|
| `BLOCK` | 有高危残留，**生成技能前必须处理** | 3 |
| `REVIEW` | 有疑似敏感内容，需人工确认 | 0 |
| `CLEAN` | 未匹配到已知模式 | 0 |

**`CLEAN` 不等于安全**——它只说明没匹配到规则库里的模式。自定义格式的内部工号、合同金额、客户名单这些正则抓不到。高敏感场景要人工看一遍 summarize 时间线。

## 检测规则覆盖

**高危**（确定是凭据或身份信息）：AWS Access Key、腾讯云 SecretId、阿里云 AccessKey、GitHub Token、OpenAI 风格密钥（`sk-`）、Slack Token、JWT、私钥块、Bearer 令牌、身份证号（含校验位格式）、银行卡号、数据库连接串（含口令）、URL 内嵌凭据。

**疑似**（需人工判断）：手机号、邮箱地址、密钥类键值赋值（`password=`/`token:`/`密钥：` 等，中英文都覆盖）、验证码/OTP。

**结构性风险**（不需要匹配就成立）：桌面事件流零脱敏、trace 未脱敏、原始截图存在、持久化登录 profile 存在。

规则在 `scripts/redact-scan.mjs` 的 `RULES` 数组里，按需增补。注意**中文关键词不能用 `\b`**——`\b` 只在 ASCII 词边界生效，写 `\b验证码\b` 会永远不匹配（这是实测踩过的坑）。

## 报告本身不泄露

命中值在报告里只显示头尾 + 长度（`sk-ab***nop（长度 31）`），中间打码。可以放心把报告贴给用户或写进总结。

## 处理决策建议

- **要把录制转成技能** → 至少跑 `--apply`；trace 如果不用于人工复核就 `--strip-trace`
- **要分享 / 提交 / 上传录制** → 三个开关都跑，且再人工确认一遍
- **只是自己本地看一眼** → 只读扫描知道风险在哪就行，不必删
- **桌面模式录了敏感操作** → 直接建议重录，录制时用 `pause` 跳过敏感环节，比事后脱敏可靠得多

最后一条最重要：**事前暂停 > 事后脱敏**。下次录制遇到输密码、看余额这类环节，主动 `touch <outDir>/PAUSE`。

## 硬约束

生成的技能里**绝不可出现字面密钥**，一律用环境变量或占位符。总结、报告、对话里也不要复述真实凭据值。
