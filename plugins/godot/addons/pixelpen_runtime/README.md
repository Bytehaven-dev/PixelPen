
# PixelPen Godot 4 Runtime 4.0

适用于 Godot 4.3 及以上版本。将 `pixelpen_runtime` 目录复制到游戏项目的 `res://addons/`，在 **项目设置 → 插件** 启用 PixelPen Runtime。编辑器扫描到文件更新时，插件会刷新场景中的元数据。

## 直接拖入自发光场景

1. 在 PixelPen 按 `Ctrl+E`，选择 **Godot SpriteFrames → PBR 贴图 → 自发光**。将「Godot 资源目录」留空，或填写与输出目录一致的 `res://` 路径。
2. 把同批文件放进 Godot 工程的同一目录，拖入 `{name}_pbr.tscn`。根节点是可挂自己脚本的 AnimatedSprite2D。它按文档锚点定位，自动播放首个动画。自发光跟随帧、镜像和透明度，无需安装插件。用 Light2D 照亮精灵即可看到法线和高光的效果。
3. 启用新版 PixelPen Runtime 后，同一个场景会在编辑器和运行时自动接入与 `{name}.tres` 同目录的 `{name}.meta.json`。插件按帧更新锚点，运行时发出 `frame_event`。可通过 `sprite.get_node_or_null("PixelPenMetadataPlayer")` 访问自动创建的播放器。它复用场景内的发光层，不会写入场景文件。已有手动播放器时保留原配置。

如需挂点，在精灵下放置与挂点 ID 或名称相同的 Marker2D。如需判定框，在精灵下放置 Area2D 或 PhysicsBody2D，再在其下放置与框 ID 或名称相同的 CollisionShape2D。插件会自动匹配这些已有节点，物理层和遮罩由游戏决定。旧版导出文件需重新导出才能获得场景。打包游戏时请在非资源文件包含过滤器中加入 `*.meta.json`。

## 手动绑定 SpriteFrames

1. 在 PixelPen 创建 `godot-spriteframes` 预设，指向 Godot 工程中存放精灵的目录并启用保存时同步。图集、`{name}.tres`、`{name}.meta.json` 和可选法线贴图须一起导出。如果设置了引擎资源前缀，使用与输出目录相同的 `res://` 路径。
2. 将 `{name}.tres` 赋给 AnimatedSprite2D 的 Sprite Frames。选择动画 Tag 并播放。
3. 给 AnimatedSprite2D 添加 `PixelPenMetadataPlayer` 子节点，将 `{name}.meta.json` 赋给 **Metadata Path**。默认按逐帧 Pivot 对齐精灵原点，未指定时使用文档 Pivot。`flip_h`、`flip_v` 同时作用于精灵、挂点和判定框。关闭 **Use Exported Pivot** 后，按精灵现有的 Centered 和 Offset 计算元数据位置。
4. 为碰撞或判定准备 CollisionShape2D，放在对应的 Area2D 或 PhysicsBody2D 下，并拖到 **Collision Shapes** 数组。每个框对应一个节点，节点名使用框的 ID 或名称。使碰撞节点和精灵处在相同的坐标轴与缩放下。插件会按帧更新矩形大小和中心，缺失时关闭碰撞。
5. 将 Marker2D 节点按挂点的 ID 或名称命名，并拖到 **Socket Markers** 数组。当前帧存在挂点时同步位置和旋转，缺失时隐藏 Marker2D。镜像精灵时，碰撞框和挂点跟随镜像。ID 优先于名称，匹配区分大小写。

引擎导出 PCK 或游戏构建时，在预设的非资源文件包含过滤器加入 `*.meta.json`，使运行时可以读取原始清单。开发期间如需刷新运行中的场景，可在替换 SpriteFrames 后调用 `reload_metadata() -> bool`。它更新当前帧的姿势。

## TileMapLayer 场景

用 `godot-tilemap` 预设导出。将 `{name}_map.tscn`、`{name}_tileset.tres` 和全部同批贴图放进 Godot 项目里的同一目录，保留原始文件名。设置过资源前缀时，文件应位于该 `res://` 目录。将 `_map.tscn` 拖入关卡，即可使用原生 TileMapLayer 的单元格变换、碰撞和地形连接。

## 2D 材质和自发光

将 `_n.png`、`_s.png` 和 `_e.png` 与主图集一起导入。导出的 CanvasTexture 自动引用法线和高光贴图。`_pbr.tscn` 已配好自发光。直接使用 `.tres` 时，可给 `PixelPenMetadataPlayer` 设置该图集的 **Metadata Path**。它会按同一帧叠加 `_e.png` 的 RGB，以贴图 Alpha 控制发光遮罩。**Emission Strength** 控制亮度。

带高光贴图的 SpriteFrames 和 TileSet 将 `specular_shininess` 设为 `0.5`，可在点光源下对比不同材质。合并导出保留轮廓外的自发光和半透明像素上的发光强度。旧工程请更新插件并重新导出资源。若已在 Godot 手调资源，请先备份。

如需手动设置材质，为 AnimatedSprite2D 创建 ShaderMaterial，选用 `pixelpen_pbr_emission.gdshader`，把 `_e.png` 赋给 `emission_texture`。着色器从 SpriteFrames 采样主图集。索引图集可启用 `use_palette_lut`，并设置 `index_texture`、`lut_texture` 和 `skin_index`。这个材质可直接绘制颜色和发光。`emission_only` 用于在接受 Light2D 的 CanvasTexture 上叠加发光。

Forward+ 或 Mobile 项目可以开启 **Rendering → Viewport → HDR 2D**。为 WorldEnvironment 设置 Canvas 背景和 Glow，调整 `emission_strength` 与辉光阈值。[Godot 2D Glow](https://docs.godotengine.org/en/4.3/tutorials/3d/environment_and_post_processing.html#glow)

## 纸娃娃

1. 使用 `godot-spriteframes` 预设，图层拆分选 `bySlotItem`。把 `{name}.paperdoll.json` 与所有分件的 SpriteFrames、贴图和 `.meta.json` 放在同一目录。
2. 在 AnimatedSprite2D 的 `PixelPenMetadataPlayer` 上设置 **Paperdoll Manifest**。运行或预览时自动创建 `PixelPenPaperDollRig`。也可将 Rig 直接挂在 AnimatedSprite2D 下并设置同一个清单属性。
3. 在 AnimatedSprite2D 上播放 Tag。Rig 使用它作为时钟，按清单 Z 序显示底层和默认部件，并同步当前帧、帧进度和镜像。要使用预先摆放的精灵，可在 Rig 下添加 AnimatedSprite2D，节点名使用槽位或底层的 ID。
4. 调用 `rig.apply_outfit("knight")` 按 ID 或名称切换整套部件，播放位置继续跟随时钟。`rig.reset_outfit()` 恢复导出时的默认部件。自动创建的 Rig 可通过 `player.get_paperdoll_rig()` 获取，最迟在场景第一次空闲帧就绪。
5. 只换武器时调用 `rig.equip_item("weapon", "sword")`，请换成清单里的槽位与部件 ID。第二个参数传空字符串可卸下。部件不存在时返回 `false` 并保持原装扮。

槽位的 `frameOrder` 按工程源帧号生效，截取、倒放、往返及重复播放均使用分件元数据里的 `sourceFrameIndex`。同一帧内先画后景，再画默认部件，最后画前景。各组内保留原图层顺序，未设置的帧自动回到默认组。请让角色根节点和树木等场景物体共用 Z 层级，在场景父节点启用 Y 排序。Rig 只调整内部精灵的兄弟顺序，所有分件跟随角色整体参与场景排序。

套装带独立调色板变体图集时会选用对应资源。使用 LUT 导出时可通过 `rig.skin_index` 指定皮肤行。Rig 会隐藏时钟自身的绘制，整套角色的颜色和透明度可通过时钟的 `modulate` 设置。导出 PCK 时，非资源文件过滤器还需包含 `*.paperdoll.json`，并将清单引用的分件资源一起打包。

## 帧事件

连接 `frame_event(event_name: String, payload: String)`。例如在场景编辑器连接到角色脚本，再按事件名触发音效。

```gdscript
func _on_pixelpen_frame_event(event_name: String, payload: String) -> void:
	if event_name == "sfx_step":
		play_footstep(payload)
```

事件跟随 SpriteFrames 实际帧顺序。编辑器预览可检查碰撞与挂点，事件在运行时发出。

有限循环已经展开到 SpriteFrames 和 `.meta.json` 的 `frameIndices` 中。每轮都复用原图集和对应帧的挂点、碰撞框与事件。`plays` 表示已包含的轮数，0 表示无限循环。有限动画只需调用一次 `play()`。

## 换皮

为 AnimatedSprite2D 创建 ShaderMaterial，选用 `pixelpen_palette_swap.gdshader`。将原始索引图集指定给 **Index Texture**，将 `{name}_lut.png` 指定给 **Lut Texture**。通过 `material.set_shader_parameter("skin_index", 1)` 选择皮肤行。只有一行时使用第 0 行，多行时第 0 行仍是原始配色。

索引图与 LUT 使用 Lossless、无 mipmap、关闭 Fix Alpha Border 与 Premult Alpha，保留 PNG 的索引及 Alpha。换皮着色器为 unshaded；普通图集使用导出的 CanvasTexture 接收 2D 法线光照。

[Godot AnimatedSprite2D](https://docs.godotengine.org/en/stable/classes/class_animatedsprite2d.html)
