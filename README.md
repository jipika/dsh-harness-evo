# dsh-harness-evo

面向 DeepSeek Harness（`>=0.3.0-rc.4`）的零运行时依赖、纯 ESM 自改进插件。它参考 `WangDai1/dsh-harness-loop` 的轻量 Host 骨架，并吸收 `google-research/harness2`（Harness²）的核心防偏与防污染纪律。

## 核心特点

- **摩擦门控自动触发（默认 `autoMode: 'friction'`）**：平时顺利结束的回合不白烧 token；只有检测到工具报错、重复同类错误、步数过长或用户纠偏时才在冷却后异步反思，也随时可调用 `harness_evo`（`action=reflect`）手动触发。
- **与 `dsh-memory`、`dsh-card-summon` 干净共存**：
  - 提示词段 `harness-evo-guidance` 挂在 `order: 9600`（紧跟 `dsh-memory` 9500 之后、`STRUCTURED_OUTPUT` 9900 之前），并显式设 `interpolate: false`。
  - 默认 `freezePerSession: true`，会话内首次组装后冻结快照，会话中途新产生的反思不打断 50k–90k 前缀缓存（可调 `refresh_prompt` 显式刷新）。
  - 职责分流：客观事实/路径/偏好提案归为 `memory-lead`，绝不塞进常驻提示词，引导使用 `memory_write` 写入 `dsh-memory`。
  - 自动跳过 `origin === 'side'` 旁路会话，以及处于 `dsh-card-summon` 召唤态的会话（支持 `DSH_CARD_SUMMON_STATE` 测试覆盖）。
- **双轨反思与五路分流**：支持 `INV`（流程/工具/校验）和 `DOM`（专业结构/领域规则）双轨提示词，内置 `EVIDENCE_BOUNDARY` 和 `ANSWER_FREE`；提案按 `skill` / `script-draft` / `memory-lead` / `tool-guidance` / `prompt` 分流。`script-draft` 只写草稿文件，永不自动执行。
- **真盲评 + 四态归因**：
  - Step A（纯盲评）：用 SHA-1 确定性种子把 `baseline` 与候选无工具推理输出洗牌匿名成 `A/B/C`，**隐藏身份且不透露拟改内容**，允许选中原样 `base`。
  - Step B（独立归因）：盲评后再对比判定 `helped | hurt | no_effect | confounded`，`confounded` 或选中 `base` 一律 fail-closed，绝不自动激活。
- **隐私脱敏与 Surface 防护**：落盘和外发前遮蔽 API Key / Bearer Token / 私钥 / 敏感字段赋值；拦截双花括号模板语法、评分污染词、空 `cue` 和泛化废话；常驻总字数硬顶 `maxActiveChars: 1500`。
- **分域存储与回滚**：按 `domain` 自动维护 `library/<domainSlug>/INDEX.md`；原子写 JSON，损坏自动留 `.corrupt-<ts>`；`rollback` 支持回退上一次内容/状态变更。

## 工具 `harness_evo` 操作

- `status`：查看插件状态、预算使用、最近反思记录、各状态计数与会话缓存冻结状态。
- `reflect`：立即对当前会话执行一次反思（可传 `force: true` 跳过实质门控）。
- `list` / `read`：按 `kind` / `status` / `domain` / `scope` 查看经验列表或完整详情（含匿名盲评 `idMap`、归因与历史）。
- `apply` / `deactivate` / `reject` / `rollback`：激活、停用、拒绝（拒绝理由会回喂反思器防重复）或回滚经验。
- `refresh_prompt`：解除当前会话的冻结快照，让新激活的经验在下次装配生效。
- `export_drafts`：查看已落盘的 `script-draft` 草稿与 `memory-lead` 线索列表。

## 默认保守策略

- `autoApply.prompt: false`、`autoApply.skills: false`：默认所有提案均先落为 `candidate`，审阅后通过 `harness_evo` `apply` 激活。
- 如需开启 `autoApply.prompt: true`，仍必须同时满足：盲评赢家非 `base`、归因 `verdict === 'helped'`、`confidence >= minConfidence`、非 `memory-lead`/`script-draft` 且未超 `maxActiveChars`。

## 验证与回滚

```bash
node --test test/*.test.js
```

卸载只需从 profile 中移除 `dsh-harness-evo` 并重启 DSH；插件独立数据目录（`$DSH_PROFILE_DIR/harness-evo` 或 `~/.dsh-harness-evo`）可直接保留或删除，不会影响 `~/.dsh/memory/`。
