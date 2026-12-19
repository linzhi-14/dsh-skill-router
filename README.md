# dsh-skill-router

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的技能路由插件（bundle 包）。

## 它解决什么

DSH 默认会把所有已安装 skill 的完整目录（名称 + 描述）注入每次请求的上下文。技能装多了之后，一次"你好"也会带上几万字符的 `<available_skills>`，既烧 token 又分散注意力。

这个插件把全量目录藏起来，改成**按场景只注入相关技能**：

- 在 agent 作用域里注册同名 `skill` 工具，遮蔽 core 的 `skill` 工具 → core 不再注入全量 `available_skills` 目录；
- 每个会话只在第一条非问候用户消息时，用配置的模型（默认 `deepseek-account/deepseek-flash`）从压缩版技能目录（技能名 + 截断描述，不含关键词）里最多挑 3 个最相关的技能，只注入一条短提示（技能名）；同一会话后续消息不再调用路由模型；
- 每条新的用户消息（非问候）做一次**本地预筛**（不调用模型）：用技能名、描述的中英文词重合，以及模型生成的关键词（忽略启发式兜底碎片词）与用户消息比对；英文常见停用词（your/that/tool 等）不计分，命中（分数 ≥4）才注入一条短提示（最多 3 个候选技能名），告诉模型若相关就先用 `skill` 加载；没命中就不注入任何提醒，简单问题不会被打扰；
- 纯问候/闲聊直接跳过，不调用模型、不注入提醒；
- 路由模型失败时退回关键词匹配（`~/.dsh/skill-routes.json`）；关键词仍由后台模型生成，用于兜底匹配和 `skill_search` 打分；兜底关键词不再拆成中文双字碎片；
- 首次启动会自动创建 `skill-routes.json`；检测到新 skill（或描述变化）时先用名称/描述生成兜底关键词，再后台调用配置的模型生成 10+ 个中英文关键词并原子写回；手写 routes 条目（无 `source: auto/heuristic` 标记）不会被覆盖；
- 提供 `skill_search` 工具，模型可以按需主动搜索技能；技能正文仍由 `skill` 工具按需加载。

## 安装

在 DSH 的 desktop profile 目录（Windows 通常是 `%USERPROFILE%\.dsh\profiles\desktop`）中：

```bash
pnpm add file:C:/path/to/dsh-skill-router
```

然后：

1. 把 `"dsh-skill-router"` 加进 `package.json` 的 `dsh.profile.bundles` 数组；
2. 在 profile 目录执行 `pnpm install`；
3. 完全重启 DSH，在「插件管理 → 已安装插件」中可以看到并开关它。

> 本仓库是标准 bundle 包：`package.json` 里声明 `dsh.bundle.patch` 指向 `cordis.patch.yml`。

## 配置

在 bundle 的 `cordis.patch.yml`（或 profile 的 `cordis.patch.yml`）里覆盖：

```yaml
config:
  enabled: true
  provider: deepseek-account   # 路由用的 provider
  model: deepseek-flash        # 路由用的模型
  maxSkills: 3                 # 每次最多注入几个技能
  routerTimeoutMs: 15000
  autoGenerateKeywords: true   # 新 skill 自动调用模型生成关键词
  keywordTimeoutMs: 15000
  routesPath: '~/.dsh/skill-routes.json'
  maxCatalogDesc: 80
```

说明：
- `routesPath` 是关键词表，用于模型路由失败时的关键词兜底和 `skill_search` 打分；不存在时自动创建空骨架，新技能自动补充。
- `autoGenerateKeywords`：是否后台调用配置的模型为新 skill 生成关键词（默认 `true`）；`keywordTimeoutMs` 为调用超时。
- `scripts/generate-routes.mjs` 是离线辅助脚本：读取一次 DSH 会话日志里的 `skill-catalog` 快照，为每个技能生成关键词。用法：`node scripts/generate-routes.mjs <session.v4.jsonl.zstd> [out.json]`（默认输出路径为 `~/.dsh/skill-routes.json`）。

## 注意事项 / 免责声明

- **代码全部由 AI 生成**（DeepSeek Harness + deepseek-flash），人工只做了需求、审查和试用。不保证无 bug，也不保证兼容 DSH 的任何未来版本。
- 它依赖 DSH 内部实现（`agent/created` 事件、`agent.ctx` 作用域工具、`ctx.skills.get` 的调用策略中立性等），DSH 升级后可能失效。
- 目前只在 Windows + DSH desktop 0.2.2-rc.5 上实测过。
- **谁爱用谁用**，不提供任何担保。出问题自己看源码，或者直接删掉插件。

## 文件

- `index.mjs`：插件本体（路由、scoped skill 工具、skill_search）
- `lib/auto-routes.mjs`：routes 自动初始化 + 后台模型生成关键词
- `cordis.patch.yml`：bundle 挂载补丁
- `package.json`：包信息（bundle 声明）
- `scripts/generate-routes.mjs`：可选的离线关键词表生成脚本

源码中的主要函数均带中文 JSDoc 功能注释。

## 路由模型选择

插件详情页（插件管理页打开本插件）里有一块「路由模型」卡片：下拉框列出 DSH 本地配置中的模型（按 provider 分组，含官方与自定义 provider），保存后写入 `~/.dsh/dsh-skill-router.json`（`{ "provider": "...", "model": "..." }`），路由判断与关键词生成共用该模型，下次调用立即生效。

模型调用失败时按顺序兜底：所选模型 → 官方 `deepseek-account/deepseek-flash` → `cordis.patch.yml` 配置的默认 → 其他本地模型 → 关键词兜底；发生回退或全部失败时会在对话里注入一条提示，提醒用户到插件页调整模型。

## 版本

0.4.0
