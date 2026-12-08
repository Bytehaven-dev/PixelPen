shader_type canvas_item;
render_mode unshaded, blend_premul_alpha;

uniform sampler2D emission_texture : source_color, hint_default_black, filter_nearest, repeat_disable;
uniform float emission_strength : hint_range(0.0, 16.0, 0.05) = 1.0;
uniform bool emission_only = false;
uniform bool use_palette_lut = false;
uniform sampler2D index_texture : filter_nearest, repeat_disable;
uniform sampler2D lut_texture : source_color, filter_nearest, repeat_disable;
uniform int skin_index = 0;

varying vec4 tint;

void vertex() {
	tint = COLOR;
}

void fragment() {
	// AtlasTexture provides atlas UVs, including for trimmed and mirrored frames.
	vec4 diffuse = texture(TEXTURE, UV);
	if (use_palette_lut) {
		ivec2 index_size = textureSize(index_texture, 0);
		ivec2 index_texel = clamp(ivec2(UV * vec2(index_size)), ivec2(0), index_size - ivec2(1));
		vec4 coded = texelFetch(index_texture, index_texel, 0);
		ivec2 size = textureSize(lut_texture, 0);
		int slot = clamp(int(floor(coded.r * 255.0 + 0.5)), 0, size.x - 1);
		int row = clamp(skin_index, 0, size.y - 1);
		diffuse = texelFetch(lut_texture, ivec2(slot, row), 0);
		float base_alpha = texelFetch(lut_texture, ivec2(slot, 0), 0).a;
		diffuse.a = clamp(coded.a * diffuse.a / max(base_alpha, 1.0 / 255.0), 0.0, 1.0);
	}
	vec4 emission = texture(emission_texture, UV);
	float alpha = diffuse.a * tint.a;
	vec3 radiance = emission.rgb * emission.a * emission_strength;
	// Keeping alpha at zero makes the companion pass additive over the lit CanvasTexture.
	COLOR = vec4((radiance + (emission_only ? vec3(0.0) : diffuse.rgb)) * tint.rgb * alpha,
		emission_only ? 0.0 : alpha);
}
