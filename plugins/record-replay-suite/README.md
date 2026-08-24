# record-replay-suite

演示录制与技能沉淀套件。把「一次人工演示」变成「一个可复用技能」。

底座是 [ugarchance/record-and-replay](https://github.com/ugarchance/record-and-replay-skill)（MIT）的录制引擎，套件在它之上补齐了三块原引擎完全没有、而企业场景里必需的能力。

## 补齐了什么

原引擎解决了「录」，但录完到产出技能之间还有几个真实缺口：

| 缺口 | 原引擎现状 | 套件补的能力 |
|---|---|---|
| 录完不知道有没有泄密 | 桌面模式**零脱敏**、trace **完全不脱敏**、截图无法脱敏 | `recording-redact` — 12 类敏感模式扫描 + 分级报告 + 可选改写/清理 |
| 只有 markdown 时间线，看不到画面 | `summarize` 输出纯文本，选择器候选要自己去翻 JSONL | `recording-storyboard` — 单文件离线 HTML，截图内嵌 + 选择器质量分级 |
| 录制攒多了没人管 | 没有任何列表/统计/清理能力 | `recording-vault` — 体积/动作数/敏感等级/可用性总览 + 归档 + 安全删除 |

## 四个能力

| Skill | 职责 |
|---|---|
| `record-and-replay` | 录制引擎（浏览器 Playwright / 桌面事件流），来自上游，SKILL.md 已汉化并补本机实测参数 |
| `recording-redact` | 敏感信息审查与脱敏 |
| `recording-storyboard` | 单文件离线 HTML 故事板 |
| `recording-vault` | 录制资产库管理 |

## 标准闭环

```
① 录制 → ② 判定可用性 → ③ 脱敏审查 → ④ 可视复核 → ⑤ 生成技能 → ⑥ 归档清理
```

第③步不能跳：桌面模式每个按键都是明文，浏览器 trace 完全不脱敏，直接拿去生成技能容易把凭据写进产物。

## 目录结构

```
record-replay-suite/
├── .codebuddy-plugin/plugin.json
├── SKILL.md                          # 套件路由入口
└── skills/
    ├── record-and-replay/            # 录制引擎（scripts/ + bench/ 来自上游）
    ├── recording-redact/scripts/redact-scan.mjs
    ├── recording-storyboard/scripts/storyboard.mjs
    └── recording-vault/scripts/vault.mjs
```

三个新工具是**纯 Node 标准库**，无任何 npm 依赖（trace zip 解析是手写的 central directory + inflate）。录制引擎的依赖（playwright、`.venv-desktop`）装在 `~/.workbuddy/skills/record-and-replay/`。

## 安全设计

- 报告与故事板**自带遮蔽**：命中值只显示头尾 + 长度，不会让审查产物变成新的泄露源
- 破坏性操作**默认只预览**：`purge` 不加 `--yes` 只打印影响，`--apply` 会先备份 `.preredact.bak`
- 删除**走系统废纸篓**，废纸篓不可用时不退化成 `rm -rf`，而是打印命令让用户决定
- 明确告知能力边界：正则匹配的 `CLEAN` 只代表「没匹配到已知模式」，不代表安全

## 许可

上游录制引擎 MIT。套件新增部分同样 MIT。
