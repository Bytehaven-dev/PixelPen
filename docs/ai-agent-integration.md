# PixelPen AI Agent 接入指南（MCP + 无头 CLI + 实时桌面协同）

PixelPen 在单二进制底层内置了面向 AI Agent 的三层能力，无需额外安装 Python/Node 桥接依赖：

1. **嵌入式 stdio MCP Server（`PixelPen --mcp`）**：标准 JSON-RPC 2.0 协议，直接接入 Antigravity、Claude Code、Cursor、Codex 等支持 MCP 的客户端，内置 12 个工具与 2 个资源，且 `pixelpen_render_preview` 原生返回 `image/png` 让多模态模型实时看图校验。
2. **机器优先的无头 CLI（`PixelPen --cli`）**：支持创建、导入（含智能切图）、原子批量绘制与元数据编辑、高清预览渲染、深度诊断、自修复 Lint、宏执行、单工程/工作区批量导出与 `--schema` 自描述。
3. **本地鉴权实时协同（Live Bridge）与外部变更安全热重载**：
   - 桌面端启动时在 `127.0.0.1` 随机端口开启本地桥接，生成带 256-bit 随机 Bearer Token 的会话文件 `live-session.json`（拒绝任何带 `Origin` 头的浏览器跨站请求）。
   - Agent 可通过 `pixelpen_live_status` / `pixelpen_live_apply_ops` 直接将操作注入当前打开的画布，所有改动即时可见并自动进入 `Ctrl+Z` 撤销历史。
   - 若 Agent 直接修改磁盘上的 `.pxp` 文件：当前标签未修改时桌面端自动静默热重载；存在未保存更改时弹出右上角安全提示（可选择重新加载或保留当前）。

---

## 一、MCP 客户端配置示例

将 `<PixelPen可执行文件路径>` 替换为你的安装路径（例如 Windows `C:/Users/<你>/AppData/Local/PixelPen/PixelPen.exe` 或 macOS `/Applications/PixelPen.app/Contents/MacOS/PixelPen`）：

```json
{
  "mcpServers": {
    "pixelpen": {
      "command": "<PixelPen可执行文件路径>",
      "args": ["--mcp"]
    }
  }
}
```

### MCP 内置工具一览

| 工具名 | 能力说明 |
|---|---|
| `pixelpen_schema` | 返回完整 JSON Schema（30+ `AgentOp`、Lint 规则、宏步骤、导出目标） |
| `pixelpen_create_project` | 创建新 `.pxp` 工程（画布尺寸、FPS、帧数、图层、调色板） |
| `pixelpen_import_asset` | 导入 PNG、网格/智能切图精灵表（`smart-slice`）、GIF、Aseprite |
| `pixelpen_inspect` | 检查工程结构；支持 `deep: true` 像素/帧差分诊断与 `asciiFrame` 字符画导出 |
| `pixelpen_apply_ops` | 对磁盘 `.pxp` 原子执行批量绘制/调色板/图层/帧/元数据/FX 操作（支持 `dryRun`） |
| `pixelpen_render_preview` | 渲染无锯齿放大预览或联系表 PNG（可选像素坐标网格与 Hitbox/Pivot/Socket 叠层），原生返回 `image/png` |
| `pixelpen_validate` | 规范检查（含每条违规的 `suggestedOp`），支持 `autoFix: true` 自动量化/裁回判定框/重同步 |
| `pixelpen_run_macro` | 执行宏管线（描边、去噪、自动裁切、生成法线、同步导出） |
| `pixelpen_export` | 导出到 Godot / Unity / Unreal / Tiled / LDtk / Aseprite / PNG / GIF / APNG / WebP |
| `pixelpen_batch_sync` | 增量或全量同步整个项目目录 |
| `pixelpen_live_status` | 查询运行中 PixelPen 桌面窗口的打开标签、当前帧与脏状态 |
| `pixelpen_live_apply_ops` | 直接向运行中桌面画布注入 `AgentOp[]`（实时渲染 + 支持 `Ctrl+Z` 撤销） |

---

## 二、无头 CLI 常用命令

```bash
# 查看完整机器可读 Schema
PixelPen --cli schema

# 创建 32x32、4 帧角色工程
PixelPen --cli new hero.pxp --width 32 --height 32 --frames 4 --fps 8

# 导入外部 AI 生成的精灵表并智能切帧
PixelPen --cli import-image raw_sheet.png --out hero.pxp --mode smart-slice

# 原子执行像素绘制/描边/元数据操作（支持 --ops - 从 stdin 读取，支持 --dry-run 预演）
PixelPen --cli apply-ops hero.pxp --ops ops.json

# 渲染带像素坐标尺、网格和 Hitbox/Pivot 叠加的联系表预览图
PixelPen --cli render-preview hero.pxp --out preview.png --contact-sheet --scale 6 --grid --overlays

# 深度像素诊断 + 导出第 0 帧调色板字符画
PixelPen --cli inspect hero.pxp --deep --ascii-frame 0

# 规范检查并自动修复（量化超调色板像素、裁回越界判定框、刷新过期同步）
PixelPen --cli validate ./assets --rules rules.json --fix

# 导出到 Godot 4 / Unity 2D
PixelPen --cli export hero.pxp --target godot-spriteframes --out ./godot/sprites --trim --dedup
```

提示：任何命令附加 `--json-errors` 可确保参数错误或导出异常也输出统一 JSON 信封 `{ ok, code, error, hint }`。
