# Diet DSH

English | [中文](README.zh.md)

Diet DSH is an experimental community fork of [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). The model retrieves skills and MCP tools on demand to reduce the context used by tool definitions and instructions.

## How it works

- The local Hub uses **BM25F** keyword ranking across names, aliases, descriptions, and tags. By default, `hub_search` returns up to four candidates with short descriptions and argument hints.
- JSON catalogs in `tool-library/` store tool metadata and full MCP input schemas. The Hub builds its search index in memory. Skill instructions stay in Markdown, and desktop sessions are stored as UTF-8 JSONL under `.cache/lean-home/sessions-jsonl`.
- Model context includes system instructions, retained conversation history, built-in tools, and `hub_search` and `hub_exec`. Search results, compact signatures for mounted tools, requested skill excerpts, and tool results enter as needed.
- Compaction keeps a summary and recent history. The model can look up earlier details in its own JSONL log. Compatible OpenAI Responses routes can extend a response chain with `previous_response_id`.

[Architecture (Chinese)](custom/ARCHITECTURE.md) · [Issues](https://github.com/ELYSIA1066/diet-dsh/issues) · [MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
