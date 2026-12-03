# Diet DSH

[English](README.md) | 中文

Diet DSH 是基于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的社区实验。让模型按需检索 Skill 和 MCP 工具，减少工具定义和说明占用的上下文。

## 工作方式

- 本地 Hub 用 **BM25F** 对名称、别名、描述和标签做关键词排序。`hub_search` 默认最多返回 4 个候选，附简短说明和参数提示。
- 工具目录和完整的 MCP 输入契约保存在 `tool-library/` 下的 JSON 文件，检索索引在内存中构建。Skill 正文使用 Markdown，桌面会话以 UTF-8 JSONL 写入 `.cache/lean-home/sessions-jsonl`。
- 模型上下文包含系统提示、保留的会话历史、原生工具以及 `hub_search` 和 `hub_exec`。搜索结果、挂载工具的紧凑参数定义、按需读取的 Skill 片段和执行结果随任务加入。
- 压缩保留摘要和近期记录，模型可以回查本会话的 JSONL 原文。兼容的 OpenAI Responses 路由可以用 `previous_response_id` 续接响应链。

[桌面架构](custom/ARCHITECTURE.md) · [问题反馈](https://github.com/ELYSIA1066/diet-dsh/issues) · [MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
