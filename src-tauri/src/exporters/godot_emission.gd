@tool
extends Sprite2D

# Reuse the parent's AtlasTexture, including its crop, margin and current
# animation frame. The parent remains a normal, scriptable AnimatedSprite2D.
func _sync_frame() -> void:
	var sprite := get_parent() as AnimatedSprite2D
	if not sprite:
		return
	var frames := sprite.sprite_frames
	var next: Texture2D
	if frames and frames.has_animation(sprite.animation) and sprite.frame >= 0 and sprite.frame < frames.get_frame_count(sprite.animation):
		next = frames.get_frame_texture(sprite.animation, sprite.frame)
	if texture != next:
		texture = next


func _ready() -> void:
	_sync_frame()
	_process(0.0)
	add_to_group(&"_pixelpen_exported_sprites")
	var sprite := get_parent() as AnimatedSprite2D
	if not sprite:
		return
	if sprite.is_node_ready():
		_bind_runtime()
	else:
		sprite.ready.connect(_bind_runtime, CONNECT_ONE_SHOT)


# No hard dependency on an addon. The editor plugin can also bind scenes
# already open when it is enabled. Games discover its optional runtime class.
func _bind_runtime() -> void:
	if Engine.is_editor_hint():
		get_tree().call_group(&"_pixelpen_editor", &"bind_exported_sprite", get_parent())
		return
	var enabled: PackedStringArray = ProjectSettings.get_setting("editor_plugins/enabled", PackedStringArray())
	if enabled.is_empty():
		return
	for entry in ProjectSettings.get_global_class_list():
		if entry["class"] != "PixelPenMetadataPlayer":
			continue
		var path: String = entry["path"]
		var config := path.get_base_dir().path_join("plugin.cfg")
		if config not in enabled:
			return
		var runtime := load(path)
		if runtime and runtime.has_method(&"bind_exported_sprite"):
			runtime.call(&"bind_exported_sprite", get_parent())
		return


func _process(_delta: float) -> void:
	var sprite := get_parent() as AnimatedSprite2D
	if not sprite:
		return
	centered = sprite.centered
	offset = sprite.offset
	flip_h = sprite.flip_h
	flip_v = sprite.flip_v
	self_modulate = sprite.self_modulate
	if sprite.material is ShaderMaterial and material is ShaderMaterial:
		var row: Variant = sprite.material.get_shader_parameter(&"skin_index")
		if row is int and material.get_shader_parameter(&"skin_index") != row:
			material.set_shader_parameter(&"skin_index", row)
