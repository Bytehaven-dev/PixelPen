@tool
extends EditorPlugin


func _enter_tree() -> void:
	EditorInterface.get_resource_filesystem().filesystem_changed.connect(_reload_metadata_players)


func _exit_tree() -> void:
	EditorInterface.get_resource_filesystem().filesystem_changed.disconnect(_reload_metadata_players)


func _reload_metadata_players() -> void:
	get_tree().call_group(&"_pixelpen_metadata_players", &"reload_metadata")
	get_tree().call_group(&"_pixelpen_paperdoll_rigs", &"reload_manifest")
