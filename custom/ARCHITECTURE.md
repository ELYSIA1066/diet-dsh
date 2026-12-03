# DeepSeek Harness 精简桌面架构

Windows 启动器打开 Electron，Electron 启动本机 Host。桌面负责窗口和交互。Host 负责会话事件、模型调用、工具执行和审批。精简桌面配置启用 `minimal` 预设。 [启动器](DesktopLauncher.cs) · [Host 进程](../apps/desktop/src/host-process.ts) · [桌面配置](lean.patch.yml)

## 工具调用

内置 Hub 从 `tool-library/mcp-snapshot.json`、`skills.json` 和 `tags.json` 构建 BM25F 索引。仓库的 MCP 快照保存外部工具契约。要启动对应服务，在 Git 忽略的 `tool-library/local-mcps.local.json` 的 `mcpServers` 中按服务名填写本机的 `command`、`args` 及所需环境设置。Skill 目录用相对路径或 `~/` 定位正文。

`hub_search` 默认返回 4 项，最多 5 项，并为匹配项登记可直接调用的工具别名。每个会话最多挂载 30 项，其中 6 项预留给显式搜索。挂载已满时，模型可以通过 `hub_exec` 使用准确的 `server/name` 调用工具。 [索引](embedded-hub-engine.mjs) · [工具入口](embedded-hub-plugin.mjs)

挂载别名向模型给出紧凑参数定义，别名和 `hub_exec` 执行前都用完整输入契约校验。工作区工具按当前项目启动，Playwright 和记忆 MCP 按会话使用独立进程及状态目录。仓库内的 Python 业务工具将超过约 2 KB 的结果写入工作区，返回路径与预览。 [本地工具目录](../tool-library/README.md)

隔离对照通过 `DSH_HUB_OPTIMIZATION` 选择候选阶段。中英词表给明确的业务查询补词，`mcp:<server>` 限定候选范围。预测工具按准确名称提示，显式候选和硬前置项仍可挂载。结果预览候选复用 `spill-policy`，按工具名称对成功文本使用更低的行内上限。 [候选检索词表](hub-search-lexicon.mjs) · [预览策略](../packages/spill/spill-policy/src/index.ts)

## 会话与模型请求

日常桌面使用 `.cache/lean-home` 保存配置和会话。会话原文以 UTF-8 JSONL 保存，图片经附件服务管理。Host 根据会话事件构建可见历史。手动 `/compact` 或自动压缩会将部分可见历史替换为摘要，同时保留近期原文。 [压缩配置](../packages/compaction/compaction-basic/src/config.ts)

OpenAI Responses 以完整上下文建立响应链，前缀匹配时用 `previous_response_id` 和新增输入续接。支持追加式工具声明的路由把新工具放进 `additional_tools`。压缩、历史修改或 Host 重启可能建立一条新链。面板流量为发送前的 JSON 计量，token 取自模型回执。 [增量追踪](../packages/llm/llm-pi-ai/src/incremental.ts) · [适配器](../packages/llm/llm-pi-ai/src/adapter.ts)

## 隔离实验

直连对照通过 `DSH_EMBEDDED_HUB=0` 跳过内置 Hub，并由实验配置注册直连工具。长测使用独立工作区、后台桌面、本机采样器和转发前预算预留。17,500 token 留尾属于实验配置。 [桌面对照](long-desktop-experiment.mjs) · [预算实现](hal-budget.mjs)
