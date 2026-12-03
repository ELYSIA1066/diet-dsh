---
kind: upgrade-guide
description: The built-in Hub consolidates duplicate Skills and Markdown, media, CSV, text, and ZIP tools.
---

# Built-in Hub tool consolidation

English | [中文](guide.zh.md)

## Change

The built-in Hub exposes one registration for each verified set of duplicate Skills. Shared tools cover Markdown headings, media duration and metadata, CSV inspection, text counts, and ZIP listing and counts. Qualified searches for retired names find their replacements. Saved `hub_exec` calls require the replacement names and arguments below. Direct MCP clients migrate retired media metadata, text count, and ZIP file count names. Calling `text.count` with only `src` returns all four counts in one object.

## Migration

1. Update `toolName` in saved calls using the following table. Keep the original `src` value.

   | Previous tool | Replacement | Extra argument |
   | --- | --- | --- |
   | `hub_document:markdown.outline` | `hub_writing:doc.heading_hierarchy` | `report: "outline"` |
   | `hub_writing:doc.toc_generate` | `hub_writing:doc.heading_hierarchy` | `report: "toc"` |
   | `hub_audio:audio.duration` | `hub_video:video.duration` | None |
   | `hub_video:video.frame_rate` and other retired video metadata names | `hub_video:video.inspect` | Use the former suffix as `report`. For example, set `report: "frame_rate"` for `video.frame_rate`. |
   | `hub_audio:audio.sample_rate` and the retired channel layout, codec, and depth names | `hub_audio:audio.inspect` | Use the former suffix as `report`, for example `report: "sample_rate"`. |
   | `hub_image:image.dimensions` and the retired format, EXIF, and alpha names | `hub_image:image.inspect` | Use the former suffix as `report`, for example `report: "dimensions"`. |
   | `hub_data:csv.row_count` | `hub_data:csv.inspect` | `report: "row_count"` |
   | `hub_data:csv.column_names` | `hub_data:csv.inspect` | `report: "columns"` |
   | `hub_document:text.line_count` | `hub_document:text.count` | `report: "lines"` |
   | `hub_document:text.word_count` | `hub_document:text.count` | `report: "words"` |
   | `hub_document:text.character_count` | `hub_document:text.count` | `report: "characters"` |
   | `hub_file:archive.zip_member_count` | `hub_file:archive.list_zip` | `report: "file_count"` |

2. For direct MCP calls, use the replacement name without the `hub_*:` prefix and pass the `report` shown in the table. Direct profile aliases include `video_inspect`, `audio_inspect`, `image_inspect`, `text_count`, and `archive_list_zip`.
3. For a retired Skill, use the `replacement` from the [Hub retirement manifest](../../../../tool-library/quality-retired-tools.json). Pass the existing `file` argument if the call reads an attachment.
4. Run `hub_search` with the previous qualified name, then use the returned tool in a fresh call to verify the migration.

Call `video.inspect` with only `src` to read geometry, frame rate, codec profile, pixel format, and tracks together. With only `src`, `audio.inspect` returns four audio fields and `image.inspect` returns dimensions, format, and color mode. Pass `report: "alpha"` to `image.inspect` for the bounds and fraction of nontransparent pixels.
