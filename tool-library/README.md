# DeepSeek Harness 本地工具目录

基础目录包含 293 个 Windows 本地业务工具。精简桌面的内置 Hub 使用 `mcp-snapshot.json`、`skills.json` 和 `tags.json`。本地 stdio 工具由 Python MCP SDK 提供，媒体及项目工具使用 FFmpeg、FFprobe、Pillow、Git 和 Node.js。

| 类别 | 工具数 | 示例 |
|---|---:|---|
| 视频 | 31 | video.inspect、video.fit_canvas、video.check_delivery |
| 音频 | 29 | audio.inspect、audio.normalize_loudness、audio.crossfade_pair |
| 图片 | 28 | image.inspect、image.composite、image.contact_sheet |
| 文档与文本 | 46 | subtitle.validate_srt、text.count、log.time_window |
| 结构化数据 | 56 | csv.join、json.merge_issue_reports、sqlite.import_tables |
| 文件与归档 | 47 | file.checksum_manifest、archive.create_checked_zip、archive.list_zip |
| 代码与项目 | 53 | git.head_changes、project.language_lines、python.public_api |
| Codex 桥接 | 3 | codex.bridge_status、codex.send_message、codex.message_receipt |

catalog.json 列出每条工具的检索资料、输入契约、执行驱动和路径策略。输入使用启动时指定的工作区相对路径。输出使用新文件名。大于约 2 KB 的业务返回写入工作区，调用结果提供摘要和文件路径。完整搜索签名按 Hub 接入模式返回。

## 当前接入与验证

Host 按需启动对应服务。支持预热的服务可在挂载时启动。仓库内的 `serve.py` 提供按类别执行的 stdio 入口。调整 MCP 来源后，可用 `build_mcp_snapshot.py` 重新探测 `tools/list` 并生成索引快照。

Hub 读取 Skill 正文和附件时按每页最多 12,000 个 UTF-16 位置分页。截断页给模型显示续读提示，同时返回 `truncated` 和 `nextOffset`。续读同一 Skill 时，将该值传给 `offset` 并沿用原来的 `file` 参数。

在仓库根目录用项目的 Node 运行 `node --test custom/test-embedded-hub-workspace.mjs`，验证挂载调用和精确调用都使用当前工作区。 [桌面架构](../custom/ARCHITECTURE.md) · [长程对照](../custom/long-desktop-experiment.mjs)

## 工具质量评估

在仓库根目录运行 `python -B -X utf8 tool-library/quality.py --output .cache/tool-quality-run`。输出目录须为新目录，`--database` 可指定同版本 SQLite 以追加一轮记录。脚本读取桌面索引并检查 Skill 文档和 MCP 入口，用本地目录的固定用例逐个调用 stdio，桥接验证关闭状态。

SQLite 的 `inventory` 保存工具版本指纹和静态证据，`evaluations` 保存按版本和用例记录的执行状态及 0–3 分返回可用性。落盘结果用现有原生读取限额重放。 `comparisons` 记录同任务的本地调用数和返回量，`tool_coverage` 提供每条索引的验证状态。外部 MCP 的版本指纹取自登记快照。Skill 的功能需按使用任务单独验证。阅读同目录的 `report.md` 查看汇总。

## Luna 全库复核

用 `python -B -X utf8 tool-library/quality-luna-data.py prepare <评分SQLite> <新目录>` 复制原审计并生成最小工具卡片。用项目 Node 运行 `node tool-library/quality-skill-load.mjs <新目录>` 在本机通过每页返回的 `nextOffset` 逐页复核 Skill。加载用例评分考虑取得完整文档需要的读取次数。

`node tool-library/quality-luna.mjs run <新目录>` 通过 Harness 的 ACP 会话使用现有 Luna 配置。经转发器核验的批次和请求按行保存。已结算的任务可用 `resume` 补评缺项。 `python -B -X utf8 tool-library/quality-luna-data.py finalize <新目录>` 核对全覆盖后写入 SQLite 和报告。依据文档的分数在 `luna_reviews`，真实用例继续在 `evaluations`，综合视图为 `luna_tool_quality`。

## 百分制任务验收

用项目 Node 执行 `node --import tsx/esm tool-library/quality-trials.mjs local <新目录>` 验证合成用例、独立判定器和失败输入。`mock` 在本机通过同一个转发器演练对照。`paid` 使用配置中的 GPT-6 Luna，按每会话 6 条、全轮 450 条及 20 美元上限预留。该用例只开放指定的本机工具和输入文件。需要重新验收现有产物时，`regrade <付费目录> <新结果文件>` 核对原产物哈希并写出新判定。

`python -B -X utf8 tool-library/quality_scores.py --source <已有评分库> --output <新目录> --local-db <stdio复跑库> --fixtures <本机用例目录> --paid <付费目录>` 生成 SQLite 和 CSV。可加 `--regrade <验收结果>` 导入离线复核。`quality_score_current` 显示每条得分和覆盖率，`quality_observations` 保留逐用例证据。完整产物验收占 50 分，Skill 分页记录作为入口证据。未测权重形成总分区间。

`python -B -X utf8 tool-library/quality_prune.py <新版评分库>` 预演清理，`--apply` 清理总分上界低于 60 且关键失败在两个独立工作区复现的条目。命令重验版本和硬依赖，并在 Host 空闲时发布活动目录清单。专用文件可通过 `--owned-files <JSON>` 申请逐文件清理，该文件将工具 ID 映射到包含 `path` 和 `sha256` 的文件数组。路径相对于项目的 `tool-library/managed`，文件须独占且指纹一致。

## 同类对照

`python -B -X utf8 tool-library/quality_peers.py <新目录> --node <Node路径> --filesystem <已核验的Filesystem包目录>` 在两个工作区调用真实 stdio 服务。每组使用相同输入和独立预期，比较输出正确性、调用次数、返回及读回量和耗时。文件读取组同时核对两个入口的声明和安装版处理函数。

`node --import tsx/esm tool-library/quality-peer-luna.mjs paid <新目录> <已有付费试验目录>` 以相同任务比较候选，沿用已有付费试验的剩余限额。已结算且无待核验用量的原试验可追加一次。未发生目标调用的会话保留实际费用。

`python -B -X utf8 tool-library/quality_peer_review.py <本机对照目录> --source <评分SQLite> --node <Node路径> --filesystem <包目录> --luna <Luna对照目录>` 复核版本，记录替代证据和同题执行结果。加 `--apply` 时把已弃用的等价入口和可复现错误且有完整替代路径的窄用途条目移出活动目录。结果写入独立 SQLite 的 `peer_cases` 和 `peer_replacements`，可在 `quality_active_after_peers` 查询活动项。

对正文相同的 Skill，`quality_consolidation.py prepare <目录快照> <全量评分SQLite> <输出目录>` 核对权限、路由、原有附件地址和指纹。显式兼容别名按正文指定的主入口核对。替代项可提供额外附件。`quality-consolidation.mjs <输出目录>` 用两轮真实 Hub 读取核对正文、附件和旧名称检索。相同输入通过 `quality_consolidation.py apply` 发布。

显式兼容别名与主入口可采用不同的来源和导入日期字段。许可证条款、权限及路由仍须通过校验，原附件的地址和指纹也须完整匹配。

用 `--copy-edits <审核清单>` 对照明确列出的文字等价版本。清单每行指定 `key`、`replacement` 和 `mode`。已核对的差异包括美元标记 `usd-label`、自称标题 `scope-label`，以及 PostgreSQL 表设计文档的排版与部署补注 `table-design-note`。正文其余部分、注册契约和附件沿用原有校验。

`react-import-notes` 核对已审定的 React UI 文档副本及其导入说明。`testing-import-fixes` 同时要求两轮样例测试和编译记录，核对空测试模板和异步样例的修正。两种模式均限定为审核时冻结的源文件指纹。

合并后依赖新增附件的淘汰条目可登记 `requiredReplacementFile`，含相对路径 `path` 和内容的 `sha256`。Hub 重建目录时校验保留入口的附件。附件缺失或内容变化会恢复原入口，供重新核验。

## 全量实测

`node --import tsx/esm tool-library/quality-index.mjs <审计目录>/catalogue.json` 固定活动条目。`python -B -X utf8 tool-library/quality_full.py prepare <审计目录> --source <同版本对照库>` 复制原证据并建立新任务清单。`quality_full_mcp.py` 运行真实 stdio 用例，本机浏览器、媒体后端和其他服务的用例见同目录下 `quality_full_*.py`。

`node --import tsx/esm tool-library/quality-full-luna.mjs <审计目录> all` 使用桌面已配置的 GPT-6 Luna，沿用本轮 40 美元上限和同一本逐请求账本。用例先固定合成输入与预期，再生成并验收产物。单独运行 `peers` 可复测已有固定题对照。`quality-full-reconcile.mjs` 只查询已发送的回执，保留缺失用量的预留额，并排除服务商已明确拒绝的批次。

`python -B -X utf8 tool-library/quality_full.py collect <审计目录>` 更新 `coverage.csv`、`comparisons.csv`、`luna-requests.csv` 和 `report.md`。业务验收要求有实际产物或可验证的执行结果。完整 Skill 读取和开放式产物均保留证据。依赖缺失、评分规则不适用与服务商拒绝均有逐条原因。

`node --import tsx/esm tool-library/quality-full-luna.mjs <审计目录> matched <套题> <轮次> <美元余额> <核对时间>` 对照同一任务的多个 Skill 和无 Skill 对照。套题包括 `commits`、`csv`、`markdown`、`accessibility`、`sql`、`schema`、`workflow`、`mutation`、`release`、`react`、`workbook`、`openapi`、`readme`、`comms`、`pdfpages`、`word` 和 `slides`，可以逗号分隔选择多个。轮次为 1 或 2，核对时间使用 Edge 账单余额的 ISO 8601 时间。每批只在核对后 10 分钟内发送请求，最多发出 220 条并预留最多 2 美元，继续使用同一个 40 美元账本。`node tool-library/quality-matched-report.mjs <审计目录>` 将实际产物同已结算的请求和固定题对照，所得 `matched-skill-verified.ndjson` 由 `quality_full.py collect` 收录。

套题可以为单个 Skill 指定所需的 Markdown 参考资料和行段。发送前核对附件真实路径属于该 Skill，并校验完整文件的 SHA-256。产物记录注明所用行段和文件指纹，请求体计量包含参考资料。

`requirements` 对照验收矩阵中的上限、重复作业和错误优先级。`deliveryplan` 用独立枚举核验依赖顺序、人员容量和最早交付日。`recovery` 复演合成作业的回执、验收、失败分支和重试。`repoentry` 对照当前仓库快照与过时文档，验收初次运行指南中的入口、命令和预期输出。每组两份素材，沿用无 Skill 对照。

SQL 在两份合成 SQLite 数据库中实际执行。`schema` 用本机验证器验收有效和无效样例。`workflow` 解析工作流触发条件、权限、作业依赖和步骤。`mutation` 让生成的测试向量运行在正确实现和带已知缺陷的实现上。`release` 检查 Markdown 发布说明的版本、分组、迁移目标和去重。`react` 解析加载、刷新和失败时的 HTML。归档的试题及其费用仍可追查，验收用当前指定的题目。

`workbook` 用 XlsxWriter 生成实际工作簿，在不同的源单元格值下重算并检查工作簿 XML。`openapi` 对输入和响应的 JSON Schema 执行有效及无效样例。`readme` 在本机运行指定的合成 CLI 并核对文档中的示例输出。`comms` 检查状态稿和常见问题稿的章节与固定事实。

`python -B -X utf8 tool-library/quality_full_local_media.py <审计目录> <新工作区>` 复测实际 MCP 的 OCR、SVG、已缓存 Whisper 和 GPU 查询。`quality_full_services.py --comfy-fixtures <新工作区>` 运行两套隔离 CPU ComfyUI 测试，核对生成图像、作业回执、上传下载和工作流文件修改。每个脚本将实际回执写回原审计目录。

`python -B -X utf8 tool-library/quality_grounded_intake.py <审计目录> <队列> --pool legacy|fresh --count <数量>` 为产物验收准备队列。`node --import tsx/esm tool-library/quality-full-luna.mjs <审计目录> grounded <队列> run <美元余额> <核对时间>` 设计题目和判据，并独立核题。正式验收要求题目中的固定值通过严格等值检查，并放过无 Skill 对照产物。带自由文本匹配的产物保留为待复核样本。将 `run` 改为 `execute` 可从已有判据续跑。`node tool-library/quality-grounded-report.mjs <审计目录>` 核对对照、参考结果、错误样本及真实请求，随后用 `quality_full.py collect` 收录。依赖预检与业务产物在台账中分别计量。

使用 `--pool semantic` 抽取已有开放产物的固定题目。`quality-full-luna.mjs <审计目录> semantic <队列> run <美元余额> <核对时间>` 从原题固定验收项，重新生成一次产物并独立复核两次。每批复核须通过已知好、坏对照，两次复核须逐项一致。单个要求可引用多个字段。确认失败须有两次实际产物中可定位的冲突证据。`quality-semantic-report.mjs <审计目录>` 重放证据和回执，`quality_full.py collect` 收录业务语义验收。该模式用 `review` 补齐缺少的复核。

`--pool new-samples` 为此前缺少产物、有公开文档的 Skill 建立队列。`semantic ... run` 根据冻结的登记说明设计合成任务，独立核对任务与 Skill 是否匹配，再读取完整的已核验文档生成产物。需要另外的运行环境或真实服务时，记录未覆盖的前提。任务、产物及两次评审各有单独的账本记录。
