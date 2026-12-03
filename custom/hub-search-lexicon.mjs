// Each English term names a capability in the local catalog. A domain and
// operation are both required before matching a tool-name alias.
const domains = [
  {
    servers: ['hub_data'],
    match: /sqlite/iu,
    actions: [
      [/导[入进]|写入|建库/u, 'sqlite.import_tables'],
      [/损坏|完整性|数据库检查/u, 'sqlite.integrity'],
      [/哪些表|有.*表|数据表|列.*表/u, 'sqlite.list_tables'],
      [/多少行|行数/u, 'sqlite.count_rows'],
    ],
  },
  {
    servers: ['hub_data'],
    match: /\bcsv\b|逗号分隔|素材台账/iu,
    actions: [
      [/拼在一起|连表|联结|连接|关联.*列|按.*合并/u, 'csv.join'],
      [/分组求和|按.*求和|按.*汇总.*(?:总|之和)/u, 'csv.group_sum'],
      [/重复|多次|重号/u, 'csv.duplicate_keys'],
      [/第\s*\d+\s*行.*第\s*\d+\s*行|行号范围|行窗口/u, 'csv.row_window'],
      [/表头|字段名字|列名|字段名/u, 'csv.column_names'],
      [/指定字段|选择列|保留.*列|抽取.*列/u, 'csv.project_columns'],
      [/只留下|仅保留|筛选|过滤/u, 'csv.filter_rows'],
      [/多少.*(?:行|记录)|行数|几条.*记录|记录总数/u, 'csv.row_count'],
      [/样例|样本.*行|检查结构/u, 'csv.inspect'],
    ],
  },
  {
    servers: ['hub_file'],
    match: /\bzip\b|压缩包/iu,
    actions: [
      [/(?:打包|压缩|创建|归档).*(?:校验|清单)|校验归档包/u, 'archive.create_checked_zip'],
      [/成员|列.*文件|里面.*(?:什么|有)|包内文件/u, 'archive.list_zip'],
      [/打包|压成|创建.*压缩包/u, 'archive.create_zip'],
      [/CRC.*校验|校验.*CRC/iu, 'archive.zip_crc_check'],
    ],
  },
  {
    servers: ['hub_document'],
    match: /文本|文档|\b(?:txt|markdown|utf-8)\b/iu,
    actions: [
      [/行数|多少行|词数|多少词|字数|多少字|字符数|多少字符/u, 'text.count'],
    ],
  },
  {
    servers: ['hub_video'],
    match: /视频|录像|录制|成片|交片|交付片|预览片|\bmp4\b/iu,
    actions: [
      [/查.*达标|交付质检|检查.*(?:规格|达标)|验收.*(?:画幅|帧率|时长)/u, 'video.check_delivery'],
      [/字幕.*(?:封|轨|嵌入)|(?:封|内挂).*字幕/u, 'video.mux_subtitles'],
      [/接触表|宫格|多帧.*(?:拼成|预览)/u, 'video.contact_sheet'],
      [/留黑边|画布|填充.*画幅|保持比例.*竖屏/u, 'video.fit_canvas'],
      [/顺序接成|拼接|合成.*一条|按顺序合并/u, 'video.concat_delivery'],
      [/静帧|单帧|抽帧|单张.*帧|截一帧/u, 'video.extract_frame'],
      [/消音|静音|移除.*音轨|去掉声音/u, 'video.mute'],
      [/裁切|裁剪.*片段|截取.*片段|另存.*(?:这段|片段)|那一截|剪出|时间段.*另存/u, 'video.trim_clip'],
      [/声音轨道|音轨.*(?:列|查|格式)|列.*音轨|颜色标签|色彩标签|色彩元数据/u, 'video.inspect'],
      [/编码.*(?:画幅|格式|长度)|探测|媒体信息/u, 'video.probe'],
      [/每秒.*帧|帧率|\bfps\b|像素数|分辨率|宽高|横纵像素/iu, 'video.inspect'],
      [/时长|播放多少秒|持续.*多久|几秒钟/u, 'video.duration'],
    ],
  },
  {
    servers: ['hub_audio'],
    match: /音频|\b(?:wav|mp3|m4a|flac|ogg)\b/iu,
    actions: [
      [/采样率|位深|采样深度|声道|采样格式|编码信息|声道布局/u, 'audio.inspect'],
    ],
  },
  {
    servers: ['hub_image'],
    match: /图片|照片|张图|大图|图像|图里|\b(?:png|jpeg|jpg|webp)\b/iu,
    actions: [
      [/缩略|等比缩|小预览图/u, 'image.thumbnail'],
      [/像素宽高|分辨率|图像大小|宽度.*高度|透明.*(?:边界|外框|占比|覆盖率)|颜色模式|EXIF/iu, 'image.inspect'],
      [/RGBA|取色|像素.*颜色|颜色.*坐标/iu, 'image.pixel'],
      [/调色板|主色|颜色分布/u, 'image.color_palette'],
      [/透明底.*背景|透明.*铺底|压平透明/u, 'image.flatten_alpha'],
    ],
  },
  {
    servers: ['playwright', 'chrome-devtools'],
    match: /浏览器|网页|页面|本机站点/u,
    actions: [
      [/控制台.*(?:错误|报错|日志)|页.*(?:报错|错误日志)/u, 'browser_console_messages'],
      [/截图|截屏|截下.*页/u, 'browser_take_screenshot'],
      [/无障碍树|页面结构|元素快照/u, 'browser_snapshot'],
      [/点击|点一下/u, 'browser_click'],
      [/打开|访问|跳转|切换到/u, 'browser_navigate'],
    ],
  },
  {
    servers: ['hub_file'],
    match: /文件|目录|文件夹/u,
    actions: [
      [/sha[- ]?256|哈希|文件摘要/iu, 'file.sha256'],
      [/总.*(?:空间|多大)|目录大小|文件夹大小/u, 'file.folder_size'],
      [/最大.*文件|文件.*最大|按体积排序/u, 'file.largest_files'],
      [/内容.*(?:相同|相等|一样)|比较.*两份|逐字节比对/u, 'file.compare'],
    ],
  },
]

/** Return English BM25 terms for a recognized Chinese business operation. */
export function expandBusinessQuery(query, server) {
  for (const domain of domains) {
    if ((server && !domain.servers.includes(server)) || !domain.match.test(query)) continue
    const action = domain.actions.find(([pattern]) => pattern.test(query))
    if (action) return { name: action[1], servers: domain.servers }
  }
  return undefined
}
