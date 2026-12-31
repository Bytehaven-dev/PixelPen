<div align="center">

<img src="public/pixelpen.png" alt="PixelPen Logo" width="84" height="84" />

# PixelPen

**面向独立游戏开发者的原生像素艺术、2D 动画与游戏引擎管线工作台**

[![Release](https://img.shields.io/github/v/release/Bytehaven-dev/PixelPen?style=flat-square&color=a3e635&labelColor=181e26)](https://github.com/Bytehaven-dev/PixelPen/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Apple%20Silicon-38bdf8?style=flat-square&labelColor=181e26)](https://github.com/Bytehaven-dev/PixelPen/releases)
[![Tauri](https://img.shields.io/badge/Tauri-2.x-f59e0b?style=flat-square&labelColor=181e26)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2024-f97316?style=flat-square&labelColor=181e26)](https://www.rust-lang.org/)
[![Vite](https://img.shields.io/badge/Vite-8%20%28Rolldown%29-646cff?style=flat-square&labelColor=181e26)](https://vite.dev/)
[![React](https://img.shields.io/badge/React-19%20%2B%20TS%207-61dafb?style=flat-square&labelColor=181e26)](https://react.dev/)
[![主程序 GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-22c55e?style=flat-square&labelColor=181e26)](#licensing)

[![Godot](https://img.shields.io/badge/Godot-4.3%2B-478cbf?style=flat-square&logo=godotengine&logoColor=white)](plugins/godot/addons/pixelpen_runtime/README.md)
[![Unity](https://img.shields.io/badge/Unity-2022.3%20%2F%206-222c37?style=flat-square&logo=unity&logoColor=white)](plugins/unity/com.pixelpen.importer/README.md)

**简体中文** · [English](README_EN.md)

[下载最新版](https://github.com/Bytehaven-dev/PixelPen/releases/latest) · [更新日志](CHANGELOG.md) · [示例工程](#samples) · [核心特性](#features) · [架构概览](#architecture) · [导入与导出管线](#pipeline) · [引擎插件](#plugins) · [CLI 自动化](#cli) · [快捷键](#shortcuts) · [从源码构建](#build) · [作品商用与开源协议](#licensing)

</div>

---

**PixelPen** 是一款基于 **Tauri 2 + Rust + React 19** 构建的轻量级离线像素创作桌面软件。它将像素绘制、帧动画、瓦片地图、2D PBR 法线/发光材质、游戏战斗元数据（锚点、九宫格、判定框、挂点、帧事件）、纸娃娃换装系统以及多引擎一键导出整合进同一套工作流。保存导出预设并启用自动同步后，按 `Ctrl+S` 即可同时更新 Godot、Unity 等游戏工程中的资源。界面支持简体中文和英文。

<a id="samples"></a>
## 示例工程

想试试画瓦片、做角色动画，或者看 Agent 怎么画出一瓶药水？点击下方动图或作品名，下载 `.pxp` 工程，拖进 PixelPen 就能接着画。

在主页点示例就能打开可编辑的副本。如果看到的是最近项目，先点「示例工程」。画到一半想看示例，点左上角的 PixelPen 标志回到主页，或按 `Ctrl+K` 搜索作品名。当前画稿会留在原来的标签里。

<table>
  <tr>
    <td align="center" width="50%"><a href="src-tauri/assets/harbor.pxp"><img src="docs/samples/harbor.gif" width="400" alt="潮汐灯塔，落日下的海面波光、迎风旗帜与帆船" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/fox.pxp"><img src="docs/samples/fox.gif" width="160" alt="林间邮差，六帧狐狸角色动画" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/potion.pxp"><img src="docs/samples/potion.gif" width="144" alt="星糖药水，移动火把对照星芯自发光" /></a></td>
  </tr>
  <tr>
    <td valign="top"><b><a href="src-tauri/assets/harbor.pxp">潮汐灯塔</a></b> · 160 × 96 · 8 帧<br/>在调色板切换「清晨薄雾」或「月下归航」。点亮「航标灯束」层，播放动画，再关掉「粼粼波光」观察倒影。</td>
    <td valign="top"><b><a href="src-tauri/assets/fox.pxp">林间邮差</a></b> · 48 × 48 · 6 帧<br/>展开调色板的「默认皮肤」，换上晚樱、鸢尾或琥珀色围巾。播放「等风来」看六帧配色。</td>
    <td valign="top"><b><a href="src-tauri/assets/potion.pxp">星糖药水</a></b> · 32 × 32 · 1 帧<br/>在「光照」开启预览，选「地牢火把」拖动点光源。到「自发光」开关通道，对比瓶心的 17 个像素。</td>
  </tr>
</table>

首次打开 PixelPen，在首页选「功能导览」，可以用《林间邮差》的副本熟悉编辑器。也可以直接选「给狐狸换色」，换一条喜欢的围巾、播放动画，再把选中的一帧导出为透明 PNG。

想从空白画布开始，选「画第一颗心」。参考图上的蓝框会提示下一格，轮廓闭合后就能用油漆桶填色。导览和两项跟练都可以从「帮助」重新打开。

《星糖药水》的示例工程内含法线、自发光和高光材质。想看原画的绘制过程，点桌面版「Agent → 试画内置示例」，无需外部模型。试画完成后从「视图 → 画面对比与基准 → Agent 作画前后对比」拖动分隔线查看变化。

示例及预览 © 2026 PixelPen contributors，采用 [CC BY 4.0](examples/LICENSE.md)。[试画数据](examples/live-drawing.json)也可单独查看。你自己的原创作品可自由商用。

---

## 检查动画与导出

- 在「文件 → 打开或导入」选择 PNG、GIF、Aseprite 或 PXP。Aseprite 文件有非透明像素超出画布时，先核对涉及的图层和帧，再决定裁切导入或取消。整张精灵表可用「导入精灵表」逐帧核对切片。
- **调整动画节奏**。点时间轴的「默认 FPS」设置新帧时长。要调整已有动画，可选「所选帧」或「全部帧」。只想看快放、慢放时，改「预览倍速」即可。
- **取色和换皮**。在《林间邮差》里切换围巾配色。吸管默认「取源色」，补画的色板像素能跟随皮肤切换。想直接采样看到的颜色时，选「取显示色」。
- **找到图层再改色**。按住 `C` 点击画布选层，松开回到原工具。明暗笔的「替色」把前景色换成背景色，右键反向替换，保留像素透明度。
- **导出一张图**。在时间轴选中一帧，打开「文件 → 导出当前帧 PNG」，或按 `Ctrl+K` 搜索 PNG。核对帧号、皮肤和目录，可选原尺寸、4× 或 8×，保留透明背景。预览缩放不改变导出尺寸。
- **检查动作接缝**。在洋葱皮设置里打开「首尾循环」，优先对照临时循环，其次是当前 Tag，最后是全部帧。右键单帧帧头选择「等时拆帧」，可在保持总时长的同时得到两帧独立的画面。事件保留在原帧。
- **整理动画**。矩阵里的「清空所选格」和 `Delete` 会清空选中的可编辑单元格。删除整帧会影响所有图层。想保存一段临时循环，可以暂停后从循环范围新建 Tag。
- **导出一段动画**。按 `Ctrl+E` 选择 GIF、APNG 或 WebP，使用合并图层输出。可沿用时间轴播放范围，或在「帧范围」选「指定 Tag」来保留方向和循环设置。拖动滑块核对帧序。范围仅对本次导出生效。
- **检查滑步**。在引擎检查器中为脚底设置挂点及各帧位置。打开「动画 → 支撑脚滑移检查」，选一只或两只脚的挂点。点击接地起始帧，按住 `Shift` 点击结束帧，至少连续两帧。输入水平速度，单位为原画像素/秒，向右为正。点击超差记录跳回时间轴。接地标记只保留在当前标签中。
- **对照改动**。用「视图 → 画面对比与基准 → 保存当前帧为对比基准」固定一帧。在「画面对比」里切换基准、上次保存和最近一次 Agent 作画记录，查看卷帘、混合或差异。
- **继续未完成的工作**。在恢复窗口选择「稍后」后，从主页的「待恢复」找回快照。打开最新恢复副本后，选择「关闭并保留快照」可稍后继续。永久丢弃会清除该组恢复版本，磁盘原稿仍保留。
- 按 `Ctrl+E`，选好目标和帧范围，点「输出清单」核对文件路径、尺寸和重名项。确认后再点「立即导出」。
- 在「批量整理素材」中查看当前文件和处理进度。修复源文件后点「仅重试失败项」，沿用本批设置，跳过已成功的文件。遇到同名输出，先换目录或处理重名。
- 在「作品检查」里选「半透明」或「色板外」，点「下一问题帧」扫描动画。再次点击会跳转到下一处，也能在列表中直接选帧。

<a id="features"></a>
## 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>专业像素绘制引擎</h3>
      <ul>
        <li><b>油漆桶与魔棒</b>按住预览，横拖调整容差，松开应用。支持斜角连通、同色横竖线临时封口和边缘扩缩，可参考可见层给独立图层上色。</li>
        <li><b>笔刷预设与手绘</b>支持 7 支内置笔刷、自定义预设、收藏与最近使用。工具独立记忆参数，支持四档稳定器、数位笔压感曲线和 1 px 线条修整。</li>
        <li><b>印章笔刷</b>　按 <kbd>Ctrl+B</kbd> 把已有选区变成印章。没有选区时，拖框取样，松手就能盖章。选用印章笔刷后，点工具栏的「印章库」就能挑选、绘制或修改图案。「我的印章」在本机跨工程复用，「本工程」随文件分享，每个工程最多保存 16 枚。</li>
        <li><b>丰富工具组</b>　铅笔可精确绘制单像素，画笔可调硬度和不透明度，橡皮擦可调硬度和擦除强度。另有抖动、喷枪、明暗、噪点涂抹、油漆桶、像素渐变、直线、贝塞尔曲线、像素文字、矩形、椭圆、对称绘制与等距网格。</li>
        <li><b>选区与变换</b>支持矩形与椭圆选框、套索、魔棒、只移选框、拖动复制、画布对齐和精确输入位置与尺寸。可使用 <b>RotSprite</b> 旋转像素，或跨图层、跨帧批量变换。</li>
        <li><b>完整图层系统</b>：支持栅格、分组、参考图、Tilemap 四类图层，提供剪贴蒙版、透明度锁、12 种混合模式（前端与 Rust 像素级一致）及实时描边（Solid / SelOut）。</li>
        <li><b>取色与调色</b>支持 7×7 像素放大镜、可见层或当前层取色、保留透明度、RGB / HSV 数值编辑、最近 12 色与星标收藏。</li>
        <li><b>色阶与调色板</b>可固定基色，生成冷暖或前背景混合色阶，直接用于明暗笔、渐变或调色板。内置调色板预设、灰度明度检视（<code>V</code>）、多皮肤变体与 LUT 换皮导出。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>帧动画与运动辅助</h3>
      <ul>
        <li><b>双模式时间轴</b>：在帧条与 Cel 矩阵之间自由切换，支持每帧独立时长、关联 Cel、动画标签（正向 / 反向 / 往返、循环控制）与洋葱皮。</li>
        <li><b>运动表现工具</b>：支持运动轨迹（<code>A</code>）、涂抹帧（Smear）与次级运动辅助，内置音频轨道同步以便精准卡点。</li>
        <li><b>工作台布局</b>　工具属性栏可以停靠在画布四边。按 <kbd>Shift+V</kbd> 对照两个视图，按 <kbd>F4</kbd> 进入专注模式。主题可选深色、浅色或跟随系统。菜单和面板动效会跟随系统的「减少动态效果」设置。</li>
        <li><b>常用操作</b>　按 <kbd>Ctrl+K</kbd> 搜索命令，按 <kbd>Ctrl+Shift+B</kbd> 打开项目资产抽屉。还可以查看历史快照，或按 <kbd>F1</kbd> 自定义快捷键。</li>
        <li><b>数据安全保障</b>：原子写入 <code>.pxp</code> 工程文件，并按间隔自动写入崩溃恢复快照。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>瓦片地图与 2D PBR 光照</h3>
      <ul>
        <li><b>无缝瓦片工作流</b>支持实时平铺预览与环绕绘制（<code>T</code>）、像素和瓦片网格（<code>K</code> / <code>Shift+K</code>）、地图笔刷旋转与翻转、瓦片集提取及自动瓦片沙盒。检查 16 格或 47 格图集时，可以定位缺失组合和全透明瓦片。在地图上修一个像素时，选「仅此格」可保持其他副本不变。</li>
        <li><b>2D 法线与 PBR 材质</b>：内置法线球取色器与自动法线生成，可同步管理法线（<code>_n</code>）、高光/光滑度（<code>_s</code>）与自发光（<code>_e</code>）通道。</li>
        <li><b>实时多光源预览</b>：在编辑器内直接预览 2D 多光源实时光照与自发光 Bloom 效果。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>游戏元数据与纸娃娃系统</h3>
      <ul>
        <li><b>引擎级标注</b>：可视化编辑逐帧 Pivot 锚点、UI 九宫格（9-Slice）、判定框/受击框（Hitbox / Hurtbox）、带旋转角度的命名挂点（Socket）以及帧事件（Frame Event）。</li>
        <li><b>纸娃娃换装</b>：将图层组设为槽位（Slot），编排部位部件与套装预设（Outfit），导出时可按 <code>bySlotItem</code> 自动拆件并生成清单。</li>
        <li><b>多帧素材库</b>按 <code>Ctrl+Shift+C</code> 收藏选区、图层组或整段动画。切到其他工程后按 <code>Ctrl+Shift+V</code>，预览并拖动定位，放到新图层或打开为独立工程。素材保存在本机，逐帧保留位移与时长。</li>
        <li><b>工程还原点</b>按 <code>Ctrl+Alt+R</code> 为当前工程创建本机还原点。可按名称搜索、逐帧对照，再打开为独立副本。保存和退出后还原点仍会保留。副本默认关闭保存时自动同步。</li>
        <li><b>多工程保存</b>按 <code>Ctrl+Alt+S</code> 勾选要保存的标签。磁盘上已变化的工程单独核对，可对照两份画面、另存为、重新加载或确认覆盖。</li>
        <li><b>快速定位</b>按 <code>Ctrl+P</code> 搜索图层和父组、动画标签、标记、帧事件或工程。输入 <code>#128</code> 可跳到第 128 帧。按 <code>Ctrl+K</code> 切换到命令搜索。</li>
        <li><b>动作扩展库</b>按 <code>Ctrl+Shift+M</code> 编辑描边、去杂点、裁边、法线与同步步骤，自动预览逐帧效果，保存后按 <code>Ctrl+K</code> 运行。可导入<a href="examples/sprite-tools.pxpack.json">精灵加工坊示例包</a>，也可按<a href="docs/action-packs.md">动作包格式说明</a>制作和分享自己的动作。</li>
        <li><b>项目资产与批量同步</b>按 <code>Ctrl+Shift+B</code> 打开资产抽屉。按路径、预设、引擎或同步状态筛选，收藏常用资产，勾选工程并预览输出，可只重试失败项。默认只写入有变更的自动预设，手动预设可按需加入。</li>
        <li><b>保存即同步</b>在导出窗口勾选「保存时自动同步」，点击「保存预设并导出」，然后按 <code>Ctrl+S</code> 保存工程并同步。按 <code>Ctrl+Shift+E</code> 可手动同步当前工程的全部预设。单次选择的皮肤和帧范围不写入预设，想保留单次结果时请另取文件名。</li>
      </ul>
    </td>
  </tr>
</table>

---

<a id="architecture"></a>
## 架构概览

PixelPen 采用前后端职责清晰分离的混合原生架构，前端专注实时画布交互，Rust 原生层负责高性能像素管线、图集打包、文件原子读写与无头 CLI：

```mermaid
flowchart LR
    subgraph UI["前端交互层 · React 19 + TypeScript + WebView2"]
        Canvas["像素画布 & 双视口预览"]
        Tools["绘制 / 选区 / 动画 / 瓦片 / PBR 工具"]
        Meta["游戏元数据 & 纸娃娃编辑器"]
    end

    subgraph Core["原生核心层 · Tauri 2 + Rust"]
        IO["PXP 工程校验 · 原子写入 · 崩溃恢复"]
        Importers["多格式导入器 (PNG / Aseprite / GIF / 智能切片)"]
        Packer["Rust 图集打包 & 12 混合模式合成器"]
        Exporters["14 种导出器 & 保存自动同步"]
        CLI["无头 CLI · 资产质检 (Lint) · 批处理宏"]
    end

    subgraph Targets["下游引擎与产物"]
        Godot["Godot 4 (SpriteFrames / TileMapLayer)"]
        Unity["Unity 2D (Animator / SpriteData)"]
        Other["Unreal Paper2D / Tiled / LDtk / Aseprite"]
        Media["PNG 图集序列 / GIF / APNG / WebP"]
    end

    UI <-->|"Tauri IPC & 二进制数据包"| Core
    Exporters --> Godot
    Exporters --> Unity
    Exporters --> Other
    Exporters --> Media
    CLI --> Exporters
```

---

<a id="pipeline"></a>
## 导入与导出管线

### 支持的导入格式

| 格式 / 来源 | 说明 |
| --- | --- |
| **PixelPen 工程 (`.pxp`)** | 原生 `.pxp` 工程格式，单画布最高支持 `1024×1024`、64 图层、512 帧，支持文件关联直接双击打开 |
| **PNG 图片与精灵表** | 支持单帧透明 PNG 导入、固定网格切分，以及 **自动检测边界的智能切片**（Smart Slice） |
| **Aseprite (`.ase` / `.aseprite`)** | 直接导入图层、帧、标签与调色板，也可通过 CLI 批量转为 `.pxp` |
| **动画 GIF (`.gif`)** | 自动按帧拆解并保留帧延迟与像素去重 |
| **音频参考轨道** | 支持 WAV / OGG / MP3 / FLAC / M4A / AAC / OPUS / AIFF / WebM 辅助动画对轨 |

多选或拖入同尺寸 PNG，选择「作为动画导入」，即可在一条时间轴上重排图片、调整帧时长并保留透明帧。选择「分别打开」会继续使用独立标签。

工程保存会记录当前项目使用的材质、遮挡和引擎预设数据。覆盖已有文件前，PixelPen 会列出所需的格式变更，并可选择「另存副本」。

### 为 3D 模型画材质

在「绘制 → 图层」中展开带 PBR 标记的底色层，可以单独编辑六个子通道。搜索或切到子通道会自动展开。折叠只改变列表显示。工程保留七张独立的栅格层，可以清空像素，不能删除通道。

1. 按 `Ctrl+N`，选「3D 材质」画一张能重复铺满墙面的贴图，或选「3D 材质图集」并指定单格边长。图集的宽和高都要是单格边长的整数倍。
2. 在右侧「材质」里画底色和高度，拖动「起伏」实时查看凹凸效果。按 `Esc` 取消拖动，松手后按一次 `Ctrl+Z` 就能撤销整次调整。点「从高度生成并精修」会把本帧的凹凸复制到手绘层，并让整个工程使用手绘法线。只想重算一块砖时，先圈出它再点「仅更新选区」。这会保留选区外的笔触和当前法线来源。要让手绘细节参与导出，在「法线来源」选「手绘」。
3. 拖动模型查看不同角度，按住 Shift 拖动灯光。在「通道检查」中单看法线或粗糙度，或暂时关闭法线、固定粗糙度来排查接缝。切回「完整材质」检查效果。用「定位」查找对应像素，用「绘制」在可见面落笔。图集下可用「贴格」更换面上的瓦片。多个面共用贴图像素时，先确认影响范围。
4. `Ctrl+S` 保存材质工程。模型和 UV 修改需单独点模型视图里的下载图标保存为 GLB 副本。支持含 UV0 的未压缩静态 GLB，最多 64 MB、10 万三角形。副本使用当前工程材质，并将变换写入顶点。
5. 在桌面版按 `Ctrl+E`，选 Godot 4 输出 `ORMMaterial3D` 的 `.tres`，或在 Unity 项目 Assets 内导出 URP Lit 的 `.mat`。也可单独导出四张 PNG。重导同一材质会更新贴图，保留已识别的引擎材质及用户参数。

同一工程也可以切到「2D 精灵光照」。生成法线、导出精灵和同步图片预设时，底图由底色和可见画稿组成。3D 数据层不会盖住精灵。停用 2D 法线后默认显示原图，仍可从显示菜单选「法线」或「叠加」查看已有笔迹。

### 14 种导出目标

内置 Rust 图集打包器支持 **自动裁边（Trim）、重复帧去重（Dedup）、边缘扩边（Extrude）、内边距（Padding）、1–8× 整数缩放、多种布局（`packed` / `grid` / `stripH` / `stripV`）、2 的幂次/方形约束**，以及按图层 / 标签 / 纸娃娃槽位拆分和 **Diffuse / 多变体 / LUT 换皮** 模式。

| 分类 | 导出目标 (`--target`) | 输出说明 |
| --- | --- | --- |
| **Godot 4** | `godot-spriteframes` | `.tres` SpriteFrames、图集、`.meta.json`、可选 PBR 贴图及纸娃娃清单。启用自发光时附带 `_pbr.tscn` 场景 |
| | `godot-tileset` / `godot-tilemap` | 原生 Godot `TileSet` 资源与 `TileMapLayer` `.tscn` 场景 |
| **Unity 2D** | `unity-2d` | 图集、`.pixelpen.json`、可选材质图和 LUT。启用自发光或 URP 2D 受光时附带 `_pbr.prefab`，插件可接入逐帧数据 |
| **Unreal** | `unreal-paper2d` | Paper2D 兼容精灵图集与描述数据 |
| **地图与互操作** | `tiled-tsx` / `tiled-tmx` | Tiled 瓦片集（`.tsx`）与地图文件（`.tmx`） |
| | `ldtk-json` | LDtk 关卡编辑器兼容 JSON |
| | `aseprite-json` | Aseprite JSON（支持 `hash` 与 `array` 两种格式） |
| **通用媒体** | `png-sheet` / `png-sequence` | 合并图集或逐帧 PNG 序列 |
| | `gif` / `apng` / `webp` | 动图与无损/透明静态及动画导出 |

### 给 2D 精灵画法线

按 `Ctrl+K` 搜「编辑法线」，或打开右侧「光照 → 法线」。点「手绘」可对着淡色原图落笔。工具属性栏可选方向、平面、凸起、凹陷或平滑，按住 `Alt` 点击已有法线取方向。切换「原图 / 法线 / 叠加 / 光照」只改变画布显示。查看图层后仍在编辑法线，改画颜色时把编辑目标切回「基础色」。

点「轮廓试照」可先看效果。调节轮廓、斜角宽度和凹凸强度，拖动画布上的太阳检查受光方向。如果阴影或半透明边缘也被当成了实体，调高「轮廓阈值」。默认值 1 会保留所有非透明像素。

- 「生成当前帧」遇到已有法线时，可以只填充空白像素，保留手绘的法线方向。要用新轮廓替换原图，选「覆盖本帧」。
- 「生成全帧」可以只补缺失帧。「全部重算」会替换已有法线，包括手绘部分。整批生成可取消，完成后按一次 `Ctrl+Z` 即可撤销。
- 法线球显示实际写入的颜色。镜像、旋转和对称绘制时，法线方向也会跟随变换。高光笔选「无高光」可消除局部反射，擦除则恢复默认高光。

整个工程的 2D 法线共用一种 Y 方向。旧工程默认按 +Y 读取。如果原图按 DirectX 编码，请打开「源法线为 −Y（DirectX）」再保存。这个选项决定如何读取和生成法线，保留已有贴图字节。普通图片保留源方向，Godot 和 Unity 导出 +Y，Unreal 导出 −Y。

### 从导出窗口设置光照

桌面版按 `Ctrl+E`，在「光照与材质」选择输出方式。无需先打开右侧光照面板。默认沿用工程设置，临时调整仅对本次导出窗口生效，不会改写工程、预设或保存时自动同步的内容。

- **原色**只输出画面颜色，跳过材质贴图。
- **PBR 贴图**保留原色，另存法线 `_n`、高光 `_s`、自发光 `_e`。可直接启用已绘制但关闭的通道。没有材质时默认从轮廓生成法线，也可选择高光材质和原图中的发光色。已绘制的动画通道保留原有空帧。点击预览上方的通道名可逐张查看，切换预览不影响输出。
- **烘焙光照**把可见图层、当前预览皮肤、多光源、辉光和 CRT 一起写进像素。可沿用画布光照或另选情景，点击「临时材质」即可在这里调整贴图。支持 PNG 单帧、图集、序列及 GIF、APNG、WebP。需要半透明发光和精确帧时长时，动画建议选 APNG 或 WebP。

临时生成贴图和烘焙适用于最大 1024 × 1024 的画布。烘焙输出为合并画面，无额外材质图。使用自动同步的工程请为临时结果另取文件名，避免下次保存时覆盖。

**引擎受光选项**　在「PBR 贴图」下，Godot 可选「Godot 高光格式」，将强度写进 RGB、光滑度写进 Alpha。Unity 可选「URP 2D 受光预制体」，使用 2D Renderer 并在 Light 2D 上启用法线，支持同时使用法线、换皮和自发光。Unity 的 `_s` 保留给自定义着色器。引擎光源各有自己的衰减与高光算法，需要保留编辑器的光照效果时请选择「烘焙光照」。

**导出到 Godot** 时选择「Godot SpriteFrames」，在「PBR 贴图」中启用「自发光」。将「Godot 资源目录」留空，把同批文件放进项目的同一目录，拖入 `{名称}_pbr.tscn` 即可播放动画并显示自发光。法线和高光会响应场景中的 Light2D。启用新版 [PixelPen Runtime](plugins/godot/addons/pixelpen_runtime/README.md) 后，同一个场景会从同名 `.meta.json` 自动读取逐帧锚点、事件、挂点和判定框，已有的手动绑定会保留。

**导出到 Unity** 时选择「Unity 2D」，在「PBR 贴图」中启用「自发光」。将导出目录整体放入 `Assets`，保留 `.meta`、C# 播放脚本、材质和着色器。等待编译完成后，将 `{名称}_pbr.prefab` 拖入场景即可播放并显示自发光。通过 Package Manager 安装新版 [PixelPen 2D Importer](plugins/unity/com.pixelpen.importer/README.md) 后，同一个预制体会在运行时自动接入逐帧锚点、事件、挂点和判定框。插件还会生成可供 Animator 使用的切片和动画片段。

### 地图与引擎动画

导出可编辑的 Tiled、Godot 或 LDtk 地图时，栅格层特效会写入对应图片。若可见的瓦片层或组启用了实时特效，导出会指出受影响的图层。可关闭特效，也可勾选「忽略瓦片层和组的实时特效」保留地图结构。命令行使用 `--omit-map-effects`。原有的 `--allow-map-approximation` 只允许近似处理组透明度、混合和剪贴。

Godot SpriteFrames 和 Unity 2D 按有限播放次数展开帧索引，共用图集切片。每张图集的有限多轮动画合计最多展开 131,072 个播放帧。合计超限时可按标签拆分。Unity 还会检查展开后相邻关键帧的时间是否重合。遇到这两种限制时，可减少播放次数，或显式允许超限动画只播一轮（`--allow-single-cycle`）。

---

<a id="plugins"></a>
## 配套游戏引擎插件

在 Godot 中手动修改过 SpriteFrames 的播放速度或帧序后，自动同步会保留有冲突的预设文件，其他独立预设仍可更新。要覆盖改动，请先在导出窗口核对输出清单。旧版输出缺少生成记录时，内容有差异也需要确认。

Unity 重导时会保留手动修改过的动画事件。动画时长发生变化后，请核对音效和攻击事件的触发时间。想恢复 PixelPen 清单中的事件，选中生成的动画片段，执行 `Assets → PixelPen → Use Manifest Events`。

Godot 和 Unity 两个引擎插件均采用 MIT 许可证，可用于闭源商业游戏。分发插件或其实质性部分时，请保留插件随附的版权声明和许可全文。

| 引擎 | 插件目录 | 兼容版本 | 主要能力 |
| --- | --- | --- | --- |
| **Godot** | [`plugins/godot/addons/pixelpen_runtime`](plugins/godot/addons/pixelpen_runtime/README.md) | Godot 4.3+ | `PixelPenMetadataPlayer` 实时同步逐帧 Pivot、碰撞框、挂点与帧事件；支持 `TileMapLayer`、`PixelPenPaperDollRig` 纸娃娃换装、2D PBR 自发光及 LUT 换皮着色器 |
| **Unity** | [`plugins/unity/com.pixelpen.importer`](plugins/unity/com.pixelpen.importer/README.md) | Unity 2022.3 LTS / Unity 6 | 基于 `AssetPostprocessor` 自动配置 Point/无压缩/PPU/切片/九宫格并保留 GUID；自动生成 `.anim` 与事件、`PixelPenSpriteData` 运行时资产、纸娃娃清单及 `PixelPen/Palette Swap` 着色器 |

---

<a id="cli"></a>
## 无头 CLI 与自动化管线

在「Agent → 客户端配置」中，可为本机 Codex、Antigravity 和受支持的 DeepSeek Harness 一键配置 MCP。DSH 桌面版与 Web 版可分别选择。绘画任务继续在原客户端中发起。

升级后如果助手找不到新工具，先看「客户端配置」。显示「配置指向旧路径」时，点「更新路径」，核对后再确认。路径正确但显示「旧版 MCP」时，在对应客户端重连 PixelPen，刷新工具列表，再把「重新验证」生成的指令发给助手。看到「已验证 · 版本匹配」就能确认这次请求用的是当前版本。PixelPen 不会主动关闭正在作画的进程。

支持新版协议的客户端还可以在开画前用表单确认画布设置，或在后台导出并查询结果。旧客户端仍可直接指定参数和等待导出完成。详见[助手接入指南](docs/ai-agent-integration.md#协议版本与客户端能力)。

欢迎页没有打开任何工程时，直接告诉助手「画一个 64×64 的宝箱，做 6 帧开启动画」。助手可以用 `pixelpen_live_create` 在当前窗口新建未保存的画布，第一次保存再选路径。已有工程时，指定要画的标签，或明确要求新建。仅连接和检查状态不会创建工程。

局部返修时，先选图层、帧并圈出范围，再从「编辑」选择「限定此选区并复制指令」。审阅多支画笔的草稿时，可以在「整图」和「当前画笔」之间切换。「整层草稿」显示这一层的完整效果，「当前画笔差异」只标出这支笔改了哪里。逐支选好要保留的内容再应用，按一次 `Ctrl+Z` 就能撤销整次改动。

右键工程标签，选择「指定为 Agent 作画标签」。Agent 可通过 `pixelpen_live_stream` 边生成边画，也可以把模型的文本增量直接写入 `pixelpen --cli live-stream`。切换到其他工程时，原标签会继续显示作画进度，完成后可一次撤销。在「Agent → 客户端配置」点「复制只读检查」，让助手回报当前工程、帧、图层和版本。锁定标签后复制的上下文会改为只读评审指令。Agent 可读取未保存的画布，在副本上预览绘制结果，再按版本提交可撤销的编辑。

**免安装绘画指导**　`pixelpen_live_status` 成功时会在 `artGuide.guide` 中返回完整的[像素美术工坊总览](plugins/agent-skill/SKILL.md)。助手可按任务用 `pixelpen_art_guide` 补读专题。比如精修人物时，传入 `{"topics":["character","style","light"],"includeOverview":false}`，一次获取人物结构、画风与服装、光影三篇，省去重复的总览。参见 [Agent 接入指南](docs/ai-agent-integration.md)。

在连接中心选择「导出完整技能包」，可以离线查看主指导、八篇专题和[安装说明](plugins/agent-skill/INSTALL.md)。支持技能的客户端可直接加载解压后的 `pixelpen-studio` 文件夹。

作画时，时间轴和图层缩略图会随笔画更新。帧号旁的小铅笔表示 Agent 正在画这一帧。点击时间轴标题旁的定位按钮可找到它。想看 Agent 在另一帧画什么，点实时预览的「跟随 Agent 作画帧」，主画布会留在你正在编辑的帧。

流式作画每段都先在本地保存分层草稿。作画中按 `Ctrl+S` 可另存进度副本。正常完成且有改动时，已保存、没有其他未保存修改且磁盘版本仍匹配的工程会自动写回原文件，其余保留恢复副本。

在「Agent → 作画设置」开启「写入前确认」后，可以逐步确认，也可以选「仅本次范围内允许」。后者在开始时核对标签、版本、图层、帧和选区，结束时并排检查原图、草稿和差异，再决定应用、保留还是丢弃。切换标签不会中断正在进行的作画。

下表适用于已有进度的实时流。当前画布没有进行中的手势时，`Esc` 会停止作画。取色时按 `Esc` 只取消取色，Agent 继续作画。

| 写入前确认 | CLI 或 MCP 的 `cancel`、画布上的 `Esc` | 空闲 3 分钟 |
|---|---|---|
| 关闭（默认） | 丢弃本次草稿，原图不变 | 应用到原标签并保存恢复副本，不写回原文件 |
| 开启 | 保留独立草稿，原标签不变 | 保留独立草稿，原标签不变 |

右键作画标签可选「停止并保留草稿」或「丢弃草稿，保留原图」。从主页「待恢复」或异常退出后的「恢复上次工作区」中，选中「Agent 作画草稿」并点「恢复所选」，即可打开未保存副本。想继续画，点「从此草稿续画」，把新标签的指令交给 Agent，重新授权后从已接收的最后一笔继续。「丢弃所选… → 确认丢弃」会永久删除勾选组的全部恢复版本，磁盘原稿不变。

在 3D 材质工程中，Agent 可以指定底色、高度、手绘法线、粗糙度、金属度、环境光遮蔽或自发光图层。要在 3D 预览和导出使用手绘法线，请将法线来源切换到手绘。

使用 `--cli` 时先检查退出码（`0` 成功，`1` 执行失败，`2` 参数错误）。参数错误或导出前检查失败时，默认向标准错误写入文本。加上 `--json-errors` 可从标准输出读取这些错误的 JSON 报告。

以下 PowerShell 示例使用当前目录的便携版。`Out-Host` 用于在终端显示结果，自动化脚本可直接捕获输出并解析。

```powershell
# 1. 按目标格式导出（支持覆盖打包与引擎参数）
.\PixelPen.exe --cli export .\hero.pxp --target godot-spriteframes --out .\export --trim --dedup --extrude 1 | Out-Host

# 2. 按工程内已保存的预设导出，或增量批量同步整个工作区
.\PixelPen.exe --cli export .\hero.pxp --all-profiles | Out-Host
.\PixelPen.exe --cli batch-export .\art --all-profiles --changed-only | Out-Host

# 3. 将 Aseprite 工程转为 .pxp，旧脚本也可继续使用 import-aseprite
.\PixelPen.exe --cli import-image .\hero.aseprite --out .\hero.pxp | Out-Host

# 4. 资产规范质检（画布尺寸、图集内存预算、调色板约束、必填标签、判定框越界、同步状态）
.\PixelPen.exe --cli validate .\art --rules .\asset-rules.json | Out-Host

# 5. 运行前请备份目标目录。命令行会将结果写入 PXP，并执行动作中配置的导出。
# 检视工程结构与内存占用 / 执行批处理宏（描边、去杂点、自动裁边、生成法线、同步导出）
.\PixelPen.exe --cli inspect .\hero.pxp | Out-Host
.\PixelPen.exe --cli run-macro .\art --macro .\build-macro.json | Out-Host
```

---

<a id="shortcuts"></a>
## 快捷键速查

编辑软件内按 **`F1`** 可随时查看并自定义全部快捷键。

<details>
<summary><b>展开查看常用默认快捷键表</b></summary>

| 分类 | 操作 | 默认快捷键 |
| --- | --- | --- |
| **绘制工具** | 铅笔组（再按切换画笔，载入印章后也可切到印章） / 橡皮擦 / 抖动 / 明暗 | `B` / `E` / `D` / `S` |
| | 油漆桶 / 像素渐变 / 吸管 | `G` / `Shift+G` / `I` |
| | 油漆桶与魔棒预览 / 调整容差 / 取消 | 按住鼠标 / 左右拖动 / `Esc` |
| | 直线 / 贝塞尔曲线 | `L` / `Shift+L` |
| | 像素文字 | `Shift+T` |
| | 矩形 / 椭圆（按住 `Shift` 约束比例） | `U` / `O` |
| | 矩形或椭圆选框 / 套索 / 魔棒 / 平移 / 游戏标注 | `M` / `Q` / `W` / `H` / `J` |
| | 临时橡皮擦 / 调节笔宽或半径 / 恢复默认尺寸 | 按住 `E` / `Alt+右键横拖` / 双击笔宽或半径标签 |
| | 调节笔宽 / 框选印章或将已有选区转为印章 / 交换前背景色 | `[` `]` / `Ctrl+B` / `X` |
| | 临时取色 / 吸管选择前景或背景 / 取消取色 | 按住 `Alt` / 左键或右键拖动后松开 / `Esc` |
| | 最近色与收藏色 | 单击选色，`Shift+单击` 设为背景色，右键切换收藏 |
| **选区与编辑** | 自由变换 / 落位或播放 / 取消当前交互 | `Ctrl+T` / `Enter` / `Esc` |
| | 加选 / 减选 / 交集 | `Shift` / `Alt` / `Shift+Alt` 配合选区工具 |
| | 复制选中像素 / 微调选框或浮动像素 | `Ctrl+拖动` / 方向键移动 1 px，按住 `Shift` 移动 8 px |
| | 变换时锁轴 / 等比缩放 / 斜切 / 暂停吸附 | `Shift+拖动` / `Shift+拖手柄` / `Ctrl+拖边柄` / 拖动中按住 `Alt` |
| | 剪切 / 复制 / 粘贴 / 全选 / 取消选区 / 反选 | `Ctrl+X` / `Ctrl+C` / `Ctrl+V` / `Ctrl+A` / `Ctrl+D` / `Ctrl+Shift+I` |
| | 撤销 / 重做 / 方向键微移 1px（`+Shift` 8px） | `Ctrl+Z` / `Ctrl+Y` 或 `Ctrl+Shift+Z` / `方向键` |
| **图层与动画** | 新建图层 / 重命名图层 / 向下合并 / 剪贴蒙版 | `Ctrl+Shift+N` / `F2` / `Ctrl+M` / `Ctrl+Alt+G` |
| | 多选 / 连选 / 编组 / 解组 / 复制图层 | `Ctrl+单击` / `Shift+单击` / `Ctrl+G` / `Ctrl+Shift+G` / `Ctrl+J` |
| | 移动图层 / 锁定移动轴 / 选重叠图层 / 微调 | `N` / `Shift+拖动` / 右键 / 方向键（按住 Shift 移动 8px） |
| | 新建空白帧 / 上一帧 / 下一帧 / 运动轨迹 | `Alt+N` / `,` / `.` / `A` |
| | 临时切换洋葱皮 | 按住 `Shift+O`，松开恢复 |
| | 拖动播放头 / 临时循环区间 / 编辑帧标记 | 拖动时间轴刻度 / `Shift+拖动` 刻度 / 双击刻度 |
| **视图与瓦片** | 缩放 / 适应窗口 / 实际像素 / 临时平移 | `滚轮` / `0` / `Ctrl+1` / `Space+拖动` 或 `中键拖动` |
| | 像素网格 / 瓦片网格 / 平铺预览 | `K` / `Shift+K` / `T` |
| | 灰度明度检视 / 双视口 / 专注模式 | `V` / `Shift+V` / `F4` |
| | 瓦片刷旋转 / 水平翻转 / 垂直翻转 | `R` / `F` / `Shift+F` |
| **文件与同步** | 新建 / 打开 / 保存 / 另存为 / 关闭标签 | `Ctrl+N` / `Ctrl+O` / `Ctrl+S` / `Ctrl+Shift+S` / `Ctrl+W` |
| | 收藏为素材 / 多帧素材库 | `Ctrl+Shift+C` / `Ctrl+Shift+V` |
| | 工程还原点 | `Ctrl+Alt+R` |
| | 批量保存 / 下一个工程 / 上一个工程 | `Ctrl+Alt+S` / `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| | 快速定位 / 切换搜索分类 | `Ctrl+P` / `Tab` 或 `Shift+Tab` |
| | 动作扩展库 | `Ctrl+Shift+M` |
| | 命令面板 / 导出设置 / 同步全部预设 / 项目资产抽屉 | `Ctrl+K` / `Ctrl+E` / `Ctrl+Shift+E` / `Ctrl+Shift+B` |

</details>

---

## 获取与安装

### 直接使用（Windows / macOS）

前往 [最新版本页面](https://github.com/Bytehaven-dev/PixelPen/releases/latest)，按平台选择安装包。

- **Windows (x64)** 推荐使用 **NSIS 安装包 (`PixelPen_<version>_x64-setup.exe`)**，也可以选择 **便携版 (`PixelPen.exe`)**。两者都需要 WebView2 运行时。离线使用前请确认已安装，缺少运行时时安装程序会尝试联网下载。
- **macOS (Apple Silicon / M1 及以上)**：**磁盘镜像 (`PixelPen_<version>_aarch64.dmg`)**，将 `PixelPen.app` 拖入「应用程序」即可使用。
  - 由于开源版本暂未购买 Apple 开发者证书，首次打开若遇到系统提示「无法验证开发者」或「已损坏」，在终端执行一次以下命令放行即可：
    ```bash
    xattr -cr /Applications/PixelPen.app
    ```
- 自动更新可在 **帮助 → 检查更新** 或 **偏好设置** 中管理（Windows 便携版发现新版本时会引导前往 Releases 下载）。

---

<a id="build"></a>
## 从源码构建与测试

### 环境要求

- **OS**：Windows 10 / 11 (x64) + WebView2 Runtime，或 macOS 11+ (Apple Silicon / M1 及以上)
- **Node.js**：26 LTS（推荐 `v26.14+`，最低支持 `v24+`）
- **Rust 1.94+**（Edition 2024，当前锁定的 Tauri 插件要求至少 1.94），Windows 需 MSVC 工具链（`stable-x86_64-pc-windows-msvc`）与 Visual Studio C++ Build Tools

### 启动开发与打包

```powershell
# 克隆仓库
git clone https://github.com/Bytehaven-dev/PixelPen.git
cd PixelPen

# 安装前端依赖
npm ci

# 启动桌面开发模式（热重载）
npm run tauri -- dev

# 构建生产版本与 Windows NSIS 安装包
npm run tauri -- build --bundles nsis

# 在 Apple Silicon Mac 上构建应用和磁盘镜像
npm run tauri -- build --bundles app,dmg
```

构建产物默认输出在 `dist/` 与 `src-tauri/target/release/`（安装包位于 `src-tauri/target/release/bundle/nsis/`）。

> **版本与发布** 以根目录 `package.json` 为准，Tauri 直接引用该文件，Vite 将版本注入界面。手动修改版本后用 `npm run version:sync` 同步 Cargo 清单和两份锁文件，再用 `npm run version:check` 核对。推送对应的 `v<版本号>` 标签会触发[发布工作流](.github/workflows/release.yml)，并行测试、构建并签名 Windows x64 和 macOS Apple Silicon 版本。两端检查通过后，由 Windows 构建机生成 `latest.json` 和 `SHA256SUMS.txt` 并发布。
>
> 发布中断后，在 GitHub Actions 选择 **Re-run all jobs**，让两端在同一轮完成校验。重跑会复用同一提交的草稿，标题和正文未变时跳过改写。若之前的草稿变成 `untagged-*`，只有在能唯一确认它由 GitHub Actions 创建，且提交、标题和正文都匹配时，才会恢复版本标签。遇到冲突会停止，保留现有草稿供核对。

### 运行测试与跨端校验

```powershell
# 前端与工具脚本，和 CI 运行相同的测试
npm test

# 只检查 Agent 绘画与时间轴预览
npm run test:agent

# Rust 单元测试与 CLI / 导出端到端集成测试
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

`npm test` 与 `npm run test:ci` 收集 `src/` 和 `scripts/` 下的 `*.test.mjs`。新增的独立回归用例放在对应模块旁。TypeScript 与 Rust 共用 [四份混合模式和切片数据](tests/fixtures/)。Rust 每次生成最小的旧版工程，检查改名后的文件是否会被拒绝。本机若有原始归档，也会一并检查。

**本地回归**　已有本地测试脚本的开发者可用 `npm run test:local` 跑根目录 `tests/` 中的 Node 用例，或用 `npm run test:all` 依次跑仓库和本地两组。`npm run test:agent:local` 追加 Agent 审批、恢复和回放测试。

**完整自动回归**　备有本地 `tests/` 脚本和 Rust 工具链时，运行 `npm run test:regression`。命令先执行 Rust 测试，再跑两组 Node 用例，自动启用槽位排序和像素对照。回放、材质等样本在本轮生成。构建缓存默认共用 `src-tauri/target/`，可用 `CARGO_TARGET_DIR` 指定其他目录。浏览器和引擎验收脚本另行运行。

---

## 项目结构

```text
PixelPen/
├── src/                    # React 19 + TypeScript 编辑器界面与核心像素算法
│   ├── components/         # 时间轴、引擎元数据、纸娃娃、瓦片光照、双视口等面板组件
│   └── core/               # 绘制、选区、图层、动画、瓦片、法线/PBR、调色板、历史与国际化
├── src-tauri/              # Tauri 2 + Rust 原生桌面层与核心管线
│   ├── src/                # 工程读写、混合模式、图集打包、导入/导出器、CLI、Lint 与宏引擎
│   ├── assets/             # 潮汐灯塔、林间邮差、星糖药水工程
│   └── tests/              # 原生 CLI 与多引擎导出集成测试
├── examples/               # 试画数据、动作预设与官方示例授权
├── plugins/                # 绘画指导和游戏引擎插件
│   ├── agent-skill/        # Agent 绘画指导与专题文档
│   ├── godot/              # Godot 4.3+ Runtime 插件
│   └── unity/              # Unity 2D Importer UPM 插件
├── public/                 # 前端静态资源与图标
├── BRANDING.md             # PixelPen 名称和标志使用规范
├── LICENSES/               # Creative Commons 许可全文与第三方组件声明
├── NOTICE                  # 分模块授权与第三方组件声明
└── LICENSE                 # 主程序 GNU GPL 第 3 版
```

---

<a id="licensing"></a>
## 作品商用与开源协议

**用 PixelPen 创作的原创作品可以自由商用。** 个人和团队都可以接商稿、卖素材包，或把角色、动画、地图、图集等用在闭源付费游戏里。你保留对作品享有的权利。PixelPen 不收取授权费或版税，不要求署名，也不要求公开作品、`.pxp` 工程或游戏源码。

仅使用编辑器、CLI 或 Agent 创作和导出，不会使作品适用 GPL。作品中使用的他人素材、字体、代码或第三方 AI 服务仍适用各自的授权和条款。使用 PixelPen 本身不会授予这些权利。

| 分发的内容 | 适用条款 |
| --- | --- |
| 主程序，包括编辑器、绘图与动画算法、CLI、Agent 和 MCP 实现 | [GNU GPL 第 3 版](LICENSE)（`GPL-3.0-only`）。可以商用、修改和收费分发。对外分发修改版时须按 GPL 第 3 版授权受其覆盖的整体，保留声明并标明改动和日期。分发二进制文件时须按第 6 条向接收者提供对应源码或获取途径。 |
| [Agent 绘画指导与专题文档](plugins/agent-skill/LICENSE.md) | [CC BY-SA 4.0](LICENSES/CC-BY-SA-4.0.txt)。分享文档须署名、附来源和许可链接并标明修改，分享改编版时须按相同或兼容许可授权改编部分。 |
| [官方示例素材与署名示例](examples/LICENSE.md)，包括《潮汐灯塔》《林间邮差》《星糖药水》和《精灵加工坊》预设 | [CC BY 4.0](LICENSES/CC-BY-4.0.txt)。允许商用和改编，分享时须署名、附来源和许可链接并标明修改。无须按相同许可发布改编版。 |
| [Godot 插件](plugins/godot/addons/pixelpen_runtime/LICENSE.md) 和 [Unity 插件](plugins/unity/com.pixelpen.importer/LICENSE.md) | 各自使用 MIT 许可证。可以随闭源游戏分发，保留相应的版权和许可声明即可。 |

例如，让 Agent 参考指导画一个原创角色，或用预设给自己的角色描边，都无须署名 PixelPen。把《林间邮差》的动画改色后放进游戏发行，则应在鸣谢或随附文档中注明来源、许可和改动。

官方构建的对应源码见[各版本发布页](https://github.com/Bytehaven-dev/PixelPen/releases)。详见[分模块授权与第三方组件声明](NOTICE)及 [PixelPen 品牌使用规范](BRANDING.md)。
