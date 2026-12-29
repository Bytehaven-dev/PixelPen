
# PixelPen Unity 2D Importer 4.0

适用于 Unity 2022.3 LTS 与 Unity 6。导入插件依赖 Unity 自带的 2D Sprite 包。

## 直接拖入自发光预制体

1. 在 PixelPen 按 `Ctrl+E`，选择 **Unity 2D → PBR 贴图 → 自发光**，确认发光色和每单位像素数。可直接导出到项目的 `Assets` 子目录。
2. 在其他目录导出时，复制整个文件夹到 `Assets`。保留 `.meta`、图集、`.pixelpen.json`、`.mat`、`.shader` 和 `PixelPenSprite_*.cs` 播放脚本。不要放进 Editor 目录。等待 Unity 编译完成后，把 `{name}_pbr.prefab` 拖入场景。无需安装插件或配置 Animator。首个标签默认自动播放，修改 **Initial Tag** 可以切换起始动画。
3. 要接入游戏数据，在 Package Manager 中选择 **Add package from disk** 并打开本插件的 `package.json`。新版插件会识别已有导出。进入播放模式或在游戏中实例化时，同一个预制体自动创建 `PixelPenMetadataPlayer`，从随预制体引用的清单读取元数据。以后的实例化也自动生效。原预制体不会写入对包的组件引用。

预制体的 Visual 子对象使用 SpriteRenderer 和已绑定的自发光材质，按实际帧时长、裁切区域和标签顺序播放。透明底上的发光仍可见。可以在材质中调整 **Emission Strength**。预制体默认使用 Unlit，支持内置渲染管线和 URP 2D。若需要向外扩散的光晕，请在项目中启用 HDR 和 Bloom。需要 Light 2D 动态法线光照的项目可以使用下文的切片和受光材质工作流。

首次导出会为引用的资源生成 Unity 所需的 `.meta`。再次导出到同一目录会沿用已有 GUID，保留 Unity 中的导入设置。已有的旧工程需要重新导出以获得预制体。请将自定义组件和修改保存在场景实例、外层对象或 Prefab Variant 上，以免下次导出覆盖生成文件。

## 在预制体上使用逐帧数据

- 预制体根节点保持游戏中的位置，Visual 子对象应用逐帧锚点与镜像。插件和预制体共用一个播放进度。
- 将已有挂点或带 BoxCollider2D 的对象放在根节点下，按挂点或判定框的 ID 或名称命名。ID 优先，大小写敏感。插件按帧同步位置、角度和判定范围。缺失时隐藏挂点或关闭碰撞。运行时新增这些子对象后可调用 `RefreshBindings()` 重新匹配。
- 在根节点脚本中通过 `GetComponent<PixelPen.PixelPenMetadataPlayer>()` 取得播放器。订阅 `FrameEvent` 可接收事件名和字符串载荷。`Data`、`CurrentTag` 和 `CurrentFrame` 可用于下文的查询。播放脚本在第一次 Update 发出起始帧事件，可在 Start 订阅。

```csharp
private void Start()
{
    var player = GetComponent<PixelPen.PixelPenMetadataPlayer>();
    if (player != null)
        player.FrameEvent += (name, payload) => Debug.Log($"{name} {payload}");
}
```

## 使用切片和 Animator

1. 在 Unity 的 Package Manager 中选择 **Add package from disk**，打开此目录的 `package.json`。
2. 在 PixelPen 创建 `unity-2d` 导出预设，将输出目录指向 Unity 工程里的 `Assets` 子目录，并启用保存时同步。保存工程后，Unity 会读取同目录的 `{name}.png` 和 `{name}.pixelpen.json`。已有图集可在 Unity 中执行一次 Reimport。
3. 首次导入会设置 Point、无压缩、无 mipmap、PPU、多精灵切片、各帧 Pivot 和九宫格。缺省逐帧 Pivot 时使用文档 Pivot。需要材质贴图时，请在 PixelPen 中随图集导出对应通道，保留同目录的贴图和清单。
4. 把生成的 `{name}_{tag}.anim` 加入 Animator Controller。使用与 Animator 同一对象上的 SpriteRenderer。若裁切后的 Pivot 超出切片，片段会逐帧补偿精灵对象的本地 X/Y。用父对象控制角色移动和缩放，以使游戏逻辑和精灵偏移各自生效。

再次保存会在原路径更新片段和 `{name}_Data.asset` 并保留 GUID。同名精灵切片保留本地文件 ID。标签改名产生新路径，旧片段会保留以保护引用。标签内的文件名非法字符会转义，Tag 查询仍使用原名。生成文件带有源纹理的所有者标签，若生成路径已被其他资产占用，Unity 会保留现有文件并报告该路径。

帧事件使用事件名作为 `AnimationEvent.functionName`。在 Animator 对象上添加同名方法，例如 `public void sfx_step(string payload)`。

有限循环已展开到 `.pixelpen.json` 的 `frameIndices` 中，每轮复用原切片。导入器按这个顺序生成关键帧和事件，有限动画的 Loop Time 关闭。`plays` 表示序列已包含的轮数，0 表示无限循环。不要再按该数字重复播放片段。

## 运行时元数据

将 `{name}_Data.asset` 赋给脚本中的 `PixelPen.PixelPenSpriteData` 字段。帧号以零为起点，按 Tag 的实际播放顺序计数，含反向和往返帧。碰撞框与挂点均使用完整源画布左下角为原点的缩放后像素坐标。旋转是 Unity 坐标系下的角度。

```csharp
IReadOnlyList<PixelPenSpriteData.Hitbox> boxes = data.GetHitboxes("run", frame);
IReadOnlyList<PixelPenSpriteData.Socket> sockets = data.GetSockets("run", frame);
if (data.TryGetSocket("run", frame, "Hand", out Vector2 pixel, out float angle) &&
    data.TryGetSourceSize("run", frame, out Vector2 sourceSize))
{
    Vector2 local = (pixel - Vector2.Scale(data.GetFramePivot("run", frame), sourceSize)) / data.PixelsPerUnit;
    attachment.localPosition = local;
    attachment.localRotation = Quaternion.Euler(0f, 0f, angle);
}
```

挂点按名称精确匹配。碰撞框带有 `id`、`name`、`kind`、`rect`。需要读取自定义碰撞属性 `props` 时，可通过 `data.SourceManifest` 访问原始清单。

`GetFramePivot(tag, frame)` 返回逐帧锚点在完整源画布上的坐标。原点在左下，坐标按源画布宽高归一化。无效帧号和重新导入前的 3.0 数据资产使用 `Pivot`。上面的挂点可与 SpriteRenderer 平级，避免重复应用裁切补偿。

## 纸娃娃

在 `unity-2d` 预设选择 `bySlotItem`，将 `{name}.paperdoll.json` 与所有分件输出保留在同一 `Assets` 子目录。引用该分件的 `{part}_Data.asset`，通过 `data.PaperDoll` 读取底层、槽位、套装和导出文件名。槽位和部件使用 PixelPen ID，套装支持 ID 或名称。

1. 新建空角色对象，添加 **PixelPen → Paper Doll Rig**。选中同一份清单下的全部 `*_Data.asset`，一起拖到 **Parts**。升级插件后，已有分件请先重新导入。使用 LUT 时，将 **PixelPen/Palette Swap** 材质赋给 **Part Material**，通过 **Skin Index** 切换皮肤行。
2. **Initial Tag** 留空时播放第一个标签，**Initial Outfit** 留空时使用导出的默认装备。运行时调用 `rig.Play("swing")` 播放，`rig.SetFrame("swing", 2)` 停在第三个播放位置，`rig.Playing = true` 继续。需要在 Start 之前操作时，先调用 `rig.Initialize()`。
3. `rig.ApplyOutfit("knight")` 切换整套，`rig.ApplyOutfit(null)` 恢复默认。`rig.EquipItem("weapon", "sword")` 只换一个槽位，第二个参数传 `null` 可卸下。切换时保持当前帧与进度。请用工程实际的槽位和部件 ID 替换示例值。
4. 在根节点自动添加的 **Sorting Group** 上调整角色与场景的排序。槽位的 `frameOrder` 使用工程源帧号，未设置的帧恢复原图层顺序。倒放、往返、重复、截帧均按 `sourceFrameIndex` 查表。使用独立 Animator 时，把分件放到同一个 Sorting Group 下，生成的 `.anim` 已包含逐帧排序曲线。两种播放方式任选其一。

自定义播放器可以用 `data.TryGetSourceFrameIndex(tag, position, out var index)` 取得源帧号，再调用 `doll.GetSortingOrder(index)` 取得该分件的组内排序值。

```csharp
if (data.PaperDoll is PaperDollManifest doll &&
    doll.TryGetOutfit("knight", out var outfit) &&
    doll.TryGetSlot(armorSlotId, out var slot) &&
    slot.TryGetItem(outfit.GetItemId(slot), out var item))
{
    // Use item.id to look up the game's sprite or animation for this layer.
    Debug.Log(item.name);
}
```

`item.TryGetExport(outfit.variantId, out var files)` 查询已导出的独立变体，传 `null` 可查询原色。套装将槽位显式设空时，`outfit.GetItemId(slot)` 返回 `null`。

## 材质、自发光和换皮

PixelPen 1.7.0 导出的 `.pixelpen.json` 会写入 `materialMapsDeclared: true`。导入器按清单声明的文件名绑定以下贴图。

| 清单字段 | 同目录文件 | Unity 槽位 |
| --- | --- | --- |
| `normalImage` | `{name}_n.png` | `_NormalMap` |
| `emissionImage` | `{name}_e.png` | `_EmissionMap` |
| `specularImage` | `{name}_s.png` | `_MaskTex` |

字段为 `null` 时，后续单独放入同名文件也不会自动绑定。仅当旧清单未声明材质贴图且省略了对应字段时，导入器才按文件名后缀查找。若要手动绑定其他贴图，请选用不同的文件名或路径，重新导入时会保留该绑定。

使用 PixelPen 的 LUT 导出模式。在 SpriteRenderer 上使用 **PixelPen/Palette Swap** 材质，将 `{name}_lut.png` 赋给 `_PaletteLut`，通过 `_SkinIndex` 选择行。第 0 行是原始配色，只有一行的 LUT 可直接使用。导入器会将索引图按线性数据导入，图集和 LUT 都使用 Point、无压缩、无 mipmap。为保持精确索引，将它们排除在二次压缩、重采样和 Unity Sprite Atlas 之外。

`PixelPen/Palette Swap` 材质会读取 SpriteRenderer 上的 `_EmissionMap`，用贴图 Alpha 和 `_EmissionStrength` 控制发光。普通配色图集可关闭 **Use Palette LUT**，直接使用同一材质。该材质在 URP 2D Renderer 中以 unlit 通道绘制。使用 2D Lights 时，普通图集或独立皮肤图集可选 Sprite-Lit-Default 来使用法线与光照蒙版。高光图的 R 与 G 分别保留高光强度和光滑度，可在自定义光照着色器中读取。

合并导出的发光贴图保留独立的 Alpha，透明背景和半透明边缘都可以发光。原有项目请更新插件并重新导出图集。按图层或槽位拆分时，发光仍由对应部件的轮廓限制。

[Unity Sprite Editor Data Provider](https://docs.unity3d.com/Packages/com.unity.2d.sprite@1.0/manual/DataProvider.html)
