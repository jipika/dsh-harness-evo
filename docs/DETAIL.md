# Harness Evo 递归进化

- 基于摩擦门控触发，只在工具报错、重复出错、长步骤或用户纠偏时后台异步反思。
- 提示词挂在 `order: 9600` 并开启 `interpolate: false` 与会话内快照冻结，避免打断 `dsh-memory`（`order: 9500`）和主会话前缀缓存。
- 提案分流为 `skill`（按需技能）、`script-draft`（只落盘不执行的脚本草稿）、`memory-lead`（建议写入 `dsh-memory` 的事实线索）、`tool-guidance` 与 `prompt`（受常驻字数预算硬顶限制）。
- 通过匿名盲评（允许保留原样输出）和四态归因（`helped / hurt / no_effect / confounded`）过滤低质量提案；默认不自动应用，全部先存 `candidate`。
- 使用 `harness_evo` 工具管理与审计；数据独立保存在 profile 的 `harness-evo/` 目录。
