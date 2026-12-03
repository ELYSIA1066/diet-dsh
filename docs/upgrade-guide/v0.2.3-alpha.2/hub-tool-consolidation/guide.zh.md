---
kind: upgrade-guide
description: 内置 Hub 合并重复的 Skill 及 Markdown、媒体、CSV、文本和 ZIP 工具。
---

# 内置 Hub 工具合并

[English](guide.md) | 中文

## 变更

内置 Hub 为每组已核验的重复 Skill 保留一个入口。合并后的工具分别提供 Markdown 标题、媒体时长和元数据、CSV 检查、文本统计及 ZIP 列表和文件计数。搜索已淘汰的完整工具名会找到替代项。已保存的 `hub_exec` 调用需迁移到下列工具名及参数。直连 MCP 的客户端也需更新已淘汰的媒体元数据、文本统计及 ZIP 文件计数名称。`text.count` 仅传 `src` 时返回一个对象，包含四项计数。

## 迁移

1. 按下表更新已保存调用中的 `toolName`，沿用原来的 `src`。

   | 原工具 | 替代工具 | 额外参数 |
   | --- | --- | --- |
   | `hub_document:markdown.outline` | `hub_writing:doc.heading_hierarchy` | `report: "outline"` |
   | `hub_writing:doc.toc_generate` | `hub_writing:doc.heading_hierarchy` | `report: "toc"` |
   | `hub_audio:audio.duration` | `hub_video:video.duration` | 无 |
   | `hub_video:video.frame_rate` 等已淘汰的视频元数据工具 | `hub_video:video.inspect` | 将旧名的后缀作为 `report`。例如把 `video.frame_rate` 迁移为 `report: "frame_rate"`。 |
   | `hub_audio:audio.sample_rate` 等已淘汰的声道布局、编码和位深工具 | `hub_audio:audio.inspect` | 将旧名的后缀作为 `report`，例如 `report: "sample_rate"`。 |
   | `hub_image:image.dimensions` 等已淘汰的格式、EXIF 和透明度工具 | `hub_image:image.inspect` | 将旧名的后缀作为 `report`，例如 `report: "dimensions"`。 |
   | `hub_data:csv.row_count` | `hub_data:csv.inspect` | `report: "row_count"` |
   | `hub_data:csv.column_names` | `hub_data:csv.inspect` | `report: "columns"` |
   | `hub_document:text.line_count` | `hub_document:text.count` | `report: "lines"` |
   | `hub_document:text.word_count` | `hub_document:text.count` | `report: "words"` |
   | `hub_document:text.character_count` | `hub_document:text.count` | `report: "characters"` |
   | `hub_file:archive.zip_member_count` | `hub_file:archive.list_zip` | `report: "file_count"` |

2. 直连 MCP 时去掉替代名称中的 `hub_*:` 前缀，并传对应的 `report`。直连配置的别名包括 `video_inspect`、`audio_inspect`、`image_inspect`、`text_count` 和 `archive_list_zip`。
3. 若原来调用的 Skill 已被淘汰，使用 [Hub 淘汰清单](../../../../tool-library/quality-retired-tools.json)中的 `replacement`。读取附件时沿用原来的 `file` 参数。
4. 用原来的完整工具名调用 `hub_search`，再用返回的工具做一次实际调用，确认迁移成功。

仅传 `src` 时，`video.inspect` 一次读取宽高、平均帧率、编码配置、像素格式和轨道，`audio.inspect` 返回四项音频字段，`image.inspect` 返回宽高、格式和颜色模式。给 `image.inspect` 传 `report: "alpha"`，即可同时得到非透明像素的边界和占比。
