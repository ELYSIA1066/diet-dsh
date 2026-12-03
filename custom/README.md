# DeepSeek Harness 精简桌面版

双击桌面的「DeepSeek Harness 精简版」或运行本目录的 `Start-Desktop.exe`。启动器直接打开 Electron 窗口。运行目录缺失时，启动器用项目内置的 Node 在后台准备。模型 API 和 MCP 服务可在桌面设置中配置。

会话和配置位于 `.cache/lean-home`，Electron 界面数据位于 `.cache/lean-electron-user-data`。默认工作区在 `.cache/lean-home/documents` 下。主窗口关闭时，应用会先检查仍在运行的任务。

日常桌面的会话原文以 UTF-8 JSONL 写入 `.cache/lean-home/sessions-jsonl`。已有会话保留原 ID，迁移前的压缩文件保存在 `.cache/lean-home/sessions`。会话压缩后，模型收到该会话的文件路径，可用 `grep` 和 `read` 按需查看原文片段。

## 工具与会话

桌面默认使用内置 Hub。索引来自仓库内的 `tool-library`。模型通过 `hub_search` 发现工具，通过会话挂载别名或 `hub_exec` 执行。文件哈希、视频裁切等本地操作使用会话当前工作区。Playwright 和记忆服务使用各自的会话状态目录。 [现行架构](ARCHITECTURE.md)

前缀匹配时，OpenAI Responses 发送增量历史。输入历史或工具前缀需要重新建立时，适配器发送当前完整上下文。用量面板显示模型回执中的 token 及发送前 JSON 的大小。历史实测见 [迭代记录](ITERATION-2026-11-30.md) 和 [逻辑与费用审计](AUDIT-2026-11-30.md)。

## 本机验证

从仓库根目录用项目的 Node 执行以下命令。桌面冒烟验证使用合成素材和本机模拟模型，输出在 `.cache/lean-desktop-smoke-*`。

```powershell
node --import tsx/esm custom/verify-lean.mjs
node --test custom/test-embedded-hub-workspace.mjs custom/test-hal-budget.mjs
```

[长程桌面对照](long-desktop-experiment.mjs) 使用独立桌面数据、合成项目和本机采样器。直连组将 `DSH_EMBEDDED_HUB` 设为 `0`。Hub 组通过 `tool-library` 搜索同一批下游工具。生成的逐请求报告使用 [报告脚本](long-desktop-report.mjs) 读取。

Hub 分阶段对照在长测入口使用 `--hub-optimization`，两组均使用内置 Hub。先在隔离目录准备三份合成素材、正例评分样本、`queries.json` 和日常声明采样。`mock` 逐项验证检索、挂载、声明和结果预览，`check-hub-optimization-keyless.mjs` 核对后台会话快照。`preflight` 和 `run` 使用通过的组合和各自的预算，`long-desktop-report.mjs` 生成逐请求、逐阶段、配对与产物验收文件。 [检索题集](hub-retrieval-cases.json)

超长程对照复用后台桌面、Hub 配置和预算采样器。`ultra-local` 使用同一组 104 批合成数据走完整请求链，校验长上下文、摘要、回忆和重启。`ultra-preflight` 核对真实 Luna 路由并校准日志规模，`ultra-run` 用同一规模顺序跑 A/B。`ultra-desktop-report.mjs` 从实验目录生成首次跨档记录、逐请求账本和摘要前后读数。付费环境使用可按事件序号续接的后台流。`ultra-recover` 和 `ultra-restart` 校验本轮落盘会话与预算，分别用于 A 的第 47 批恢复和 B 的两条重启核验。 [压力用例](ultra-desktop-pressure.mjs)

纯 JSONL 的超长程回查复用同一批素材和 Luna 校准。用新的实验目录依次运行 `ultra-memory-local` 和 `ultra-memory-run`。本机验收验证真实文件工具能从当前会话找回摘要省略的值。真实组用原样的摘要流程，逐项记录自主搜索、读回内容、未知值和重启回查。

日常自动压缩对照使用 `long-desktop-experiment.mjs` 的 `auto-local` 和 `auto-run`，目录放在 `.cache/auto-compaction-*` 下。两组各自动压缩两次，随后重启桌面并继续合成媒体交付。B 组仅开启中英检索。`auto-recall` 在原会话复核已退出可见上下文的长日志记录。真实对照与回查共用 1 美元和 100 条请求上限。用 `node custom/auto-compaction-report.mjs <实验目录>` 生成报告和逐请求 CSV。

## 编译 Windows 启动器

修改 `DesktopLauncher.cs` 后，从本目录编译。

```powershell
& "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /reference:System.Windows.Forms.dll /win32icon:Desktop-Icon.ico /out:Start-Desktop.exe DesktopLauncher.cs
```
