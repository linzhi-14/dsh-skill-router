# dsh-skill-router

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的技能路由插件（bundle 包）。

## 它解决什么

DSH 默认会把所有已安装 skill 的完整目录（名称 + 描述）注入每次请求的上下文。技能装多了之后，一次"你好"也会带上几万字符的 `<available_skills>`，既烧 token 又分散注意力。

这个插件把全量目录藏起来，改成**按场景只注入相关技能**：

- 在 agent 作用域里注册同名 `skill` 工具，遮蔽 core 的 `skill` 工具 → core 不再注入全量 `available_skills` 目录；
- 每轮用户消息进来时，用配置的模型（默认 `deepseek-account/deepseek-flash`）从压缩版技能目录里最多挑 3 个最相关的技能，只注入一条短提示（技能名）；
- 纯问候/闲聊直接跳过，不调用模型；
- 路由模型失败时退回关键词匹配（可选 `~/.dsh/skill-routes.json`，每个技能至少 10 个关键词）；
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
  routesPath: '~/.dsh/skill-routes.json'
  maxCatalogDesc: 140
```

说明：
- `routesPath` 是关键词表，用于模型路由失败时的关键词兜底和 `skill_search` 打分，不配置也能跑（只是兜底弱一些）。
- 关键词表可用 `scripts/generate-routes.mjs` 生成：它读取一次 DSH 会话日志里的 `skill-catalog` 快照，为每个技能生成至少 10 个关键词。用法：`node scripts/generate-routes.mjs <session.v4.jsonl.zstd> <out.json>`。

## 注意事项 / 免责声明

- **代码全部由 AI 生成**（DeepSeek Harness + deepseek-flash），人工只做了需求、审查和试用。不保证无 bug，也不保证兼容 DSH 的任何未来版本。
- 它依赖 DSH 内部实现（`agent/created` 事件、`agent.ctx` 作用域工具、`ctx.skills.get` 的调用策略中立性等），DSH 升级后可能失效。
- 目前只在 Windows + DSH desktop 0.2.2-rc.5 上实测过。
- **谁爱用谁用**，不提供任何担保。出问题自己看源码，或者直接删掉插件。

## 文件

- `index.mjs`：插件本体
- `cordis.patch.yml`：bundle 挂载补丁
- `package.json`：包信息（bundle 声明）
- `scripts/generate-routes.mjs`：关键词表生成脚本

## 版本

0.1.0
