Shader "PixelPen/Palette Swap"
{
    Properties
    {
        [PerRendererData] _MainTex ("Index Sprite", 2D) = "white" {}
        _PaletteLut ("Palette LUT", 2D) = "white" {}
        _SkinIndex ("Skin Index", Float) = 0
        [Toggle] _UsePalette ("Use Palette LUT", Float) = 1
        [PerRendererData] _EmissionMap ("Emission Map", 2D) = "black" {}
        _EmissionStrength ("Emission Strength", Float) = 1
        _Color ("Tint", Color) = (1, 1, 1, 1)
        [HideInInspector] _RendererColor ("Renderer Color", Color) = (1, 1, 1, 1)
        [HideInInspector] _Flip ("Flip", Vector) = (1, 1, 1, 1)
    }

    SubShader
    {
        Tags { "Queue" = "Transparent" "RenderType" = "Transparent" "CanUseSpriteAtlas" = "False" }
        Cull Off
        ZWrite Off
        Blend One OneMinusSrcAlpha

        Pass
        {
            Tags { "LightMode" = "SRPDefaultUnlit" }
            CGPROGRAM
            #pragma vertex SpriteVert
            #pragma fragment Frag
            #pragma multi_compile_instancing
            #include "UnitySprites.cginc"

            sampler2D _PaletteLut;
            sampler2D _EmissionMap;
            float4 _PaletteLut_TexelSize;
            float _SkinIndex;
            float _UsePalette;
            float _EmissionStrength;

            half4 Frag(v2f input) : SV_Target
            {
                float4 coded = tex2D(_MainTex, input.texcoord);
                half4 skin = coded;
                if (_UsePalette > 0.5)
                {
                    float slot = clamp(floor(coded.r * 255.0 + 0.5), 0.0, _PaletteLut_TexelSize.z - 1.0);
                    float row = clamp(floor(_SkinIndex + 0.5), 0.0, _PaletteLut_TexelSize.w - 1.0);
                    float u = (slot + 0.5) * _PaletteLut_TexelSize.x;
                    // PNG row zero is at the top; Unity texture UV starts at the bottom.
                    float v = 1.0 - (row + 0.5) * _PaletteLut_TexelSize.y;
                    skin = tex2D(_PaletteLut, float2(u, v));
                    float baseAlpha = tex2D(_PaletteLut, float2(u, 1.0 - 0.5 * _PaletteLut_TexelSize.y)).a;
                    skin.a = saturate(coded.a * skin.a / max(baseAlpha, 1.0 / 255.0));
                }
                half4 emission = tex2D(_EmissionMap, input.texcoord);
                skin.rgb += emission.rgb * emission.a * max(_EmissionStrength, 0.0);
                skin *= input.color;
                skin.rgb *= skin.a;
                return skin;
            }
            ENDCG
        }
    }
}
