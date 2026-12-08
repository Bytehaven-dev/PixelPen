shader_type canvas_item;
render_mode unshaded;

// Bind the atlas as raw data, including in projects with HDR 2D enabled.
uniform sampler2D index_texture : filter_nearest, repeat_disable;
uniform sampler2D lut_texture : source_color, filter_nearest, repeat_disable;
uniform int skin_index = 0;

varying vec4 tint;

void vertex() {
	tint = COLOR;
}

void fragment() {
	// Decode the exact index texel even when the same atlas uses linear sprite filtering.
	ivec2 index_size = textureSize(index_texture, 0);
	ivec2 index_texel = clamp(ivec2(UV * vec2(index_size)), ivec2(0), index_size - ivec2(1));
	vec4 coded = texelFetch(index_texture, index_texel, 0);
	ivec2 size = textureSize(lut_texture, 0);
	int slot = clamp(int(floor(coded.r * 255.0 + 0.5)), 0, size.x - 1);
	int row = clamp(skin_index, 0, size.y - 1);
	vec4 skin = texelFetch(lut_texture, ivec2(slot, row), 0);
	float base_alpha = texelFetch(lut_texture, ivec2(slot, 0), 0).a;
	skin.a = clamp(coded.a * skin.a / max(base_alpha, 1.0 / 255.0), 0.0, 1.0);
	COLOR = skin * tint;
}
