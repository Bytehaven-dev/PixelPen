# PixelPen AI Agent 接入指南（MCP + 无头 CLI + 实时桌面协同）

PixelPen 在单二进制底层内置了面向 AI Agent 的三层能力，无需额外安装 Python/Node 桥接依赖：

1. **嵌入式 stdio MCP Server（`pixelpen --mcp`）**：标准 JSON-RPC 2.0 协议，直接接入 Antigravity、Claude Code、Cursor、Codex 等支持 MCP 的客户端，内置 18 个工具与 2 个资源，且 `pixelpen_render_preview` 原生返回 `image/png` 让多模态模型实时看图校验。
2. **机器优先的无头 CLI（`pixelpen --cli`）**：支持创建、导入（含智能切图）、原子批量绘制与元数据编辑、高清预览渲染、深度诊断、自修复 Lint、宏执行、单工程/工作区批量导出与 `schema` 自描述。
3. **本地鉴权实时协同（Live Bridge）与外部变更安全热重载**：
   - 桌面端启动时在 `127.0.0.1` 随机端口开启本地桥接，生成带 256-bit 随机 Bearer Token 的会话文件 `live-session.json`（拒绝任何带 `Origin` 头的浏览器跨站请求）。
   - Agent 可通过 `pixelpen_live_stream` 实时作画，结束后一次撤销。也可通过 `pixelpen_live_apply_ops` 整批提交。
   - 若 Agent 直接修改磁盘上的 `.pxp` 文件：当前标签未修改时桌面端自动静默热重载；存在未保存更改时弹出右上角安全提示（可选择重新加载或保留当前）。

---

## 一、MCP 客户端配置示例

将 `<PixelPen可执行文件路径>` 替换为实际路径。Windows 安装版的常见路径是 `C:/Users/<你>/AppData/Local/PixelPen/pixelpen.exe`，macOS 是 `/Applications/PixelPen.app/Contents/MacOS/pixelpen`。在「帮助 → AI Agent 与 MCP 连接中心」选择客户端并点击「复制配置」，可直接取得当前程序的完整路径。下文的 `pixelpen` 命令假定该程序所在目录已加入 `PATH`。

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
| `pixelpen_art_guide` | 按题材取用像素美术工坊指导，无需打开工程，不改变画布 |
| `pixelpen_schema` | 返回完整 JSON Schema（30+ `AgentOp`、Lint 规则、宏步骤、导出目标） |
| `pixelpen_create_project` | 创建新 `.pxp` 工程（画布尺寸、FPS、帧数、图层、调色板） |
| `pixelpen_import_asset` | 导入 PNG、网格/智能切图精灵表（`smart-slice`）、GIF、Aseprite |
| `pixelpen_inspect` | 检查工程结构；支持 `deep: true` 像素/帧差分诊断与 `asciiFrame` 字符画导出 |
| `pixelpen_apply_ops` | 对磁盘 `.pxp` 原子执行批量绘制/调色板/图层/帧/元数据/FX 操作（支持 `dryRun`） |
| `pixelpen_render_preview` | 渲染无锯齿放大预览或联系表 PNG（可选像素坐标网格与 Hitbox/Pivot/Socket 叠层），原生返回 `image/png` |
| `pixelpen_validate` | 按规则检查工程。`autoFix: true` 会尝试量化可改像素、裁回越界判定框及重新同步。修复建议按违规类型提供 |
| `pixelpen_run_macro` | 执行宏管线（描边、去噪、自动裁切、生成法线、同步导出） |
| `pixelpen_export` | 导出到 Godot / Unity / Unreal / Tiled / LDtk / Aseprite / PNG / GIF / APNG / WebP |
| `pixelpen_batch_sync` | 默认同步目录内启用自动同步的预设。`allProfiles: true` 包含手动预设，`changedOnly: true` 跳过最新文件。输出重名或有任务失败时返回 `isError: true`，请逐项检查 `entries` |
| `pixelpen_export_bmfont` | 成对导出 BMFont 的 PNG 和 FNT。覆盖已有文件前需确认并传入 `overwrite: true`，命令行使用 `--overwrite` |
| `pixelpen_unify_assets` | 对素材执行尺寸、调色板和描边统一处理 |
| `pixelpen_live_inspect` | 检查打开的工程，包含未保存编辑、图层 ID、调色板、锚点和可选的局部像素网格 |
| `pixelpen_live_preview` | 返回当前画布的 PNG，传入 `ops` 可在副本上模拟绘制 |
| `pixelpen_live_status` | 查询运行中 PixelPen 桌面窗口的打开标签、当前帧与脏状态 |
| `pixelpen_live_stream` | 逐段绘制并保存分层草稿，支持中断恢复、主动取消和整次撤销 |
| `pixelpen_live_apply_ops` | 直接向运行中桌面画布注入 `AgentOp[]`（实时渲染 + 支持 `Ctrl+Z` 撤销） |

### 读取质检结果

调用 `pixelpen_validate` 后解析 `content[0].text` 中的 JSON。即使工具调用成功，也要检查报告的 `ok`，并逐个检查 `projects[].violations` 和 `projects[].truncated`。`truncated: true` 表示还有问题未列出。启用 `autoFix` 时，`fixes` 记录修复情况，仍可能留下违规项。

每条违规的 `suggestedOp` 都是可选的。比如 `{"rule":"requireFreshSync","suggestedAction":"batch-export"}` 提示重新导出，`{"rule":"enforcePaletteOnly","fixBlocked":"tileSource"}` 表示需要手动检查共享瓦片。`locked` 表示像素受到保护，`missingAlpha` 表示主色板没有透明度相同的替代色。以上示例仅列关键字段。没有可执行建议时，查看 `rule` 和 `message`，不要自行扩大修改范围。

---

## 二、直接操作当前画布

在桌面端打开「帮助 → AI Agent 与 MCP 连接中心」。选择客户端后复制配置，或点击「复制画布上下文」将当前标签、版本、帧和图层信息交给 Agent。也可以直接通过命令行连接运行中的桌面端。

### 像素美术工坊

连接中心复制或导出的 SKILL.md 和 `pixelpen://guide` 提供同一份绘画指导。只支持工具调用的客户端可以用 `pixelpen_art_guide` 按需读取专题。默认 `overview` 返回主指导。

主指导和专题文档采用 [CC BY-SA 4.0](../plugins/agent-skill/LICENSE.md)，内置试画《星糖药水》采用 [CC BY 4.0](../examples/LICENSE.md)。使用指导创作的原创作品可自由商用。分享指导文档本身或使用示例原画时，请按各自的许可保留署名和来源。

「导出 SKILL.md」适合只读主指导。「导出完整技能包」会生成 `pixelpen-studio.zip`，内含主指导、八篇专题、许可说明、许可全文和[安装指引](../plugins/agent-skill/INSTALL.md)。解压后请保留整个目录结构。

在「视图 → 画面对比与基准 → Agent 作画前后对比」里可以查看该标签最近一次完成的编辑。对比按帧 ID 配对，分别显示新增和删除的帧。自动保存或手动保存后仍可切换卷帘、像素差分和叠印。关闭标签、从磁盘重载或完成下一次 Agent 编辑时，旧对比会被清除或替换。

| 专题 | 适合解决的问题 |
| --- | --- |
| `overview` | 确认委托范围，区分显示失真、轮廓、遮挡和背景影响。总览提供专题键及完整包内的相对链接 |
| `character` | 依同向素体查比例、支撑与胸髋叠压，从掌心与接触判断手势，核对装备朝向和步态，精修眉眼、发束和关节 |
| `style` | 用同屏样本验证画法，分开判断画风与服装，检查手臂遮挡、披风、下摆和鞋型 |
| `light` | 核对色阶用途与合成颜色，诊断粘边、抖色、投影和局部照明 |
| `motion` | 追踪翻腕与换脚，按接触事件核对切向与滑步，按局部参照排查跨帧抖动 |
| `materials` | 按功能定形，成对结构先查对称，按光向分别受光，验证同套图标的辨识度 |
| `nature` | 组织自然形状、水面倒影和循环，区分挥动轨迹与命中反馈 |
| `projection` | 将地面站位换到目标镜头，核对透视、网格步长、落点和斜面文字 |
| `scenes` | 对照手摆与自动铺设，排查瓦片接缝、变体分布、场景动线和界面状态 |

无指定色板或其他风格要求时，整帧默认控制在 32 色以内。铺色后和精修完成前，用 `pixelpen_live_inspect` 携带同一 `tabId`、`streamId` 和 `deep: true`，按目标帧号查看 `project.frameDiagnostics` 中的 `uniqueColors`。省略 `streamId` 会读到已提交的版本。已保存的工程可用 `pixelpen_inspect` 的 `deep: true` 读取顶层 `frameDiagnostics`。统计按各层合成后可见的不同 RGBA 值计数，忽略全透明像素。色板长度仅表示可选色数。

从 1.7.0 起，`frameDiagnostics` 中的 `fourNeighborSuspects` 统计上下左右都透明的疑点，包含仅在对角相连的像素。`eightNeighborIsolated` 统计周围八格都透明的孤点。旧字段 `stray1pxPixels` 也改用八邻统计。需要复现旧版统计时请读取 `fourNeighborSuspects`。

成功开启实时绘图时，MCP 在首次响应中附上简短的 `artDirection`。后续每笔沿用同一上下文。用户指定的风格、素体和修改范围优先。只要求评图时直接读取现有图像，不开绘图任务。

`pixelpen_live_preview` 和 `pixelpen_render_preview` 都支持下列检视。对流式草稿使用同一对 `tabId` 和 `streamId`，结构和像素差异始终按原色计算。

| view | 判断内容 |
|---|---|
| `silhouette` | 按合成图的透明度看剪影与支撑关系。深色底用白影，其余用黑影。背景已铺满时改用灰度观察内部边界。 |
| `grayscale` | 对照受光、背光、遮挡和视觉焦点。 |
| `color` | 默认原色。用 `scale: 1` 看实际大小，再放大核对脸、手和脚。 |

预览响应的 `view` 表示实际使用的模式。旧版桌面端可能只返回原色并省略该字段。命令行的 `render-preview` 支持 `--view grayscale` 和 `--view silhouette`。

### 边生成边画

先右键工程标签，选择「指定为 Agent 作画标签」和「复制此标签的作画指令」。将指令与作画要求一起交给已连接的 Agent。已使用旧版的客户端需要将 MCP 启动路径改为本版程序，重启对应的 MCP 连接，确认工具列表包含 `pixelpen_live_stream`。

| 指令来源 | 什么时候落笔 |
|---|---|
| 普通 MCP 客户端 | 每次 `pixelpen_live_stream` 调用携带的一小段指令通过检查后立即显示。同一次调用内，客户端还在生成的参数不会发给 PixelPen |
| 能读取模型增量文本的客户端 | 将文本片段直接送进 `pixelpen --cli live-stream`，每个绘图对象的右花括号到达时即处理。无需等待下一个逗号、数组闭合或模型输出结束 |
| 整批编辑 | `pixelpen_live_apply_ops` 接收完整批次。连接中心的「批量回放速度」只影响这条路径 |

**MCP 分段作画**

以下每一行都是一次独立的 `pixelpen_live_stream` 工具调用。将 T、S 和版本号替换为实际值。开始时可直接带第一笔。拿到上一段应答后，将返回的 `nextSeq` 作为下一次 `append` 或 `finish` 的 `seq`。

```jsonl
{"action":"begin","tabId":"T","expectedRevision":0,"label":"画一颗星"}
{"action":"append","tabId":"T","streamId":"S","seq":1,"ops":[{"op":"drawLine","x0":4,"y0":8,"x1":12,"y1":8,"color":"#ffe496"}]}
{"action":"append","tabId":"T","streamId":"S","seq":2,"ops":[{"op":"drawLine","x0":8,"y0":4,"x1":8,"y1":12,"color":"#fffbc9"}]}
{"action":"finish","tabId":"T","streamId":"S","seq":3}
```

- 支持 `drawLine`、`drawGrid`、`setPixels`、`drawRect`、`drawEllipse`、`floodFill`、`clearRect`。每次最多 256 条。建议画完一小部分就发出，长网格按行拆开并更新 y。修改图层结构、帧或尺寸可在流式作画前后单独提交。
- 画布、辅助画布、时间轴和图层面板按已接收的笔画更新。时间轴按帧显示合成图，矩阵显示内容和关联关系。图层缩略图始终对应当前编辑帧，跨帧落笔时会标出目标帧号。帧号旁的小铅笔标出落笔位置。点击时间轴标题旁的定位按钮可展开并滚动到这一帧。点击实时预览里的「跟随 Agent 作画帧」可查看落笔帧，编辑帧、图层和选区保持原样。跟随默认关闭，按标签记住选择。
- 目标图层和上级组都须可编辑。锁定透明度时，笔画跳过全透明像素并沿用原有透明度。当前选中组或其他非光栅层时，请用 `layer` 指定可绘制图层。
- 同一个标签同时只接收一条流。多标签可并行。第一笔之前显示「等待落笔」，之后显示已接收的绘图指令数。状态中的 `drawing.mode` 为 `stream`，`opCount` 为指令数，未知总量时 `percent` 为空。
- 可随时把 `tabId` 和 `streamId` 同时传给 `pixelpen_live_inspect` 或 `pixelpen_live_preview` 读取草稿，根据实际画面决定下一笔。省略 `streamId` 读取上次提交的工程。
- 带绘图指令的 `begin` 和每次 `append` 都会先把完整的分层、多帧草稿原子写入本地恢复目录，再显示笔画并返回成功。每条流使用独立的 `recoveryId`，与原工程、普通定时快照互不覆盖。关闭定时快照后仍生效。`live_status` 中的 `drawing.savedOpCount` 是已暂存的绘图指令数。写入失败会返回 `DRAFT_SAVE_FAILED`，本段未接收，序号不前进，先检查磁盘和流状态。
- 作画中按 Ctrl+S 或「另存为」可将当时的画面另存为独立的 `.pxp` 副本，选文件时绘制继续。点击「应用并结束」或调用 `finish`，整次作画可以一次撤销。若提交前后工程内容完全相同，返回 `changed: false`，版本号保持不变，跳过撤销记录和自动写回。若原工程已经保存、没有其他未保存更改，且磁盘版本仍匹配，会自动写回原文件。其余情况立即保存恢复副本。自动写回不会触发导出或同步。
- 作画期间可切换帧、图层和工程，也可以平移或按当前采样范围取色。未指定帧或图层的笔画沿用开始作画时的目标。完成后，编辑器停留在你正在查看的位置。
- 连续 3 分钟没有新指令时，已画部分会保留在原标签和恢复副本中，不写回原文件。在目标画布手动修改、关闭目标或改为只读时，流会中断，已暂存的草稿可从「工程还原点」（Ctrl+Alt+R）→「待恢复」打开。异常退出后，在「恢复上次工作区」中选择「Agent 作画草稿」，以未保存副本打开。
- 点击「停止并保留草稿」会中断作画，原工程保持不变。可从「工程还原点」→「待恢复」打开已暂存的草稿。
- 点击「丢弃草稿，保留原图」或调用 `{"action":"cancel","tabId":"T","streamId":"S"}` 会清理本次流的草稿。清理失败时返回 `DRAFT_CLEAR_FAILED`，可检查待恢复列表。
- 按住鼠标取色时，按 Esc 只取消本次取色，松开鼠标不会改色，Agent 继续作画。画布没有正在进行的手势时，单独按 Esc 会丢弃当前标签的 Agent 草稿。
- 重复或乱序提交返回 `OUT_OF_ORDER`。错误指令不会覆盖前面成功的部分。收到 `CANCELLED` 应停止，尤其不要在另一个活动标签上自动新开一条流。

每次成功调用都返回 `autosave.kind`。若同时返回 `autosave.error`，需告知用户具体的保存问题和仍可恢复的位置。只有 `project` 表示已经写回原文件。

| `autosave.kind` | 保存结果 |
| --- | --- |
| `draft` | 已暂存独立的 Agent 草稿，返回 `recoveryId`。结束时若常规保存失败，也会保留这份草稿 |
| `project` | 已写回原 `.pxp` |
| `recovery` | 已保存当前标签的恢复副本，返回 `recoveryId`。按 Ctrl+S 可正式保存工程 |
| `none` | 没有需要保存的新内容，例如空的 `begin` |
| `discarded` | 主动取消，草稿已清理 |

**直接接收模型输出**

启动 `pixelpen --cli live-stream --tab-id T --expected-revision 0`，在进程的标准输入写 UTF-8 文本。可省略目标，让编辑器在开始时使用指定标签或当前标签。只传模型的绘图文字增量，剥离供应商的事件外壳和 Markdown 围栏。单条输入流上限为 16 MiB。

下面的 Python 示例将上游返回的文本增量依次写入子进程。提示模型输出纯 JSON 数组，每个元素是一条绘图指令。将实际程序路径、检查得到的标签 ID、版本号和模型的文本迭代器传入函数。

```python
import json, subprocess

def draw(executable, tab_id, revision, deltas):
    command = [executable, "--cli", "live-stream", "--tab-id", tab_id,
               "--expected-revision", str(revision)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            for delta in deltas:
                proc.stdin.write(delta.encode("utf-8"))
                proc.stdin.flush()
        finally:
            proc.stdin.close()
        response = json.load(proc.stdout)
        if proc.wait() != 0:
            raise RuntimeError(response["error"])
        return response
```

数组的 `]` 表示提交。另一种写法是每行发一条指令，最后单独发 `{"action":"finish"}` 提交或 `{"action":"cancel"}` 丢弃。两种写法都不需要等到 EOF。输入在完成前截断或解析失败时，编辑器会保留已确认的草稿，可从「待恢复」打开。若命令行进程被强制终止，仍可在软件中结束作画或主动丢弃，闲置超时将自动保留已画部分。

### 整批编辑与预览

需要整体模拟、修改工程结构或控制回放速度时，使用以下流程。

1. 调用 `pixelpen_live_status`，用 `session.tabs[].tabTitle` 对照界面上的标签名，重名时核对文件路径。将该项的 `id` 作为后续请求的 `tabId`。确认 `session.activeTabId`、`session.tabs` 和 `session.readOnly`。省略目标时优先使用 `session.agentTabId` 指定的标签，未指定时使用收到请求时的活动标签。如果同时指定 `tabId` 和 `path`，两者必须匹配。
2. 调用 `pixelpen_live_inspect`，例如 `{"tabId":"替换为标签 ID","region":{"frame":0,"layer":"layer-1","x":4,"y":4,"w":8,"h":8}}`。记录返回的 `tabId` 和 `revision`。在 `project` 中查看 `activeLayerId`、`activeFrame`、`layers`、`palette`、`pivot`。传 `deep:true` 可读取逐帧诊断。
3. 调用 `pixelpen_live_preview`，传入下方示例的参数。预览使用已完成编辑的内存快照，未落笔的笔画和悬浮选区不在内。可加 `grid`、`scale`、`checker`、`overlays` 或 `contactSheet`。不传 `ops` 时返回原画。模拟结果的 `report.visualDiff` 按预览帧给出合成画面实际变化的像素数 `changedPixels` 和边界 `bbox`，不统计网格或辅助标记。新帧和画布缩放会返回 `reason`，不做错误的逐像素比较。模拟和 `dryRun` 都不写盘、不产生撤销记录。
4. 确认效果后，将同一批 `ops`、`tabId` 和 `expectedRevision` 交给 `pixelpen_live_apply_ops`。可另传 `label` 作为撤销记录名称，或用 `dryRun:true` 仅检查批次。响应中的 `changed`、`previousRevision` 和 `revision` 表示编辑器确认的结果。一次有效批量提交对应一次撤销，工程由用户自行保存。

```json
{
  "tabId": "替换为标签 ID",
  "expectedRevision": 0,
  "ops": [
    {"op":"drawGrid","frame":0,"layer":"layer-1","x":4,"y":4,"rows":[".a.","aba",".a."],"legend":{".":null,"a":"#38b764","b":"#ffffff"}}
  ]
}
```

请替换示例的目标 ID、版本和图层。坐标和帧号从 0 开始。切换帧和图层不会递增文档版本，因此每个绘制操作都应明确指定 `frame` 和 `layer`。若返回 `REVISION_CONFLICT`、`TARGET_CHANGED` 或超时，先重新读取画布再决定如何修改。旧客户端仍可省略版本检查。

**局部像素**  在 `project.region` 中读取 `rows` 和 `legend`，可直接配合 `x`、`y` 重用到 `drawGrid`。指定光栅层 ID 时读取原始 RGBA，省略时读取合成图。矩形须在画布内，最多 4096 像素。`#00000000` 会清除像素，`null` 会跳过该位置。磁盘工具 `pixelpen_inspect` 也支持 `region`，`pixelpen_render_preview` 支持模拟 `ops`。

**只读范围**  “本次会话只读”默认关闭，打开后所有标签仍可实时检查、预览和试运行，实时提交返回 `READ_ONLY`。窗口重启后重置。此开关不限制磁盘工具和其他进程的文件权限。

**CLI 等价用法**  将上面的 JSON 保存为 UTF-8 的 `edit.json`，也可用 `--request -` 从标准输入传入相同的 MCP 参数对象。以下示例适用于已配置 PATH 的终端。

```bash
pixelpen --cli live-status
pixelpen --cli live-inspect
pixelpen --cli live-preview --out before.png
pixelpen --cli live-preview --request edit.json --out proposed.png
pixelpen --cli live-apply-ops --request edit.json
```

### 指定标签并观看作画

点击桌面版顶栏的「Agent」打开连接中心，或从「帮助 → AI Agent 与 MCP 连接中心」进入。作画时，顶栏显示正在作画的标签数，点击连接中心中的任务可跳到对应标签查看进度。切换标签不会改变已开始的任务。终端 PATH 命令和本地端口在「终端与连接信息」中。

连接中心打开后会每 5 秒刷新一次本地实时桥接状态，也可以点击刷新按钮立即检查。连接详情会显示 PixelPen 版本、本地端口、最近检查时间和会话文件位置。存在多个 Agent 作画任务时，每个任务行都可以直接跳转查看，或停止任务；实时流会保留已经落笔的草稿，批量回放会取消当前播放并保留原图。

想先体验效果，可以点「在新标签试画」。内置示例会模拟逐条发送绘图指令。编辑器会在独立的 32×32 新标签里绘制「星糖药水」，无需连接外部模型，已有项目和指定的作画标签保持不变。试画时可以切到别的标签，观察进度，再切回查看结果。

- 右键目标工程标签，选择「指定为 Agent 作画标签」，或在连接中心的「作画标签」下拉菜单中选择。图钉标记当前指定的标签。关闭该标签或退出编辑器后解除指定。
- 使用「复制此标签的作画指令」将标签 ID 交给 Agent。建议每次显式传 `tabId` 和 `expectedRevision`。显式标签 ID 或文件路径优先。请求一旦收到，切换、重排或重新指定标签都不会改变这次任务的目标。
- 流式绘制时显示实时笔数，整批回放时标签显示「正在作画」和进度，画布显示笔尖位置。可同时编辑其他标签。后台完成会标记「已画好」，切回该标签后清除提示。`pixelpen_live_status` 中相应的 `session.tabs[].drawing` 提供任务名称和进度。
- 整批回放时，当前标签的快进按钮可立即提交，停止按钮或 Esc 取消整批。后台任务也能通过标签右键菜单完成或取消。回放期间手动在目标画布落笔会取消这次回放。流式作画中途手动接管时，已确认的草稿留在恢复目录。Agent 收到 `CANCELLED` 后应停止，不能自动重试。
- 连接中心提供即时、0.5×、1×、2× 四档。默认 1×，系统要求减少动态效果时默认即时。`pixelpen_live_apply_ops` 和 `live-apply-ops` 支持可选 `durationMs`（0 到 12000 毫秒），0 表示立即完成，桌面选择即时始终优先。返回 `playback` 为 `completed`、`skipped` 或 `instant`。作画中工程与撤销栈保持原样，提交成功后可用一次 Ctrl+Z 撤销。
- 整批回放按收到的批次模拟。支持 `drawGrid`、`setPixels`、`drawLine`、`drawRect`、`drawEllipse`、`floodFill` 和 `clearRect`。回放过程中，画布显示当前帧的笔迹，时间轴和图层缩略图随进度刷新。新增帧、图层等结构变更在提交后生效。含画布尺寸变更或自动裁剪的批次、超过 524288 次有效像素写入或 4096 个绘制单元的批次直接提交。预览和试运行不会触发作画。

## 三、无头 CLI 常用命令

```bash
# 查看完整机器可读 Schema，cliCommands 与 --help 共用 18 条命令说明
pixelpen --cli schema

# 创建 32x32、4 帧角色工程
pixelpen --cli new hero.pxp --width 32 --height 32 --frames 4 --fps 8

# 智能切片按八邻连通分帧，每帧 125 ms，超过 512 帧时请先拆图
pixelpen --cli import-image raw_sheet.png --out hero.pxp --mode smart-slice

# 原子执行像素绘制/描边/元数据操作（支持 --ops - 从 stdin 读取，支持 --dry-run 预演）
pixelpen --cli apply-ops hero.pxp --ops ops.json

# 渲染带像素坐标尺、网格和 Hitbox/Pivot 叠加的联系表预览图
pixelpen --cli render-preview hero.pxp --out preview.png --contact-sheet --scale 6 --grid --overlays

# 深度像素诊断 + 导出第 0 帧调色板字符画
pixelpen --cli inspect hero.pxp --deep --ascii-frame 0

# 规范检查并自动修复（量化超调色板像素、裁回越界判定框、刷新过期同步）
pixelpen --cli validate ./assets --rules rules.json --fix

# 导出到 Godot 4 / Unity 2D
pixelpen --cli export hero.pxp --target godot-spriteframes --out ./godot/sprites --trim --dedup
```

### 处理 CLI 失败

自动化脚本可以加 `--json-errors`。先检查进程退出码，再按命令解析标准输出。`hint` 是可选字段，输出写入失败时还要检查标准错误。下表只列出判断结果所需的字段。

| 情况 | 退出码 | 输出示例 |
|---|---|---|
| `export` 缺少工程参数 | 2 | `{"ok":false,"success":false,"code":"invalid_args","error":"Expected a .pxp project path."}` |
| 导出前无法找到预设 | 1 | `{"ok":false,"success":false,"code":"export_failed","error":"The project has no saved export profiles."}` |
| 其他工作流执行异常 | 1 | `{"ok":false,"success":false,"code":"workflow_failed","error":"…"}` |
| `export --all-profiles` 中部分预设失败 | 1 | `[{"profileId":"a","success":true},{"profileId":"b","success":false,"error":"…"}]` |

`export` 进入预设执行阶段后会返回结果数组。逐项检查 `success`、`files` 和 `error`，部分输出可能已经写入。`validate` 返回的报告使用 `success` 和 `projects`，存在违规或报告被截断时也会返回非零退出码。
