@tool
class_name PixelPenMetadataPlayer
extends Node

signal frame_event(event_name: String, payload: String)

@export_file("*.meta.json") var metadata_path: String:
	set(value):
		metadata_path = value
		update_configuration_warnings()
		if is_node_ready():
			reload_metadata()

## Match a shape's node name to a box ID or name. Each shape belongs to its own box.
@export var collision_shapes: Array[CollisionShape2D] = []
## Match a marker's node name to a socket ID or name.
@export var socket_markers: Array[Marker2D] = []
## Align the authored pivot with the AnimatedSprite2D's position.
@export var use_exported_pivot := true
## Optional split-by-slot export. The rig uses the parent sprite as its animation clock.
@export_file("*.paperdoll.json") var paperdoll_manifest: String:
	set(value):
		paperdoll_manifest = value
		update_configuration_warnings()
		if is_node_ready():
			_configure_paperdoll.call_deferred()
@export_range(0.0, 16.0, 0.05, "or_greater") var emission_strength := 1.0:
	set(value):
		emission_strength = value
		if is_instance_valid(_embedded_emission):
			_embedded_emission.set_shader_parameter(&"emission_strength", value)

const EMISSION_SHADER := preload("pixelpen_pbr_emission.gdshader")
const PALETTE_SHADER := preload("pixelpen_palette_swap.gdshader")

var _sprite: AnimatedSprite2D
var _paperdoll_rig: PixelPenPaperDollRig
var _emission_texture: Texture2D
var _emission_sprite: Sprite2D
var _embedded_emission: ShaderMaterial
var _has_emission_metadata := false
var _has_palette := false
var _animations: Dictionary = {}
var _frames: Array = []
var _document_pivot: Dictionary = {}
var _rectangles: Dictionary = {}
var _preview_defaults: Dictionary = {}
var _last_event_animation: StringName = &""
var _last_event_frame := -1
var _last_flip := Vector2.ZERO
var _last_offset := Vector2.ZERO
var _last_centered := false
var _last_use_exported_pivot := false
var _last_sprite_transform := Transform2D.IDENTITY


## An exported scene may also have a hand-configured player. Never replace it
## or save a new plugin dependency into the user's scene.
static func bind_exported_sprite(sprite: AnimatedSprite2D) -> void:
	if not is_instance_valid(sprite) or not sprite.sprite_frames:
		return
	for child in sprite.get_children(true):
		if child is PixelPenMetadataPlayer:
			return
	var path := sprite.sprite_frames.resource_path.get_basename() + ".meta.json"
	if not FileAccess.file_exists(path):
		return
	var player := PixelPenMetadataPlayer.new()
	player.name = &"PixelPenMetadataPlayer"
	player.metadata_path = path
	player.add_to_group(&"_pixelpen_auto_players")
	sprite.add_child(player, false, Node.INTERNAL_MODE_BACK)


func _get_configuration_warnings() -> PackedStringArray:
	var warnings := PackedStringArray()
	if not get_parent() is AnimatedSprite2D:
		warnings.append("PixelPenMetadataPlayer must be a child of AnimatedSprite2D.")
	if metadata_path.is_empty() and paperdoll_manifest.is_empty():
		warnings.append("Select the PixelPen .meta.json file for these SpriteFrames.")
	return warnings


func _ready() -> void:
	_sprite = get_parent() as AnimatedSprite2D
	if _sprite == null:
		set_process(false)
		return
	set_process(true)
	_last_event_frame = -1
	if Engine.is_editor_hint():
		add_to_group(&"_pixelpen_metadata_players")
	_sprite.animation_changed.connect(_on_animation_changed)
	_sprite.frame_changed.connect(_on_frame_changed)
	_sprite.animation_looped.connect(_on_animation_looped)
	reload_metadata()
	_configure_paperdoll.call_deferred()
	_refresh_frame.call_deferred(true)


func _exit_tree() -> void:
	_restore_preview()
	_preview_defaults.clear()
	if is_instance_valid(_sprite):
		_sprite.animation_changed.disconnect(_on_animation_changed)
		_sprite.frame_changed.disconnect(_on_frame_changed)
		_sprite.animation_looped.disconnect(_on_animation_looped)
	if is_instance_valid(_paperdoll_rig):
		_paperdoll_rig.queue_free()
		_paperdoll_rig = null
	if is_instance_valid(_emission_sprite):
		_emission_sprite.hide()
		_emission_sprite.queue_free()
		_emission_sprite = null
	_embedded_emission = null
	_sprite = null
	request_ready()


# Automatically bound poses belong to the editor preview. Saving the scene
# or disabling the plugin must leave the game's own node values intact.
func _notification(what: int) -> void:
	if what == NOTIFICATION_EDITOR_PRE_SAVE:
		_restore_preview()
	elif what == NOTIFICATION_EDITOR_POST_SAVE and not _preview_defaults.is_empty():
		_configure_emission()
		_refresh_frame(false)


func _restore_preview() -> void:
	for node in _preview_defaults:
		if is_instance_valid(node):
			var properties: Dictionary = _preview_defaults[node]
			for key in properties:
				node.set(key, properties[key])


## Reload after replacing the sidecar in a running game. Reloading applies pose without replaying events.
func reload_metadata() -> bool:
	var automatic := is_in_group(&"_pixelpen_auto_players")
	if automatic and Engine.is_editor_hint():
		_restore_preview()
		_preview_defaults.clear()
		socket_markers.clear()
		collision_shapes.clear()
		_rectangles.clear()
		if not FileAccess.file_exists(metadata_path):
			queue_free()
			return false
	_animations.clear()
	_frames.clear()
	_document_pivot = {}
	_emission_texture = null
	_has_emission_metadata = false
	_has_palette = false
	_configure_emission.call_deferred()
	if metadata_path.is_empty():
		_refresh_frame(false)
		return false

	var file := FileAccess.open(metadata_path, FileAccess.READ)
	if file == null:
		return _metadata_error("could not open the sidecar")

	var json := JSON.new()
	if json.parse(file.get_as_text()) != OK:
		return _metadata_error("line %d: %s" % [json.get_error_line(), json.get_error_message()])
	if not json.data is Dictionary:
		return _metadata_error("expected a JSON object")

	var data: Dictionary = json.data
	if data.get("schemaVersion") != "1.0" or data.get("coordinateSpace") != "sourcePixelsTopLeft":
		return _metadata_error("expected schema 1.0 and sourcePixelsTopLeft coordinates")
	if not data.get("frames") is Array or not data.get("animations") is Array:
		return _metadata_error("missing frames or animations")

	var frames: Array = data["frames"]
	var document_pivot: Variant = data.get("pivot")
	for frame in frames:
		if not frame is Dictionary or not frame.get("sourceSize") is Dictionary \
				or not (_is_point(frame.get("pivot")) or _is_point(document_pivot)):
			return _metadata_error("invalid frame geometry")
	var animations := {}
	for clip in data["animations"]:
		if not clip is Dictionary or not clip.get("name") is String or not clip.get("frameIndices") is Array:
			return _metadata_error("invalid animation")
		var indices: Array = clip["frameIndices"]
		for value in indices:
			# Godot's JSON reader represents integers as floats.
			if not (value is float or value is int):
				return _metadata_error("invalid frame index")
			var index := int(value)
			if index != value or index < 0 or index >= frames.size():
				return _metadata_error("frame index outside the manifest")
		animations[StringName(clip["name"])] = indices
	_animations = animations
	_frames = frames
	if automatic:
		_bind_matching_nodes()
		if Engine.is_editor_hint():
			_preview_defaults[_sprite] = {"offset": _sprite.offset}
			for marker in socket_markers:
				_preview_defaults[marker] = {"transform": marker.transform, "visible": marker.visible}
			for target in collision_shapes:
				_preview_defaults[target] = {"shape": target.shape, "position": target.position, "disabled": target.disabled}
	if _is_point(document_pivot):
		_document_pivot = document_pivot
	var emission_image: Variant = data.get("emissionImage")
	_has_emission_metadata = data.has("emissionImage")
	_has_palette = data.get("lutImage") is String and not data["lutImage"].is_empty()
	if emission_image is String and not emission_image.is_empty() and emission_image == emission_image.get_file():
		var texture_path := metadata_path.get_base_dir().path_join(emission_image as String)
		if ResourceLoader.exists(texture_path, "Texture2D"):
			_emission_texture = load(texture_path) as Texture2D
	_refresh_frame(false)
	return true


## Only bind named targets that the game already placed on this sprite.
## Never manufacture physics bodies or take over a nested sprite's children.
func _bind_matching_nodes() -> void:
	var sockets := {}
	var boxes := {}
	for frame in _frames:
		for socket in _items(frame, "sockets"):
			if socket is Dictionary:
				sockets[socket.get("id")] = true
				sockets[socket.get("name")] = true
		for box in _items(frame, "hitboxes"):
			if box is Dictionary:
				boxes[box.get("id")] = true
				boxes[box.get("name")] = true
	for child in _sprite.get_children():
		if child is Marker2D and sockets.has(String(child.name)) and not socket_markers.has(child):
			socket_markers.append(child)
		elif child is CollisionObject2D:
			for shape in child.get_children():
				if shape is CollisionShape2D and boxes.has(String(shape.name)) and not collision_shapes.has(shape):
					collision_shapes.append(shape)


func get_paperdoll_rig() -> PixelPenPaperDollRig:
	return _paperdoll_rig if is_instance_valid(_paperdoll_rig) else null


## Resolve a playback position through the same sequence used by sockets and events.
## The atlas may contain only a slice of the original project.
func source_frame_index(animation: StringName, position: int) -> int:
	var sequence: Array = _animations.get(animation, [])
	if position < 0 or position >= sequence.size():
		return -1
	var frame: Dictionary = _frames[int(sequence[position])]
	return int(frame.get("sourceFrameIndex", -1))


func _configure_paperdoll() -> void:
	if not is_instance_valid(_sprite):
		return
	if paperdoll_manifest.is_empty():
		if is_instance_valid(_paperdoll_rig):
			_paperdoll_rig.queue_free()
			_paperdoll_rig = null
	elif not is_instance_valid(_paperdoll_rig):
		_paperdoll_rig = PixelPenPaperDollRig.new()
		_paperdoll_rig.name = &"PixelPenPaperDollRig"
		_paperdoll_rig.paperdoll_manifest = paperdoll_manifest
		_sprite.add_child(_paperdoll_rig)
	else:
		_paperdoll_rig.paperdoll_manifest = paperdoll_manifest


func _configure_embedded(embedded: Sprite2D) -> void:
	# A missing/invalid sidecar must not disable a standalone exported scene.
	if not _has_emission_metadata:
		return
	var automatic := is_in_group(&"_pixelpen_auto_players")
	var current := embedded.material as ShaderMaterial
	if Engine.is_editor_hint() and not _preview_defaults.has(embedded):
		_preview_defaults[embedded] = {"visible": embedded.visible, "material": embedded.material}
	if current and current != _embedded_emission:
		# Do not change the saved editor resource or a material shared with a sibling.
		if Engine.is_editor_hint() or not current.resource_local_to_scene:
			current = current.duplicate() as ShaderMaterial
		_embedded_emission = current
	if _emission_texture == null:
		embedded.hide()
		embedded.material = null
		if _embedded_emission:
			for key in [&"emission_texture", &"index_texture", &"lut_texture"]:
				_embedded_emission.set_shader_parameter(key, null)
		return
	# Scenes instantiated while emission was off have a sync node but no material.
	if not _embedded_emission:
		_embedded_emission = ShaderMaterial.new()
		_embedded_emission.resource_local_to_scene = true
		_embedded_emission.shader = EMISSION_SHADER
		_embedded_emission.set_shader_parameter(&"emission_strength", emission_strength)
	elif not automatic:
		_embedded_emission.set_shader_parameter(&"emission_strength", emission_strength)
	_embedded_emission.set_shader_parameter(&"emission_only", true)
	_embedded_emission.set_shader_parameter(&"emission_texture", _emission_texture)
	var skin := _sprite.material as ShaderMaterial
	var indexed := _has_palette and skin != null
	_embedded_emission.set_shader_parameter(&"use_palette_lut", indexed)
	for key in [&"index_texture", &"lut_texture", &"skin_index"]:
		_embedded_emission.set_shader_parameter(key, skin.get_shader_parameter(key) if indexed else null)
	embedded.material = _embedded_emission
	embedded.show()


func _configure_emission() -> void:
	if not is_instance_valid(_sprite):
		return
	# The generated scene already draws emission, including LUT and flip sync.
	var embedded := _sprite.get_node_or_null("PixelPenEmission")
	if embedded is Sprite2D and embedded.has_meta(&"_pixelpen_embedded"):
		_configure_embedded(embedded)
		return
	if _emission_texture == null:
		if is_instance_valid(_emission_sprite):
			_emission_sprite.hide()
			_emission_sprite.queue_free()
			_emission_sprite = null
		return
	if not is_instance_valid(_emission_sprite):
		_emission_sprite = Sprite2D.new()
		_emission_sprite.name = &"PixelPenEmission"
		var shader_material := ShaderMaterial.new()
		shader_material.shader = EMISSION_SHADER
		shader_material.set_shader_parameter(&"emission_only", true)
		_emission_sprite.material = shader_material
		_sprite.add_child(_emission_sprite, false, Node.INTERNAL_MODE_BACK)
	(_emission_sprite.material as ShaderMaterial).set_shader_parameter(&"emission_texture", _emission_texture)
	_sync_emission()


func _sync_emission() -> void:
	if not is_instance_valid(_emission_sprite):
		return
	var material_on_sprite := _sprite.material as ShaderMaterial
	var draws_emission := material_on_sprite != null and material_on_sprite.shader == EMISSION_SHADER
	_emission_sprite.visible = not draws_emission and emission_strength > 0.0 and _emission_texture != null
	if not _emission_sprite.visible:
		return
	var frames := _sprite.sprite_frames
	var texture: Texture2D
	if frames != null and frames.has_animation(_sprite.animation) and _sprite.frame < frames.get_frame_count(_sprite.animation):
		texture = frames.get_frame_texture(_sprite.animation, _sprite.frame)
	_emission_sprite.texture = texture
	_emission_sprite.centered = _sprite.centered
	_emission_sprite.offset = _sprite.offset
	_emission_sprite.flip_h = _sprite.flip_h
	_emission_sprite.flip_v = _sprite.flip_v
	_emission_sprite.self_modulate = _sprite.self_modulate
	var overlay_material := _emission_sprite.material as ShaderMaterial
	overlay_material.set_shader_parameter(&"emission_strength", emission_strength)
	# Match LUT alpha on indexed sprites, including variant-specific transparency.
	var palette_swap := material_on_sprite != null and material_on_sprite.shader == PALETTE_SHADER
	overlay_material.set_shader_parameter(&"use_palette_lut", palette_swap)
	if palette_swap:
		for parameter in [&"index_texture", &"lut_texture", &"skin_index"]:
			overlay_material.set_shader_parameter(parameter, material_on_sprite.get_shader_parameter(parameter))


func _metadata_error(reason: String) -> bool:
	push_warning("PixelPen metadata at %s: %s" % [metadata_path, reason])
	_refresh_frame(false)
	return false


func _process(_delta: float) -> void:
	if _flip() != _last_flip or _sprite.centered != _last_centered \
			or _sprite.offset != _last_offset or _sprite.global_transform != _last_sprite_transform \
			or use_exported_pivot != _last_use_exported_pivot:
		_refresh_frame(false)
	else:
		_sync_emission()


func _on_animation_changed() -> void:
	# Godot can emit animation_changed before resetting the frame index.
	_refresh_frame.call_deferred(true)


func _on_frame_changed() -> void:
	_refresh_frame(true)


func _on_animation_looped() -> void:
	if _sprite.sprite_frames != null and _sprite.sprite_frames.get_frame_count(_sprite.animation) == 1:
		_refresh_frame(true, true)


func _refresh_frame(emit_events: bool, repeat_event := false) -> void:
	if not is_instance_valid(_sprite):
		return
	var animation := _sprite.animation
	var slot := _sprite.frame
	var sequence: Array = _animations.get(animation, [])
	var frame: Dictionary = _frames[int(sequence[slot])] if slot >= 0 and slot < sequence.size() else {}
	_apply_pose(frame)
	_sync_emission()

	if not emit_events or Engine.is_editor_hint():
		return
	if frame.is_empty():
		_last_event_frame = -1
		return
	if not repeat_event and animation == _last_event_animation and slot == _last_event_frame:
		return
	_last_event_animation = animation
	_last_event_frame = slot
	for event in _items(frame, "events"):
		if event is Dictionary and event.get("name") is String and not event["name"].is_empty():
			frame_event.emit(event["name"], String(event.get("payload", "")))


func _apply_pose(frame: Dictionary) -> void:
	var size_data: Dictionary = frame.get("sourceSize", {})
	var size := Vector2(size_data.get("w", 0), size_data.get("h", 0))
	var flip := _flip()
	var half_canvas := size * 0.5
	var center_offset := half_canvas if _sprite.centered else Vector2.ZERO
	if use_exported_pivot and not frame.is_empty():
		var frame_pivot: Variant = frame.get("pivot")
		var pivot := _point(frame_pivot if _is_point(frame_pivot) else _document_pivot)
		_sprite.offset = center_offset - (half_canvas + (pivot - half_canvas) * flip)
	var origin := _sprite.offset - center_offset + half_canvas
	_last_offset = _sprite.offset
	_last_flip = flip
	_last_centered = _sprite.centered
	_last_sprite_transform = _sprite.global_transform
	_last_use_exported_pivot = use_exported_pivot

	var boxes := _items(frame, "hitboxes")
	for target in collision_shapes:
		if not is_instance_valid(target):
			continue
		var box := _named_item(boxes, target.name)
		var rect: Dictionary = box.get("rect", {})
		var box_size := Vector2(rect.get("w", 0), rect.get("h", 0))
		var center := _point(rect) + box_size * 0.5
		var position := origin + (center - half_canvas) * flip
		# Physics callbacks can change the sprite animation while physics is flushing queries.
		_apply_collision.call_deferred(target, position, box_size)

	var sockets := _items(frame, "sockets")
	for marker in socket_markers:
		if not is_instance_valid(marker):
			continue
		var socket := _named_item(sockets, marker.name)
		marker.visible = not socket.is_empty()
		if marker.visible:
			var position := origin + (_point(socket) - half_canvas) * flip
			var direction := Vector2.from_angle(deg_to_rad(socket.get("angle", 0))) * flip
			marker.global_position = _sprite.to_global(position)
			marker.global_rotation = _sprite.global_transform.basis_xform(direction).angle()


func _apply_collision(target: CollisionShape2D, local_position: Vector2, size: Vector2) -> void:
	if not is_instance_valid(target) or not is_instance_valid(_sprite):
		return
	if size.x <= 0.0 or size.y <= 0.0:
		target.disabled = true
		return

	var key := target.get_instance_id()
	var shape := _rectangles.get(key) as RectangleShape2D
	if shape == null or target.shape != shape:
		shape = RectangleShape2D.new()
		shape.resource_local_to_scene = true
		target.shape = shape
		_rectangles[key] = shape

	shape.size = size
	target.global_position = _sprite.to_global(local_position)
	target.disabled = false


func _flip() -> Vector2:
	return Vector2(-1 if _sprite.flip_h else 1, -1 if _sprite.flip_v else 1)


static func _point(data: Dictionary) -> Vector2:
	return Vector2(data.get("x", 0), data.get("y", 0))


static func _is_point(data: Variant) -> bool:
	return data is Dictionary and (data.get("x") is float or data.get("x") is int) \
		and (data.get("y") is float or data.get("y") is int)


static func _items(frame: Dictionary, field: String) -> Array:
	var items: Variant = frame.get(field)
	return items if items is Array else []


static func _named_item(items: Array, key: StringName) -> Dictionary:
	var matching_name: Dictionary = {}
	for item in items:
		if not item is Dictionary:
			continue
		if item.get("id") == key:
			return item
		if item.get("name") == key and matching_name.is_empty():
			matching_name = item
	return matching_name
