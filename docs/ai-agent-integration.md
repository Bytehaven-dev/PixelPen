# PixelPen AI Agent 接入指南（MCP + 无头 CLI + 实时桌面协同）

## 从 PixelPen 配置助手

1. 打开 **Agent → 客户端配置**，核对「当前程序」指向日常使用的 PixelPen。选中要接入的客户端，点「一键配置」。以后仍然在这个客户端中下绘画任务。
2. 如果显示「旧路径」，点「更新路径」核对新旧程序。确认后只改启动路径。保留 `--mcp` 参数，端口由桌面程序自动分配。
3. 按提示重连 MCP 或重启客户端。点「验证连接」启动本机自检，通过后复制验证指令，在 5 分钟内发给所选客户端。没有打开工程也能验证。

| 客户端 | 默认个人配置 | 选择范围 |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` | 同一主机及配置目录下的桌面端、CLI 和 IDE 共用一项。可通过 `CODEX_HOME` 指定目录。 |
| Antigravity | `~/.gemini/config/mcp_config.json` | 检测到旧配置目录下也有同名文件时，请先在客户端核对实际位置。 |
| DeepSeek Harness | `~/.dsh/profiles/<profile>/cordis.patch.yml` | 选择已初始化的桌面版或 Web 版。支持 `DSH_HOME`。遇到全局同名服务、复杂补丁或无法确认兼容性的版本时，使用客户端设置。 |

自动配置使用本机个人配置。启用或禁用服务、修改项目配置与远程主机设置，请在相应客户端操作。展开客户端名称，可以检查文件位置。退出本次 PixelPen 之前，可点「撤销本次配置」还原此次更改。若文件已被其他程序更改，请重新检测并核对内容。

「已配置」表示个人配置中的启动项匹配。「已验证」表示接到与本次指令、客户端类别及版本相符的只读请求。客户端名称由助手端上报，DSH 桌面版和 Web 版共用同一类别，验证指令应发给选择的配置档。验证指令一次有效，普通查询不会使其他客户端变成已验证。

将「复制只读检查」的内容发给助手。返回的 `version` 是桌面版本，`mcpVersion` 是处理这次查询的 MCP 进程版本。旧版可能只返回前者。即使工具数量相同，也要核对启动路径和版本。切换窗口后若默认指向另一实例，先确认目标窗口及标签，再发绘制请求。

「本地服务已就绪」表示本机服务已启动，连接信息指向当前窗口。「全局最近查询」记录一次状态请求，「最近通信」按客户端类别显示近 5 分钟内上报的版本。命令行或旧客户端可能没有版本，历史记录也不能证明仍在线。Windows 下可识别的旧进程数量只供排查，不能代替该客户端的验证回复。

升级后先看「客户端配置」。旧路径需要核对后点「确认更新路径」。路径已经正确时，无需重复写入配置。在原客户端重连 PixelPen、刷新工具列表，再点「重新验证」，将指令发给同一个客户端。若版本不同，状态中的 `connectionNotice.code` 为 `MCP_VERSION_MISMATCH`。先完成或保留现有草稿，再重连。PixelPen 不会主动结束客户端的进程。

PixelPen 在单二进制底层内置了面向 AI Agent 的三层能力，无需额外安装 Python/Node 桥接依赖：

1. **嵌入式 stdio MCP Server（`pixelpen --mcp`）** 支持新版逐请求协议和旧版握手，直接接入 Antigravity、Claude Code、Cursor、Codex 等支持 MCP 的客户端。内置 22 个工具、4 个固定资源和 2 个资源模板，支持工具注解、`structuredContent`、进度通知、请求取消与并发工具调用。`pixelpen_render_preview` 原生返回 `image/png` 供多模态模型实时看图校验。
2. **机器优先的无头 CLI（`pixelpen --cli`）**：支持创建、导入（含智能切图）、原子批量绘制与元数据编辑、高清预览渲染、深度诊断、自修复 Lint、宏执行、单工程/工作区批量导出与 `schema` 自描述。
3. **本地鉴权实时协同（Live Bridge）与外部变更安全热重载**：
   - 桌面端启动时在 `127.0.0.1` 随机端口开启本地桥接，生成带 256-bit 随机 Bearer Token 的会话文件 `live-session.json`（Unix 0600；Windows 用 `icacls` 收紧到当前用户），拒绝任何带 `Origin` 头的浏览器跨站请求。
   - Agent 可通过 `pixelpen_live_stream` 实时作画，结束后一次撤销。也可通过 `pixelpen_live_apply_ops` 整批提交。
   - 若 Agent 直接修改磁盘上的 `.pxp` 文件：当前标签未修改时桌面端自动静默热重载；存在未保存更改时弹出右上角安全提示（可选择重新加载或保留当前）。

---

## 一、MCP 客户端配置示例

需要手动添加服务时，打开「Agent → 客户端配置 → 手动配置与其他客户端」，选择客户端并复制片段。已有同名配置时请保留自定义限制和其他服务。配置生效后，点「复制只读检查」并把指令发给助手，核对它实际读到的工程、帧、图层和版本。「试画内置示例」可在新标签演示作画，无需外部助手。

锁定标签或开启会话只读后，从连接中心或标签右键复制的指令会请求只读评审。若系统拒绝写入剪贴板，可在弹出的文本框中手动复制全文。

将 `<PixelPen可执行文件路径>` 替换为实际路径。Windows 安装版的常见路径是 `C:/Users/<你>/AppData/Local/PixelPen/pixelpen.exe`，macOS 是 `/Applications/PixelPen.app/Contents/MacOS/pixelpen`。「当前程序」旁的复制按钮可取得完整路径。下文的 `pixelpen` 命令假定该程序所在目录已加入 `PATH`。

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
| `pixelpen_art_guide` | 按需补读 1–3 篇绘画专题。桌面未启动时也能独立读取总览和专题，默认中文 |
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
| `pixelpen_live_preview` | 返回当前画布的 PNG，传入 `ops` 可在副本上模拟绘制；支持 `region` 局部放大、`onionSkin` 洋葱皮和三种 `view` |
| `pixelpen_live_compare` | 返回前后对比 PNG（左为基准、右为当前）与 `visualDiff` 报告，基准为上一提交版本、流开始前文档或 `baselinePath` |
| `pixelpen_live_open` | 将磁盘 `.pxp` 在桌面端打开为标签页并返回 `tabId`（已打开的同路径标签直接复用） |
| `pixelpen_live_create` | 在当前窗口新建未保存的像素画、动画或 3D 材质标签，返回 `tabId` 和 `revision` |
| `pixelpen_live_status` | 实时任务先调用此工具。查询桌面标签、当前帧与未保存状态，成功时在 `artGuide.guide` 中附上完整绘画总览 |
| `pixelpen_live_stream` | 单笔或同画布多笔协作。逐段保存分层草稿，支持单独停笔、心跳保活、中断恢复和整次撤销 |
| `pixelpen_live_control` | 通过 `operationId` 查询结果或撤回一个请求，通过 `tabId` 与 `streamId` 停止整段作画并保留已接收的草稿 |
| `pixelpen_live_apply_ops` | 直接向运行中桌面画布注入 `AgentOp[]`（实时渲染 + 支持 `Ctrl+Z` 撤销） |

### 协议版本与客户端能力

桌面与 MCP 的应用版本（如 `1.7.5`）和协议日期分别核对。升级桌面后仍可沿用 `pixelpen --mcp` 与自动端口。

- 按 [MCP 版本协商规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)，`2026-07-28` 客户端可先发 `server/discover`。每次请求都在 `params._meta` 里声明协议版本和客户端能力，建议同时附上客户端名称和版本。结果里的 `_meta["io.modelcontextprotocol/serverInfo"]` 标明实际处理请求的程序版本。
- 旧客户端用 `initialize` 协商，默认 `2025-11-25`，也接受 `2025-06-18`、`2025-03-26` 与 `2024-11-05`。等待初始化回复后再发送 `notifications/initialized`。无需更换现有工具名。

以下是开启画布表单和后台任务的新版请求示例。只声明客户端实际支持的能力，两者都不支持时将 `clientCapabilities` 的值设为 `{}`。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "server/discover",
  "params": {
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { "name": "example-client", "version": "1.0" },
      "io.modelcontextprotocol/clientCapabilities": {
        "elicitation": { "form": {} },
        "extensions": { "io.modelcontextprotocol/tasks": {} }
      }
    }
  }
}
```

**新建画布时补问参数**　用户已经要求绘制或新建，但尺寸或类型尚不明确时，调用 `pixelpen_live_create` 并传 `askUser: true`，保留原有的 `intent`、目标标签快照和操作 ID。按[多轮请求规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)，收到 `resultType: "input_required"` 后显示 `inputRequests.canvas`。默认中文，`_meta["openai/locale"]` 以 `en` 开头时使用英文。

在同一 MCP 进程用新的 JSON-RPC ID 重试原请求，保持工具名、参数和客户端信息不变。在 `params` 下回传一次性 `requestState` 和 `inputResponses.canvas`。接受时填 `action: "accept"`，在 `content` 里给出 `kind`、`width`、`height`，仅动画还要给出 `frames`。拒绝或取消时只回传 `action: "decline"` 或 `"cancel"`。表单 5 分钟后过期，最多同时保留 32 份。提交后仍执行桌面端校验与确认。客户端不支持表单时，先在对话里问清参数，再省略 `askUser` 直接调用。

**后台任务**　声明 [Tasks 扩展](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) 后，`pixelpen_export`、`pixelpen_export_bmfont`、`pixelpen_batch_sync`、`pixelpen_run_macro`、`pixelpen_unify_assets` 和带有效 `operationId` 的 `pixelpen_live_stream` 收尾操作（`finish`）可返回 `resultType: "task"`。普通落笔仍按顺序返回结果。每次调用都要同时处理直接完成的情形。

- 使用返回的 `result.taskId`，按 `pollIntervalMs` 间隔查询 `tasks/get`。查询、更新和取消都要在各自的请求里声明 Tasks 能力。状态为 `completed` 时检查内层工具结果的 `isError`。画布表单在任务开始前完成，无需用 `tasks/update` 回复。
- 用 `tasks/cancel` 请求停止，收到回执后仍需查询最终状态。已经写完的文件不会回滚。任务记录仅在本次 stdio 进程内有效，完成后保留 5 分钟，最多共 32 条。没有空位时回到同步调用。重连前请保存结果，写入状态不明时先按操作 ID 核对，避免重复执行。
- 新版客户端可私有缓存工具目录、协议描述和静态绘画指导 5 分钟。`pixelpen://diagnostics` 每次重读，包含队列、输出和任务计数。实时画布查询与工具执行结果不使用这份缓存。更换版本后应重新获取工具列表。

### 工具调用与资源

- `tools/list` 为每个工具提供 `title`、`outputSchema` 和 `annotations`。只读查询包括 `art_guide`、`schema`、`inspect`、`live_status`、`live_inspect`、`live_preview` 和 `live_compare`。
- `render_preview` 省略 `outputPath` 时只返回预览。传入该参数时可能覆盖已有 PNG，所以整个工具标记为 `readOnlyHint:false`、`destructiveHint:true`。创建、导入、绘制、导出、同步和可自动修复的 `validate` 也按可能写入处理。`live_open` 会在桌面打开或复用标签，标记为 `readOnlyHint:false`、`destructiveHint:false`、`idempotentHint:true`。
- 当工具结果是 JSON 对象（包括图片工具的摘要）时，结果同时包含与 `content[0].text` 完全一致的 `structuredContent`；错误结果的 `structuredContent` 为 `{ok:false, code, error}`，并与 `isError:true` 同时出现。非对象结果不附带 `structuredContent`。
- 同步 `tools/call` 可携带 `params._meta.progressToken`。服务在开始时发送 `notifications/progress`（`progress:0,total:1`），结束时发送 `progress:1,total:1`。读写、Live 调用、状态和控制分别使用固定配额。长任务期间仍可查询状态，响应按请求 ID 区分，每条 JSON 各占一行。
- `notifications/cancelled` 用 `params.requestId` 取消本连接的调用。数字 `1` 与字符串 `"1"` 相互独立。取消后不再等待原调用的响应。需要确定写入结果时，提前分配操作 ID，用下方控制工具查询。批量输出按文件或输出组检查取消，已经开始原子发布的组可能完成，后续组停止。
- `resources/templates/list` 提供 `pixelpen://guide/{topic}` 与 `pixelpen://guide-en/{topic}`；`resources/read` 接受具体模板 URI（如 `pixelpen://guide-en/style`），按 `pixelpen_art_guide` 相同的专题键返回中/英文指导。固定资源 `pixelpen://schema`、`pixelpen://guide`、`pixelpen://guide-en` 和 `pixelpen://diagnostics` 分别提供协议、双语指导和本次 MCP 进程的调度统计。

### 读取质检结果

调用 `pixelpen_validate` 后解析 `content[0].text` 中的 JSON。即使工具调用成功，也要检查报告的 `ok`，并逐个检查 `projects[].violations` 和 `projects[].truncated`。除尺寸、图集显存、色板、必需标签、判定框越界和同步过期外，还支持 `maxUniqueColors`（每个合成帧可见的不同 RGBA 颜色数上限，忽略全透明像素）、`maxIsolatedPixels`（每个合成帧八邻孤立像素数上限）、`pivotInBounds`（锚点须在画布范围内，可自动修正为 `clampPivot`）和 `socketFrameBounds`（挂点关键帧索引须在帧范围内）。`truncated: true` 表示还有问题未列出。启用 `autoFix` 时，`fixes` 记录修复情况，仍可能留下违规项。

每条违规的 `suggestedOp` 都是可选的。比如 `{"rule":"requireFreshSync","suggestedAction":"batch-export"}` 提示重新导出，`{"rule":"enforcePaletteOnly","fixBlocked":"tileSource"}` 表示需要手动检查共享瓦片。`locked` 表示像素受到保护，`missingAlpha` 表示主色板没有透明度相同的替代色。以上示例仅列关键字段。没有可执行建议时，查看 `rule` 和 `message`，不要自行扩大修改范围。

---

## 二、直接操作当前画布

打开「Agent → 作画设置」，选择作画标签，点「复制画布上下文」将工程、版本、帧和图层信息交给助手。「操作记录」页可查看最近的执行结果。也可直接通过命令行连接运行中的桌面端。

### 单实例与多标签页

实时桥接面向单个 PixelPen 桌面实例。一个窗口可以同时打开多个工程标签，Agent 通过 `tabId` 选择标签，在一个窗口内跨多个标签并行作画；切换当前标签不会改变已开始任务的目标。`pixelpen_live_status` 与 CLI `live-status` 连接当前桌面实例的 `live-session.json`。

作画时，工程页签的第二行显示已接收的笔数。回放已有绘图指令时才显示百分比。点击工程名切换画布，点击「待确认」查看该工程的请求。收起确认框后，可从工程列表的待确认数量找到后台请求，打开请求后仍需明确批准。窄窗口内，作画、材质视图、检查器和专注模式的快捷按钮会收进「画布选项」。

### 像素美术工坊

**实时作画无需安装本地 Skill。** 从 1.7.2 起，调用一次 `pixelpen_live_status`，成功后即可从 `artGuide.guide` 读取完整总览。它与连接中心导出的同语言 `SKILL.md` 一致。总览由 MCP 进程附加，桌面桥接 `/status` 和 CLI `live-status` 不附加总览。

- **只验证连接**时查完状态即停止。仅按连接中心的验证指令传入 `verificationId`，无需再查专题、检查画布或新建工程。
- **绘制、精修或评图**时先读总览。总览够用就直接调用 `pixelpen_live_inspect` 检查目标标签。需要补充时，在检查前调用 `pixelpen_art_guide` 读取相关专题。
- **准备落笔**时，确认检查结果中的写入权限、帧和图层。随后立即调用 `pixelpen_live_stream` 的 `begin`，沿用同一 `tabId`，将检查返回的 `revision` 传给 `expectedRevision`。只评图时查看现有画面，不启动绘图。

**只支持工具的客户端**可通过 `tools/list` 发现工具，调用 `tools/call` 后将 `result.content[0].text` 解析为 JSON，无需读取本地文件、MCP 资源、初始化说明或 `structuredContent`。若客户端只显示名称或短说明，按工具名加载参数定义。客户端可能另需请求确认，能否自动选择工具取决于客户端和模型。

`pixelpen_live_status` 和 `pixelpen_art_guide` 均默认中文。需要精简英文版时，在每次调用的参数中加入 `"lang":"en"`。两种语言共用下方的专题键。

| `pixelpen_art_guide` 参数示例 | 返回的正文 |
| --- | --- |
| `{}` | 离线或状态缺少总览时，从 `guide` 读取总览 |
| `{"topic":"light"}` | `guide` 只含光影专题 |
| `{"topics":["motion","projection"]}` | `guide` 为总览，`topics[]` 按请求顺序给出每篇的 `topic` 和 `guide` |
| `{"topics":["character","style","light"],"includeOverview":false}` | 人物精修时只补读三篇专题，从 `topics[]` 读取，避免重复总览 |

`topic` 与 `topics` 二选一，也可都省略。`topics` 接受 1–3 个不同的专题键，不含 `overview`。`includeOverview` 只能与 `topics` 一起使用，默认值为 `true`。

**复用指导**时，只有当前对话仍保留相同请求的正文，才把上次的 `cacheKey` 原样传给 `knownCacheKey`。命中时返回 `notModified: true`，省略正文。需要重新取正文时省略 `knownCacheKey`。`guideVersion` 标识整套指导的版本，不能代替 `cacheKey`。

**兼容 1.7.1** 时以 `tools/list` 的 `inputSchema.properties` 为准。旧版 `pixelpen_live_status` 不传 `lang`。若状态缺少总览且任务需要绘画指导，先用 `pixelpen_art_guide` 取总览，再用 `topic` 逐篇读取，只传旧版支持的 `topic` 和 `lang`。升级后若仍看到旧参数，核对 `mcpVersion` 和启动路径，重连后刷新工具列表。

主指导和专题文档采用 [CC BY-SA 4.0](../plugins/agent-skill/LICENSE.md)，内置试画《星糖药水》采用 [CC BY 4.0](../examples/LICENSE.md)。使用指导创作的原创作品可自由商用。分享指导文档本身或使用示例原画时，请按各自的许可保留署名和来源。

在连接中心底部选择「主指导 · SKILL.md」或「完整技能包 · ZIP」，再点「导出」。复制、导出主指导和打包专题都跟随当前界面语言。完整包文件名为 `pixelpen-studio.zip`，内含主指导、八篇专题、许可说明、许可全文和[安装指引](../plugins/agent-skill/INSTALL.md)。解压后请保留整个目录结构。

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

成功开启实时绘图时，MCP 在首次响应中附上简短的 `artDirection`。后续每笔沿用同一上下文。用户指定的风格、素体和修改范围优先。只要求评图时直接读取现有图像，不开绘图任务。`begin` 可先附带结构准备 op，再画第一笔；长时间思考时可发 `heartbeat` 保活。

`pixelpen_live_preview` 和 `pixelpen_render_preview` 都支持下列检视。对流式草稿使用同一对 `tabId` 和 `streamId`，结构和像素差异始终按原色计算。

| view | 判断内容 |
|---|---|
| `silhouette` | 按合成图的透明度看剪影与支撑关系。深色底用白影，其余用黑影。背景已铺满时改用灰度观察内部边界。 |
| `grayscale` | 对照受光、背光、遮挡和视觉焦点。 |
| `color` | 默认原色。用 `scale: 1` 看实际大小，再放大核对脸、手和脚。 |

`onionSkin` 取 `previous`、`next` 或 `both`，把相邻帧以低透明度叠在当前帧下方，便于核对动作连贯与滑步；不能与 `contactSheet` 同时使用。预览响应的 `view` 表示实际使用的模式。旧版桌面端可能只返回原色并省略该字段。命令行的 `render-preview` 支持 `--view grayscale`、`--view silhouette`、`--region '{"x":0,"y":0,"w":16,"h":16}'` 和 `--onion-skin previous|next|both`。

**前后对比**  `pixelpen_live_compare`（实时桥接 `/compare`，命令行 `live-compare`）输出并排 PNG，左侧为基准，右侧为当前帧。请求中的 `baselinePath`（磁盘 `.pxp`）优先。省略该路径时，带 `streamId` 使用流开始前的文档，否则使用该标签上一次 Agent 提交前的版本。没有可用基准时返回 `NO_BASELINE`。

同标签只按帧 ID 配对。显式指定 `baselinePath` 时先按 ID 匹配，找不到才按同序号匹配。没有对应帧时，左侧显示空白，`report.baselineFrame` 为 `null`。此时若画布同尺寸，`report.visualDiff` 返回 `reason: "newFrame"`、`changedPixels: null`。画布尺寸变化时优先标记 `canvasResized`。

配对且同尺寸时，`report.visualDiff` 与模拟预览中单帧的差异项结构相同。除 `changedPixels` 和 `bbox` 外，还有 `changedRatio`（变化像素占整帧比例，四位小数）、`regions`（按 8 像素网格聚类的变化区域，最多 8 个，含 `x`、`y`、`w`、`h`、`changedPixels`）与 `regionCount`、`colorChanges`（变化最多的颜色转换，最多 8 条，含 `from`、`to`、`pixels`），以及 `uniqueColorsBefore` / `uniqueColorsAfter`。

`pixelpen_live_open`（实时桥接 `/open`，命令行 `live-open`）用 `{"path":"..."}` 打开磁盘 `.pxp` 为桌面标签页，返回 `tabId`、`path`、`revision` 和 `created`；已打开的同路径标签直接复用，不切换焦点；不支持 `tabId`、`expectedRevision` 和 `.pxp` 以外的文件。

### 从欢迎页开始第一张画

先调用 `pixelpen_live_status`。连接验证、询问用法或评图时不要新建。用户明确要求作画且 `session.tabs` 为空时，调用 `pixelpen_live_create`。例如要在空窗口画一段 64×64、6 帧的动画，可以传入以下参数。

```json
{"intent":"firstDrawing","kind":"animation","name":"宝箱","width":64,"height":64,"frames":6,"fps":8}
```

- 用户明确指定的尺寸、类型和帧数优先。其余参数可根据任务选择，影响成品但无法确定的细节先询问用户。
- 单帧像素画使用 `kind: "sprite"`。3D 材质使用 `kind: "material3d"`，单张平铺材质省略 `tileSize`，图集传入能整除宽高的格边长。仅动画传入 `frames`。
- 有已开的工程时优先使用用户指定的目标。只有用户明确要求另建工程时才传 `intent: "newProject"` 和刚查到的全部 `expectedTabIds`，取自 `session.tabs[].id`。如果目标集合变化或调用结果不确定，重新核对标签，避免重复新建。
- 用新标签的 `tabId` 调用 `pixelpen_live_inspect`，确认可写状态、帧和图层，再用该标签的最新 `revision` 开始作画。新标签使用编辑器的恢复机制，首次保存由用户选择路径。仅在用户要求直接生成磁盘工程时使用 `pixelpen_create_project`。

### 边生成边画

先右键工程标签，选择「指定为 Agent 作画标签」和「复制此标签的作画指令」。将指令与作画要求一起交给已连接的 Agent。已使用旧版的客户端需要将 MCP 启动路径改为本版程序，重启对应的 MCP 连接，确认工具列表包含 `pixelpen_live_stream`。

| 指令来源 | 什么时候落笔 |
|---|---|
| 普通 MCP 客户端 | 每次 `pixelpen_live_stream` 调用携带的一小段指令通过检查后立即显示。同一次调用内，客户端还在生成的参数不会发给 PixelPen |
| 能读取模型增量文本的客户端 | 将文本片段直接送进 `pixelpen --cli live-stream`，每个绘图对象的右花括号到达时即处理。无需等待下一个逗号、数组闭合或模型输出结束 |
| 整批编辑 | `pixelpen_live_apply_ops` 接收完整批次。连接中心的「批量回放速度」只影响这条路径 |

**MCP 分段作画**

以下每一行都是一次独立的 `pixelpen_live_stream` 工具调用。将 T、S 和版本号替换为实际值。建议先发不带操作的 `begin`。如果启用了范围授权，使用返回的 `streamId` 再次检查 `writeScope`，每笔显式指定获准的 `layer` 和 `frame`。拿到上一段应答后，将返回的 `nextSeq` 作为下一次 `append` 或 `finish` 的 `seq`。

```jsonl
{"action":"begin","tabId":"T","expectedRevision":0,"label":"画一颗星"}
{"action":"append","tabId":"T","streamId":"S","seq":1,"ops":[{"op":"drawLine","x0":4,"y0":8,"x1":12,"y1":8,"color":"#ffe496"}]}
{"action":"append","tabId":"T","streamId":"S","seq":2,"ops":[{"op":"drawLine","x0":8,"y0":4,"x1":8,"y1":12,"color":"#fffbc9"}]}
{"action":"finish","tabId":"T","streamId":"S","seq":3}
```

- 支持 `drawLine`、`drawGrid`、`setPixels`、`drawRect`、`drawEllipse`、`floodFill`、`clearRect`，这些绘制 op 均可带 `mirrorX` / `mirrorY`，同时按画布中轴绘制镜像像素。每次最多 256 条。建议画完一小部分就发出，长网格按行拆开并更新 y。未限定像素范围时，`begin` 可以在笔画之前附带 `addLayer`、`updateLayer`、`addFrame`、`updateFrame`、`setTags`、`setPalette` 作为结构准备，与本次作画共同构成一次撤销；结构 op 必须排在笔画之前。其他结构变更（如删层、删帧、改画布尺寸）以及 `append` 仍不接受结构 op，请在流式作画前后用 `pixelpen_live_apply_ops` 单独提交。
- 画布、辅助画布、时间轴和图层面板按已接收的笔画更新。时间轴按帧显示合成图，矩阵显示内容和关联关系。图层缩略图始终对应当前编辑帧，跨帧落笔时会标出目标帧号。帧号旁的小铅笔标出落笔位置。点击时间轴标题旁的定位按钮可展开并滚动到这一帧。点击实时预览里的「跟随 Agent 作画帧」可查看落笔帧，编辑帧、图层和选区保持原样。跟随默认关闭，按标签记住选择。
- 目标图层和上级组都须可编辑。锁定透明度时，笔画跳过全透明像素并沿用原有透明度。当前选中组或其他非光栅层时，请用 `layer` 指定可绘制图层。
- 同一个标签同时只接收一条流。多标签可并行。第一笔之前显示「等待落笔」，之后显示已接收的绘图指令数。状态中的 `drawing.mode` 为 `stream`，`opCount` 为指令数，未知总量时 `percent` 为空。
- 可随时把 `tabId` 和 `streamId` 同时传给 `pixelpen_live_inspect` 或 `pixelpen_live_preview` 读取草稿，根据实际画面决定下一笔。省略 `streamId` 读取上次提交的工程。
- 带绘图指令的 `begin` 和每次 `append` 都会先把完整的分层、多帧草稿原子写入本地恢复目录，再显示笔画并返回成功。每条流使用独立的 `recoveryId`，与原工程、普通定时快照互不覆盖。关闭定时快照后仍生效。`live_status` 中的 `drawing.savedOpCount` 是已暂存的绘图指令数。写入失败会返回 `DRAFT_SAVE_FAILED`，本段未接收，序号不前进，先检查磁盘和流状态。正常追加复用同一标签、流、版本和序号下已确认的工程，只复制本次修改的像素缓冲。缓存缺失时以完整工程重试一次，增量包校验失败则取回同一候选的完整结果，不重做笔画。不同文档的草稿可独立归档。
- 作画中按 Ctrl+S 或「另存为」可将当时的画面另存为独立的 `.pxp` 副本，选文件时绘制继续。点击「应用并结束」或调用 `finish`，整次作画可以一次撤销。若提交前后工程内容完全相同，返回 `changed: false`，版本号保持不变，跳过撤销记录和自动写回。普通模式下，若原工程已经保存、没有其他未保存更改，且磁盘版本仍匹配，会自动写回原文件。范围审阅默认只应用到标签，满足条件且用户勾选「应用时写回原工程」才写回。其余情况立即保存恢复副本。自动写回不会触发导出或同步。
- 作画期间可切换帧、图层和工程，也可以平移或按当前采样范围取色。未指定帧或图层的笔画沿用开始作画时的目标。完成后，编辑器停留在你正在查看的位置。
- 在目标画布手动修改、关闭目标或改为只读时，流会中断并保留已暂存的草稿。取色时按 `Esc` 只取消取色，松开鼠标不会改色，Agent 继续作画。
- 重复或乱序提交返回 `OUT_OF_ORDER`。错误指令不会覆盖前面成功的部分。收到 `CANCELLED` 应停止，尤其不要在另一个活动标签上自动新开一条流。
- 模型思考较久时，可发送 `{"action":"heartbeat","tabId":"T","streamId":"S"}` 刷新 3 分钟闲置计时。心跳不改变草稿、不消耗 `seq`，返回的 `nextSeq` 保持不变，`autosave.kind` 为 `none`。
- 实时桥接与 MCP 工具的错误结果为 `{"ok":false,"code":"...","error":"..."}`。`code` 取自[错误码目录](error-codes.md)（如 `REVISION_CONFLICT`、`OUT_OF_ORDER`、`CANCELLED`、`DRAFT_SAVE_FAILED`、`READ_ONLY`、`BUSY`、`EXPIRED`、`TARGET_MISMATCH`、`TAB_NOT_FOUND`、`NO_BASELINE`、`NOT_FOUND`）。CLI 的 `live-stream` 执行失败时退出码为 1，顶层 `code` 为 `workflow_failed`，请从 `error` 中读取具体原因。

**只修改选区**

在桌面端选好图层和帧，圈出要修改的区域，点「编辑 → 限定此选区并复制指令」。将指令交给助手。这个范围持续限制该标签的写入，替换已有范围前会请求确认。

助手应在 `writeScope.frames` 和 `writeScope.layerId` 内明确指定帧和图层，只提交像素笔画。向 `pixelpen_live_inspect` 提供 `region` 可读取 `regionMask`，其中 1 表示可画。选区外和孔洞内的落笔会被裁掉，`clippedWrites` 记录本步裁掉的次数。即使整步都被裁掉，只要 `append` 成功，下一步仍使用返回的 `nextSeq`。用 `pixelpen_live_preview` 携带 `tabId` 和 `streamId` 检查草稿。遇到 `valid=false`、`WRITE_SCOPE` 或 `CANCELLED` 即停止。

**同一画布多支画笔**

在 `begin` 中按分工给每支笔起一个简短的 `name`，如「角色轮廓」「地砖阴影」。同一范围内换任务时，把新 `name` 和第一组新笔触一起放进对应的 `batches[]`。整步接受后名称才更新。省略字段沿用当前名称，未命名时界面显示图层或材质通道，同层用帧号或区域起点区分。换名不会改变 `brushId`、颜色、编号或写入范围。

画布上的彩色铅笔只在悬停或选中时显示编号。点「管理画笔」中的画笔名可以标记，再点一次取消。颜色只用来区分画笔，作品颜色由绘图指令决定。

一名协调者持有一个 `streamId`，接收各个分工的绘制结果，按序追加到同一份草稿。即使多个 Agent 并行准备内容，也只由协调者发送下一步。一个标签同时只有一个写入请求在执行。

1. 从 `pixelpen_live_status` 读取目标标签的 `brushPolicy`。简单任务、仅允许一支笔或旧版未提供策略时，沿用上面的单笔流程。可独立绘制的帧、图层或分区参考 `suggestedBrushes`，按任务选择数量，不超过 `maxBrushes`。用户在 Agent 连接中心设置新任务上限，默认 3 支，可选 1–8 支。调整上限不打断已有分工。
2. 检查目标版本、图层 ID 和锁定情况。协作流用空的 `begin` 登记 2–8 支笔，不能同时传入 `ops`。每支笔固定到一个已存在的帧和光栅图层。帧号从 0 起，`layer` 必须为精确图层 ID，`id` 用 1–32 位英文字母、数字、下划线或连字符。可选的 `name` 最多 32 个字符。省略 `bounds` 时占用整帧的这一图层。同帧同层采用互不相交的整数像素矩形，可以共边。用户限定的选区和写入权限始终有效。
3. 每生成一小段就发送 `batches`。一次可提交 1 支到所有在用画笔，每支在本次只出现一次。每组 `ops` 非空，总计最多 256 条，不再填写 `frame` 或 `layer`。按数组顺序执行，整步成功才归档并推进一次序号。越过画笔范围的笔画或镜像会拒绝整步，填充在分区内扩展。发生错误时先查询状态，核对上一个有效序号。
4. 用户在画布上方或连接中心管理单支笔。协调者也可用 `stopBrush`，保留已接受的内容，停止后不得再为这支笔发送指令。该调用不传 `seq`，也不消耗序号。读取回执的 `brushes` 或状态中的 `drawing.brushes` 核对每支笔的 `stopped`、`opCount` 和最近有效落点。
5. 全部停笔仍可结束。协作流 `finish` 时统一审阅，可切换整图和分工查看差异，逐支选择是否采用。选择「保留草稿」会保留所有笔迹，包括当前取消采用的画笔。应用有净变化时合为一步撤销。
6. 从最终回执的 `brushes[].applied` 读取每支画笔是否采用。`opCount` 统计全部已接收指令，包含未采用画笔的指令。只有符合条件、用户另行勾选写回且回执为 `autosave.kind=project` 时才可报告原文件已更新。空闲超时保留已有草稿，重新连接续作需重新授权并登记画笔。

以下示例假设 32×32 工程的图层 ID 为 `ink`，用每次回执中的真实标识和序号替换示例值。

```jsonl
{"action":"begin","tabId":"T","expectedRevision":0,"brushes":[{"id":"a","name":"左侧","frame":0,"layer":"ink","bounds":{"x":0,"y":0,"w":16,"h":32}},{"id":"b","name":"右侧","frame":0,"layer":"ink","bounds":{"x":16,"y":0,"w":16,"h":32}}]}
{"action":"append","tabId":"T","streamId":"S","seq":1,"batches":[{"brushId":"a","ops":[{"op":"setPixels","pixels":[{"x":5,"y":4,"color":"#3263AE"}]}]},{"brushId":"b","ops":[{"op":"setPixels","pixels":[{"x":18,"y":4,"color":"#DA782F"}]}]}]}
{"action":"stopBrush","tabId":"T","streamId":"S","brushId":"a"}
{"action":"append","tabId":"T","streamId":"S","seq":2,"batches":[{"brushId":"b","name":"右侧高光","ops":[{"op":"setPixels","pixels":[{"x":19,"y":5,"color":"#DA782F"}]}]}]}
{"action":"finish","tabId":"T","streamId":"S","seq":3}
```

CLI 可给 `live-stream` 同时传入 `--tab-id`、`--expected-revision` 和 `--brushes`（上例的画笔数组 JSON）。在标准输入逐段发送 `{"batches":[…]}` 或 `{"action":"stopBrush","brushId":"a"}`，由 CLI 维护流和序号。客户端如仍只显示旧参数，重新连接本版本 MCP 服务后检查工具列表。

**限流、取消与结果核对**

同一标签只接受一个在途写入。一个标签在等用户审批时，仍可检查该标签已接收的草稿，其他标签可以继续作画。收到 `BUSY` 代表本次未获得执行名额，按 `retryAfterMs` 等待并核对版本。不要同时排入多笔相同序号的操作。

每个 `pixelpen_live_stream` 或 `pixelpen_live_apply_ops` 写请求可自带唯一 `operationId`，推荐 UUID。仅使用 1–96 个 ASCII 字母、数字、点、下划线或连字符。`local.` 前缀留给支持该参数的磁盘操作，须在同一个 MCP 进程中查询。JSON-RPC 的 `id` 只匹配本次请求，`streamId` 标识一整段作画，`operationId` 标识其中单次调用。

下列每行是一条独立的 `pixelpen_live_control` 调用示例。

```jsonl
{"action":"status","operationId":"stroke-42"}
{"action":"cancelRequest","operationId":"stroke-42"}
{"action":"stopStream","tabId":"T","streamId":"S"}
```

- `cancelRequest` 只撤回尚未进入提交的请求。等到 `cancelled: true` 再检查草稿。已接收的笔画不回退，重试单步用新的操作 ID 和检查得到的下一序号。
- `stopStream` 停止指定流并保留有效草稿。它与下表的传统 `cancel` 不同。
- `PENDING` 或 `state: "committing"` 时，先按原 ID 查结果。桌面会话保留最近 512 条操作回执。在保留期内重复发送完全相同的请求仅返回回执，同一 ID 搭配不同内容返回 `OPERATION_CONFLICT`。过期、重启或 `unknown` 时，核对目标版本、已接收序号和像素后再决定，禁止盲目重放。
- 普通步骤默认等待 12 秒，整批写入 24 秒。启用范围审阅时开始和结束通常预留 120 秒。可用 `approvalTimeoutMs` 指定 1–180000 毫秒，最低仍为对应操作的普通期限。请同时给 MCP 客户端留出用户操作和写盘时间。

**PBR 材质通道**

3D 材质工程的 `pixelpen_live_inspect` 返回 `project.material3d.layers`，记录 `base`、`height`、`normal`、`roughness`、`metallic`、`ao` 和 `emission` 对应的真实图层 ID。即使用户改过图层名，也用这个映射选择目标。给 `region.layer` 指定同一个 ID 可读回隐藏通道的像素。范围授权仅允许指定的图层，换通道要重新授权。单值贴图建议使用灰度。法线来源 `normalSource` 为 `height` 时 3D 预览和烘焙使用高度生成的法线，改为 `paint` 后使用手绘法线。写像素不会更改来源。

**取消、空闲与恢复**

以下规则适用于已有进度的实时流。MCP 通过 `pixelpen_live_stream` 发送 `{"action":"cancel","tabId":"T","streamId":"S"}`，CLI 逐行输入时只需发送 `{"action":"cancel"}`。取消和 `Esc` 均不把草稿应用到标签。

| 写入前确认 | CLI / MCP 的 `cancel` 成功时（`autosave.kind`） | 当前画布无手势时按 `Esc` | 空闲 3 分钟 |
|---|---|---|---|
| 关闭（默认） | 清理本次草稿，返回 `discarded` | 有笔画时确认后丢弃，空草稿直接停止 | 应用到原标签，可撤销，保存恢复副本，不写回原文件 |
| 开启 | 即使批准取消也保留独立草稿，返回 `draft` | 保留独立草稿 | 仅保留独立草稿，原标签不变 |

关闭确认时，若 `cancel` 清理失败，桥接返回 `DRAFT_CLEAR_FAILED`，可检查「待恢复」。

- 作画时右键标签，可选「停止并保留草稿」或「丢弃草稿，保留原图」。这两项独立于写入前确认开关。丢弃非空草稿需要再次确认。如果确认期间已有新笔画，请核对更新后的草稿再决定是否丢弃。
- 要**恢复草稿**，从主页或「工程还原点」（`Ctrl+Alt+R`）进入「待恢复」，异常退出后也可打开「恢复上次工作区」。勾选「Agent 作画草稿」并点「恢复所选」，以未保存副本打开。
- 要**接着画**，选中一个已验证的 Agent 草稿版本，点击「从此草稿续画」。把续画指令交给 Agent，在新标签上检查版本，发送空 `begin` 并重新授权。新 `streamId` 从 `nextSeq: 1` 开始，不能复用旧授权或旧序号。原档案保留。
- 要**永久丢弃**，在「待恢复」核对勾选项，再点「丢弃所选… → 确认丢弃」。即使只预览了一个版本，也会删除勾选组的全部恢复版本。磁盘原文件不变。

每次成功调用都返回 `autosave.kind`。若同时返回 `autosave.error`，需告知用户具体的保存问题和仍可恢复的位置。只有 `project` 表示已经写回原文件。

| `autosave.kind` | 保存结果 |
| --- | --- |
| `draft` | 已暂存独立的 Agent 草稿，返回 `recoveryId`。结束时若常规保存失败，也会保留这份草稿 |
| `project` | 已写回原 `.pxp` |
| `recovery` | 已保存当前标签的恢复副本，返回 `recoveryId`。按 Ctrl+S 可正式保存工程 |
| `none` | 没有需要保存的新内容，例如空的 `begin` |
| `discarded` | 关闭「写入前确认」时，`cancel` 已清理本次草稿 |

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

数组的 `]` 表示提交。逐行输入时，每行发送一条指令，最后单独发 `{"action":"finish"}` 提交或 `{"action":"cancel"}` 按上表停止。两种写法都不必等到 EOF。输入提前截断或解析失败时，CLI 会尝试中断流，已接收的草稿可从「待恢复」打开。若 CLI 进程被强制终止，可在桌面端处理仍在运行的流，空闲到期时按上表处理。

### 整批编辑与预览

需要整体模拟、修改工程结构或控制回放速度时，使用以下流程。

1. 调用 `pixelpen_live_status`，用 `session.tabs[].tabTitle` 对照界面上的标签名，重名时核对文件路径。将该项的 `id` 作为后续请求的 `tabId`。确认 `session.activeTabId`、`session.tabs` 和 `session.readOnly`。省略目标时优先使用 `session.agentTabId` 指定的标签，未指定时使用收到请求时的活动标签。如果同时指定 `tabId` 和 `path`，两者必须匹配。
2. 调用 `pixelpen_live_inspect`，例如 `{"tabId":"替换为标签 ID","region":{"frame":0,"layer":"layer-1","x":4,"y":4,"w":8,"h":8}}`。记录返回的 `tabId` 和 `revision`。在 `project` 中查看 `activeLayerId`、`activeFrame`、`layers`、`palette`、`pivot`。传 `deep:true` 可读取逐帧诊断。
3. 调用 `pixelpen_live_preview`，传入下方示例的参数。预览使用已完成编辑的内存快照，未落笔的笔画和悬浮选区不在内。可加 `grid`、`scale`、`checker`、`overlays`、`contactSheet` 或 `region`。`region` 为 `{"x":..,"y":..,"w":..,"h":..}`，先按画布像素裁剪再放大，适合核对脸、手和脚等局部，避免整图高倍放大触发 PNG 体积上限；`visualDiff` 仍按整帧计算。不传 `ops` 时返回原画。模拟结果的 `report.visualDiff` 按预览帧给出合成画面实际变化的像素数 `changedPixels` 和边界 `bbox`，并附带 `changedRatio`、变化区域 `regions`、主要颜色转换 `colorChanges` 和前后可见色数，不统计网格或辅助标记。新帧和画布缩放会返回 `reason`，不做错误的逐像素比较。模拟和 `dryRun` 都不写盘、不产生撤销记录。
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

请替换示例的目标 ID、版本和图层。坐标和帧号从 0 开始。切换帧和图层不会递增文档版本，因此每个绘制操作都应明确指定 `frame` 和 `layer`。若返回 `REVISION_CONFLICT`、`TARGET_MISMATCH` 或超时，先重新读取画布再决定如何修改。旧客户端仍可省略版本检查。

**局部像素**  在 `project.region` 中读取 `rows` 和 `legend`，可直接配合 `x`、`y` 重用到 `drawGrid`。指定光栅层 ID 时读取原始 RGBA，省略时读取合成图。矩形须在画布内，最多 4096 像素。`#00000000` 会清除像素，`null` 会跳过该位置。磁盘工具 `pixelpen_inspect` 也支持 `region`，`pixelpen_render_preview` 支持模拟 `ops`。

**只读、锁定与确认**  “本次会话只读”默认关闭，打开后所有标签仍可实时检查、预览、对比和试运行，实时提交返回 `READ_ONLY`。连接中心还可为每个打开标签切换“锁定 Agent 写入”：写入摘要会把 `agentLocked:true` 发布给实时桥接，被锁标签的非只读请求返回 `READ_ONLY`（只读检查、预览、对比与 `dryRun` 仍允许），锁定动作会中断该标签正在进行的流并保留草稿。会话只读与标签锁定在窗口重启后重置；此开关不限制磁盘工具和其他进程的文件权限。

「作画设置」中的「写入前确认」默认关闭。开启后可选「逐步确认」或「仅本次范围内允许」。逐步模式按每次写请求确认。范围模式先核对标签、版本、图层、帧与像素选区，未框选时需明确允许整帧。授权仅限本次作画，锁定、范围或版本变化后停止。浏览其他标签不会扩大授权。结束时对照原图、草稿和差异，选择「应用并结束」「保留草稿」或二次确认丢弃。两种确认模式都不会在空闲时自动提交。心跳和读取不弹窗。用户拒绝返回 `CANCELLED`，到期返回 `EXPIRED` 或 `TIMEOUT`，已接受的草稿可以恢复。

**操作审计**  实时桥接在 Rust 内存中保留最近 200 条 Agent `stream` / `apply` / `open` / `create` / `compare` 操作，每条包含 `atMs`、`tabId`、`label`、`source`、`opCount`、`result`（`ok`/`error`）、`revision` 与 `errorCode`。桌面命令 `agent_audit_log` 返回最新在前的全部记录。`/status` 的 `recentAudit` 附带最新 10 条摘要。Agent 连接中心展示最近记录，核心字段也便于自动化工具读取。只读的 `status`、`inspect`、`preview` 不写入审计。

**CLI 等价用法**  将上面的 JSON 保存为 UTF-8 的 `edit.json`，也可用 `--request -` 从标准输入传入相同的 MCP 参数对象。以下示例适用于已配置 PATH 的终端。

```bash
pixelpen --cli live-status
pixelpen --cli live-inspect
pixelpen --cli live-preview --out before.png
pixelpen --cli live-preview --request edit.json --out proposed.png
pixelpen --cli live-apply-ops --request edit.json
pixelpen --cli live-compare --out compare.png
pixelpen --cli live-open --request open.json
```

### 指定标签并观看作画

点击桌面版顶栏的「Agent」打开连接中心，或从「帮助 → AI Agent 与 MCP 连接中心」进入。作画时，顶栏显示正在作画的标签数，点击连接中心中的任务可跳到对应标签查看进度。切换标签不会改变已开始的任务。终端 PATH 命令和本地端口在「终端与连接信息」中。

连接中心的「操作记录」可区分排队、等待确认、计算、归档、审阅和提交。通过 `pixelpen_live_status.diagnostics` 也可查看当前任务和阶段耗时，`phasesUs` 单位为微秒。关闭应用前可导出诊断 JSON，导出使用匿名标签编号，省略工程路径和作画内容。连接中心打开后会每 5 秒刷新一次本地实时桥接状态、最近 Agent 操作审计与连接信息，也可以点击刷新按钮立即检查。连接详情会显示 PixelPen 版本、本地端口、最近检查时间和会话文件位置。每个作画任务都可单独查看或停止。停止实时流会保留已暂存的草稿，停止批量回放会保留原图。面板还提供每个标签的 Agent 写入锁定开关和默认关闭的「写入前确认」，并在“最近 Agent 操作”中列出来源、结果、笔数、版本与错误码。

想先体验效果，可以点「在新标签试画」。内置示例会模拟逐条发送绘图指令。编辑器会在独立的 32×32 新标签里绘制「星糖药水」，无需连接外部模型，已有项目和指定的作画标签保持不变。试画时可以切到别的标签，观察进度，再切回查看结果。

- 右键目标工程标签，选择「指定为 Agent 作画标签」，或在连接中心的「作画标签」下拉菜单中选择。图钉标记当前指定的标签。关闭该标签或退出编辑器后解除指定。
- 使用「复制此标签的作画指令」将标签 ID 交给 Agent。建议每次显式传 `tabId` 和 `expectedRevision`。显式标签 ID 或文件路径优先。请求一旦收到，切换、重排或重新指定标签都不会改变这次任务的目标。
- 流式绘制时显示实时笔数，整批回放时标签显示「正在作画」和进度，画布显示笔尖位置。可同时编辑其他标签。后台完成会标记「已画好」，切回该标签后清除提示。`pixelpen_live_status` 中相应的 `session.tabs[].drawing` 提供任务名称和进度。
- 整批回放时，当前标签的快进按钮可立即提交，停止按钮或 Esc 取消整批。后台任务也能通过标签右键菜单完成或取消。回放期间手动在目标画布落笔会取消这次回放。流式作画中途手动接管时，已确认的草稿留在恢复目录。Agent 收到 `CANCELLED` 后应停止，不能自动重试。
- 连接中心提供即时、0.5×、1×、2× 四档。默认 1×，系统要求减少动态效果时默认即时。`pixelpen_live_apply_ops` 和 `live-apply-ops` 支持可选 `durationMs`（0 到 12000 毫秒），0 表示立即完成，桌面选择即时始终优先。返回 `playback` 为 `completed`、`skipped` 或 `instant`。作画中工程与撤销栈保持原样，提交成功后可用一次 Ctrl+Z 撤销。
- 整批回放按收到的批次模拟。支持 `drawGrid`、`setPixels`、`drawLine`、`drawRect`、`drawEllipse`、`floodFill` 和 `clearRect`。回放过程中，画布显示当前帧的笔迹，时间轴和图层缩略图随进度刷新。新增帧、图层等结构变更在提交后生效。含画布尺寸变更或自动裁剪的批次、超过 524288 次有效像素写入或 4096 个绘制单元的批次直接提交。预览和试运行不会触发作画。

## 三、无头 CLI 常用命令

```bash
# 查看完整机器可读 Schema，cliCommands 与 --help 共用 20 条命令说明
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
