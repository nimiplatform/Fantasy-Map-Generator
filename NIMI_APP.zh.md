# 奇幻地图生成器 · Fantasy Map Generator

面向 Nimi 桌面端与 Hosted Web 适配的 Azgaar 奇幻地图生成器（Fantasy Map Generator）。你可以程序化生成大陆、气候、河流、文化、国家、城镇、宗教、商路与纹章，并结合 Nimi AI 生成基于实时地图数据的世界观设定、可选地标/徽章画作，以及将完整 `.map` 世界存档保存到你的 Nimi PC。

## 快速上手

1. 打开应用即可直接进入交互式奇幻世界地图——无需先登录即可完整使用程序化制图、图层切换、高程与各类实体编辑，以及本地 `.map`、SVG、PNG、JPEG、GeoJSON 和 JSON 导出。
2. 点击左上角菜单箭头（快捷键 **Tab**）切换图层、调整地图风格、打开各实体编辑器，或按 **F2** 生成全新世界。
3. 需要基于当前地图数据生成世界史、城镇志、外交简报或 NPC 设定时，可在**工具 -> AI 设定**、笔记编辑器的 **AI** 按钮或右下角**助手**气泡中发起生成；需要为选中的城镇、国家或标记生成风景/纹章插画时，点击对应编辑器中的 **AI 画作**按钮或**工具 -> AI 画作**。
4. 需要将当前世界归档到 Nimi PC 或从 Nimi PC 恢复存档时，打开 **保存 -> Nimi PC** 或 **加载 -> Nimi PC 世界存档**。

## 模型配置

所有模型路由与凭据均由你 Nimi PC 上的 Nimi Center 统一托管，本应用不会索取或保存任何第三方 API Key：

- **AI 世界观与设定（`lore`，AI 文本必选）：** 驱动流式 AI 世界观设定对话框与交互式地图助手（支持读取实时地图状态、提出修改提案与世界观问答）。
- **场景与徽章画作（`art`，可选）：** 按需为选中的城镇、国家、标记或区域生成风景图、纹章或插画；未配置时不影响纯制图与文本设定生成。

## 数据处理与存储

- **访客预览模式（未连接 Nimi）：** 地图编辑、浏览器快速保存与自动保存仅保留在本地浏览器 IndexedDB 或你手动下载的 `.map` 文件中，不会上传到 Nimi PC。
- **Nimi PC 世界存档（连接后）：** 点击保存到 **Nimi PC** 会将压缩后的 `.map.gz` 完整世界快照写入 Nimi PC Runtime 托管资源存储（`storage.assets`），并通过校验和与原子清单（`fmg/v1/archive-index.json`）管理，不受 256 KiB JSON 文档上限限制。
- **本地存档与 Nimi PC 隔离：** 浏览器本地存档绝不会静默合并到已登录账号的 Nimi PC 世界存档中；需要归档到 Nimi PC 时，随时在 **保存 -> Nimi PC** 中手动保存即可。
- **断线、退出登录、撤权或切换账号：** 临时断线仅中止在途的 AI 请求，不会清空当前地图、笔记或编辑中的世界观设定；显式退出登录、撤权或切换账号时会中止在途 AI 任务并清空内存中的 Nimi PC 存档列表缓存。

## 已知限制

- **前台会话执行：** 地图渲染、导出与 AI 生成均在当前应用窗口内进行；关闭或刷新页面会中止在途 AI 请求。
- **桌面端与网页端分区独立：** Desktop（`managed-web`）与 Hosted Web（`web`）在 Nimi Runtime 中拥有独立存储分区；跨端迁移世界可使用标准 `.map` 文件导出与导入。
- **断线状态透明：** 与 Nimi PC 断开连接时，存档操作会明确提示未连接，绝不会误报已保存；本地 `.map` 下载始终可用。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/Fantasy-Map-Generator
- 问题反馈与支持：https://github.com/nimiplatform/Fantasy-Map-Generator/issues
- 上游项目（MIT）：https://github.com/Azgaar/Fantasy-Map-Generator
