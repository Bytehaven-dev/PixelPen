@tool
class_name PixelPenPaperDollRig
extends Node2D

@export_file("*.paperdoll.json") var paperdoll_manifest: String:
	set(value):
		if paperdoll_manifest == value:
			return
		paperdoll_manifest = value
		update_configuration_warnings()
		if is_node_ready():
			reload_manifest()
## Row to use when the parts were exported as indexed atlases with a shared LUT.
@export var skin_index := 0

const PALETTE_SHADER := preload("pixelpen_palette_swap.gdshader")

var _clock: AnimatedSprite2D
var _manifest: Dictionary = {}
var _outfit_id := ""
var _sprites: Dictionary = {}
var _players: Dictionary = {}
var _palette_materials: Dictionary = {}
var _previous_materials: Dictionary = {}
var _active: Dictionary = {}
var _layer_keys: Array = []
var _last_source_frame := -2
var _seeded_frames: SpriteFrames
var _clock_alpha := 1.0
var _owns_clock_alpha := false


func _get_configuration_warnings() -> PackedStringArray:
	var warnings := PackedStringArray()
	if not get_parent() is AnimatedSprite2D:
		warnings.append("PixelPenPaperDollRig must be a child of its AnimatedSprite2D clock.")
	if paperdoll_manifest.is_empty():
		warnings.append("Select the PixelPen .paperdoll.json for the rig.")
	return warnings


func _ready() -> void:
	_clock = get_parent() as AnimatedSprite2D
	set_process(_clock != null)
	if _clock == null:
		return
	if Engine.is_editor_hint():
		add_to_group(&"_pixelpen_paperdoll_rigs")
	_clock.frame_changed.connect(_sync_frames)
	_clock.animation_changed.connect(_defer_sync_frames)
	reload_manifest()


func _exit_tree() -> void:
	if is_instance_valid(_clock):
		_clock.frame_changed.disconnect(_sync_frames)
		_clock.animation_changed.disconnect(_defer_sync_frames)
		_restore_clock()
	_clock = null
	request_ready()


## Refresh the selected outfit and resources after re-exporting.
func reload_manifest() -> bool:
	if not is_instance_valid(_clock):
		return false
	if paperdoll_manifest.is_empty():
		for sprite in _sprites.values():
			if is_instance_valid(sprite):
				sprite.hide()
		_active.clear()
		_layer_keys.clear()
		_manifest.clear()
		_outfit_id = ""
		_restore_clock()
		return false
	var file := FileAccess.open(paperdoll_manifest, FileAccess.READ)
	if file == null:
		return _load_error("could not open the manifest")
	var json := JSON.new()
	if json.parse(file.get_as_text()) != OK or not json.data is Dictionary:
		return _load_error("expected a JSON object")
	var data: Dictionary = json.data
	if data.get("schemaVersion") != "1.0" or data.get("target") != "godot-spriteframes" \
			or not data.get("baseLayers") is Array or not data.get("slots") is Array \
			or not data.get("outfitPresets") is Array:
		return _load_error("expected a Godot SpriteFrames paper-doll export")
	var outfit := _find_outfit(data, _outfit_id)
	if not _apply_selection(data, outfit):
		return false
	_manifest = data
	return true


## Select an outfit by ID or exact name. A missing or invalid outfit keeps the current pose.
func apply_outfit(outfit: String) -> bool:
	var preset := _find_outfit(_manifest, outfit)
	return not preset.is_empty() and _apply_selection(_manifest, preset)


## Change a single slot without restarting the animation or changing the other slots.
## An empty item ID unequips the slot.
func equip_item(slot_id: String, item_id: String) -> bool:
	var slot := _find_item(_manifest.get("slots", []), slot_id)
	if slot.is_empty() or (not item_id.is_empty() and _find_item(slot["items"], item_id).is_empty()):
		return false
	var selection := {}
	for group in _manifest["slots"]:
		var key: String = group["id"]
		selection[key] = _active[key]["item"] if _active.has(key) else null
	selection[slot_id] = null if item_id.is_empty() else item_id
	var preset := _find_outfit(_manifest, _outfit_id).duplicate()
	preset["activeItems"] = selection
	return _apply_selection(_manifest, preset)


## Restore the active items exported from the original PixelPen project.
func reset_outfit() -> bool:
	return not _manifest.is_empty() and _apply_selection(_manifest, {})


func _apply_selection(manifest: Dictionary, outfit: Dictionary) -> bool:
	var selection: Variant = outfit.get("activeItems", {})
	if not selection is Dictionary:
		return _load_error("expected activeItems to be keyed by slot ID")
	var variant: Variant = outfit.get("variantId")
	var plan := {}
	for part in manifest["baseLayers"]:
		if not part is Dictionary or not _plan_part(plan, part, part, variant):
			return _load_error("could not load a base layer")
	for slot in manifest["slots"]:
		if not slot is Dictionary or not slot.get("id") is String or not slot.get("items") is Array \
				or not slot.get("frameOrder", {}) is Dictionary:
			return _load_error("invalid slot")
		var item_id: Variant = selection.get(slot.get("id"), slot.get("activeItem"))
		if item_id == null:
			continue
		var part := _find_item(slot["items"], item_id)
		if not _plan_part(plan, slot, part, variant):
			return _load_error("could not load item %s" % str(item_id))

	for key in _sprites:
		var previous := _sprites[key] as AnimatedSprite2D
		if is_instance_valid(previous) and not plan.has(key):
			previous.hide()
	for key in plan:
		var entry: Dictionary = plan[key]
		var sprite := _part_sprite(key)
		sprite.pause()
		if sprite.sprite_frames != entry["frames"]:
			sprite.sprite_frames = entry["frames"]
		# Keep the entire actor on one world Z. Only sibling order changes.
		sprite.z_as_relative = true
		sprite.z_index = 0
		sprite.show_behind_parent = false
		var player := _players[key] as Node
		if player.get(&"metadata_path") != entry["metadata"]:
			player.set(&"metadata_path", entry["metadata"])
		var palette_material := _palette_materials.get(key) as ShaderMaterial
		if entry["lut"] != null and entry["index"] != null:
			if palette_material == null:
				palette_material = ShaderMaterial.new()
				palette_material.shader = PALETTE_SHADER
				_previous_materials[key] = sprite.material
				_palette_materials[key] = palette_material
				sprite.material = palette_material
			palette_material.set_shader_parameter(&"lut_texture", entry["lut"])
			palette_material.set_shader_parameter(&"index_texture", entry["index"])
		elif palette_material != null:
			sprite.material = _previous_materials.get(key)
			_previous_materials.erase(key)
			_palette_materials.erase(key)

	_active = plan
	y_sort_enabled = false
	_layer_keys = plan.keys()
	_layer_keys.sort_custom(func(a, b): return plan[a]["z"] < plan[b]["z"])
	_last_source_frame = -2
	_outfit_id = outfit.get("id", "")
	if _clock.sprite_frames == null and not plan.is_empty():
		_seeded_frames = plan.values()[0]["frames"]
		_clock.sprite_frames = _seeded_frames
	if not _owns_clock_alpha:
		_clock_alpha = _clock.self_modulate.a
		_owns_clock_alpha = true
	var clock_color := _clock.self_modulate
	clock_color.a = 0.0
	_clock.self_modulate = clock_color
	_sync_frames()
	return true


func _plan_part(plan: Dictionary, layer: Dictionary, part: Dictionary, variant: Variant) -> bool:
	var key: Variant = layer.get("id")
	var exports: Variant = part.get("exports")
	if not key is String or key.is_empty() or plan.has(key) or not exports is Array \
			or not part.get("id") is String:
		return false
	var chosen: Dictionary = {}
	for entry in exports:
		if not entry is Dictionary or not entry.get("files") is Array:
			continue
		if entry.get("variantId") == variant:
			chosen = entry
			break
		if chosen.is_empty() or entry.get("variantId") == null:
			chosen = entry
	var directory := paperdoll_manifest.get_base_dir()
	var frames_path := _asset_path(chosen, directory, ".tres")
	var metadata := _asset_path(chosen, directory, ".meta.json")
	if frames_path.is_empty() or metadata.is_empty() or not FileAccess.file_exists(metadata) \
			or not ResourceLoader.exists(frames_path, "SpriteFrames"):
		return false
	var frames := load(frames_path) as SpriteFrames
	if frames == null:
		return false
	# The part itself can be named "lut". Only its exact companion is a palette.
	var lut_path := frames_path.get_basename() + "_lut.png"
	var lut: Texture2D
	var index: Texture2D
	if lut_path.get_file() in chosen.get("files", []) and ResourceLoader.exists(lut_path, "Texture2D"):
		lut = load(lut_path) as Texture2D
		var image_path := frames_path.get_basename() + ".png"
		if ResourceLoader.exists(image_path, "Texture2D"):
			index = load(image_path) as Texture2D
	plan[key] = {
		"frames": frames, "metadata": metadata, "lut": lut, "index": index, "item": part["id"],
		"z": int(layer.get("zOrder", 0)), "order": layer.get("frameOrder", {}) if layer.has("items") else {},
	}
	return true


func _part_sprite(key: String) -> AnimatedSprite2D:
	var sprite := _sprites.get(key) as AnimatedSprite2D
	if is_instance_valid(sprite):
		return sprite
	for child in get_children():
		if child is AnimatedSprite2D and child.name == key:
			sprite = child
			break
	if sprite == null:
		sprite = AnimatedSprite2D.new()
		sprite.name = key.validate_node_name()
		sprite.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
		add_child(sprite, true)
	# Resolve at runtime because the metadata player can create this rig.
	var addon := PALETTE_SHADER.resource_path.get_base_dir()
	var metadata_script := load(addon.path_join("pixelpen_metadata_player.gd")) as Script
	var player: Node
	for child in sprite.get_children():
		if child.get_script() == metadata_script:
			player = child
			break
	if player == null:
		player = metadata_script.new()
		sprite.add_child(player)
	_players[key] = player
	_sprites[key] = sprite
	return sprite


func _process(_delta: float) -> void:
	_sync_frames()


func _defer_sync_frames() -> void:
	_sync_frames.call_deferred()


func _sync_order() -> void:
	if _layer_keys.is_empty():
		return
	# All parts share one sequence, including expanded repeats and ping-pong slots.
	var player = _players[_layer_keys[0]]
	var source: int = player.source_frame_index(_clock.animation, _clock.frame) if is_instance_valid(player) else -1
	if source == _last_source_frame:
		return
	_last_source_frame = source
	var frame_key := str(source)
	var target := 0
	# Stable partition of the original zOrder. Absence means default on THIS frame.
	for band in ["back", "", "front"]:
		for key in _layer_keys:
			var order: Variant = _active[key]["order"].get(frame_key)
			if order != "back" and order != "front":
				order = ""
			if order != band:
				continue
			var sprite := _sprites[key] as AnimatedSprite2D
			if not is_instance_valid(sprite):
				continue
			if sprite.get_index() != target:
				move_child(sprite, target)
			target += 1


func _sync_frames() -> void:
	if not is_instance_valid(_clock):
		return
	_sync_order()
	for key in _active:
		var sprite := _sprites.get(key) as AnimatedSprite2D
		if not is_instance_valid(sprite) or sprite.sprite_frames == null:
			continue
		var clip := _clock.animation
		var frames := sprite.sprite_frames
		sprite.visible = frames.has_animation(clip) and _clock.frame < frames.get_frame_count(clip)
		if not sprite.visible:
			continue
		if sprite.animation != clip:
			sprite.animation = clip
		sprite.centered = _clock.centered
		sprite.flip_h = _clock.flip_h
		sprite.flip_v = _clock.flip_v
		sprite.set_frame_and_progress(_clock.frame, _clock.frame_progress)
		var palette_material := _palette_materials.get(key) as ShaderMaterial
		if palette_material != null:
			palette_material.set_shader_parameter(&"skin_index", skin_index)


func _restore_clock() -> void:
	if _owns_clock_alpha:
		var color := _clock.self_modulate
		color.a = _clock_alpha
		_clock.self_modulate = color
		_owns_clock_alpha = false
	if _seeded_frames != null and _clock.sprite_frames == _seeded_frames:
		_clock.sprite_frames = null
	_seeded_frames = null


func _load_error(reason: String) -> bool:
	push_warning("PixelPen paper doll at %s: %s" % [paperdoll_manifest, reason])
	return false


static func _find_outfit(manifest: Dictionary, key: String) -> Dictionary:
	var by_name := {}
	if key.is_empty():
		return by_name
	for outfit in manifest.get("outfitPresets", []):
		if outfit is Dictionary:
			if outfit.get("id") == key:
				return outfit
			if by_name.is_empty() and outfit.get("name") == key:
				by_name = outfit
	return by_name


static func _find_item(items: Array, id: Variant) -> Dictionary:
	for item in items:
		if item is Dictionary and item.get("id") == id:
			return item
	return {}


static func _asset_path(reference: Dictionary, directory: String, suffix: String) -> String:
	for file in reference.get("files", []):
		if file is String and file.ends_with(suffix) and file == file.get_file():
			return directory.path_join(file)
	return ""
