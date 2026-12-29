@tool
extends EditorPlugin


func _enter_tree() -> void:
	add_to_group(&"_pixelpen_editor")
	EditorInterface.get_resource_filesystem().filesystem_changed.connect(_reload_metadata_players)
	_bind_open_scenes.call_deferred()


func _exit_tree() -> void:
	EditorInterface.get_resource_filesystem().filesystem_changed.disconnect(_reload_metadata_players)
	get_tree().call_group(&"_pixelpen_auto_players", &"queue_free")


func bind_exported_sprite(sprite: AnimatedSprite2D) -> void:
	PixelPenMetadataPlayer.bind_exported_sprite(sprite)


func _bind_open_scenes() -> void:
	if not is_inside_tree():
		return
	for layer in get_tree().get_nodes_in_group(&"_pixelpen_exported_sprites"):
		bind_exported_sprite(layer.get_parent() as AnimatedSprite2D)


func _reload_metadata_players() -> void:
	get_tree().call_group(&"_pixelpen_metadata_players", &"reload_metadata")
	get_tree().call_group(&"_pixelpen_paperdoll_rigs", &"reload_manifest")
	_bind_open_scenes()
