Shader "PixelPen/Palette Swap"
{
    Properties
    {
        [PerRendererData] _MainTex ("Sprite", 2D) = "white" {}
        [Normal] _NormalMap ("Normal Map", 2D) = "bump" {}
        _EmissionMap ("Emission Map", 2D) = "black" {}
        _EmissionStrength ("Emission Strength", Float) = 1
        _PaletteLut ("Palette LUT", 2D) = "white" {}
        [Toggle] _UsePalette ("Use Palette LUT", Float) = 0
        _SkinIndex ("Skin Index", Float) = 0
        _Color ("Tint", Color) = (1,1,1,1)
        [HideInInspector] _RendererColor ("Renderer Color", Color) = (1,1,1,1)
    }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="Transparent" "RenderType"="Transparent" "CanUseSpriteAtlas"="False" }
        Cull Off
        ZWrite Off

        HLSLINCLUDE
        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
        #include "Packages/com.unity.render-pipelines.universal/Shaders/2D/Include/Core2D.hlsl"

        TEXTURE2D(_MainTex);     SAMPLER(sampler_MainTex);
        TEXTURE2D(_NormalMap);   SAMPLER(sampler_NormalMap);
        TEXTURE2D(_PaletteLut);  SAMPLER(sampler_PaletteLut);
        TEXTURE2D(_EmissionMap); SAMPLER(sampler_EmissionMap);
        CBUFFER_START(UnityPerMaterial)
            float4 _PaletteLut_TexelSize;
            float _UsePalette, _SkinIndex, _EmissionStrength;
            half4 _Color, _RendererColor;
        CBUFFER_END

        struct SpriteInput
        {
            float3 pos : POSITION;
            float2 uv : TEXCOORD0;
            half4 color : COLOR;
            UNITY_VERTEX_INPUT_INSTANCE_ID
        };
        struct SpriteData
        {
            float4 pos : SV_POSITION;
            float2 uv : TEXCOORD0;
            float2 lightUV : TEXCOORD1;
            half3 right : TEXCOORD2;
            half3 up : TEXCOORD3;
            half3 front : TEXCOORD4;
            half4 tint : COLOR;
            UNITY_VERTEX_OUTPUT_STEREO
        };
        SpriteData SpriteVertex(SpriteInput v)
        {
            SpriteData o = (SpriteData)0;
            UNITY_SETUP_INSTANCE_ID(v);
            UNITY_INITIALIZE_VERTEX_OUTPUT_STEREO(o);
            float2 flip = float2(1, 1);
            o.tint = v.color * _Color;
            #if defined(COMMON_2D_LIT_OUTPUTS)
                SetUpSpriteInstanceProperties();
                flip = unity_SpriteProps.xy;
                o.tint *= unity_SpriteColor;
            #else
                o.tint *= _RendererColor;
                #ifdef UNITY_INSTANCING_ENABLED
                    flip = unity_SpriteFlip;
                    o.tint *= unity_SpriteColor;
                #endif
            #endif
            o.pos = TransformObjectToHClip(UnityFlipSprite(v.pos, flip));
            o.lightUV = ComputeScreenPos(o.pos / o.pos.w).xy;
            o.uv = v.uv;
            // Runtime FullRect sprites may have no authored tangent stream.
            o.right = TransformObjectToWorldDir(float3(flip.x, 0, 0));
            o.up = TransformObjectToWorldDir(float3(0, flip.y, 0));
            o.front = TransformObjectToWorldDir(float3(0, 0, -1));
            return o;
        }

        half4 Skin(float2 uv, out half glowMask)
        {
            float4 texel = SAMPLE_TEXTURE2D(_MainTex, sampler_MainTex, uv);
            glowMask = 1;
            if (_UsePalette < 0.5) return texel;
            float2 index = clamp(floor(float2(texel.r * 255, _SkinIndex) + 0.5), 0, _PaletteLut_TexelSize.zw - 1);
            float2 lookup = (index + 0.5) * _PaletteLut_TexelSize.xy;
            lookup.y = 1 - lookup.y;
            half4 replacement = SAMPLE_TEXTURE2D(_PaletteLut, sampler_PaletteLut, lookup);
            lookup.y = 1 - 0.5 * _PaletteLut_TexelSize.y;
            float original = SAMPLE_TEXTURE2D(_PaletteLut, sampler_PaletteLut, lookup).a;
            float ratio = replacement.a / max(original, 1.0 / 255.0);
            replacement.a = saturate(texel.a * ratio);
            if (texel.a > 0) glowMask = saturate(ratio);
            return replacement;
        }
        ENDHLSL

        Pass
        {
            Name "Lit"
            Tags { "LightMode"="Universal2D" }
            Blend One OneMinusSrcAlpha
            HLSLPROGRAM
            #pragma vertex SpriteVertex
            #pragma fragment Lit
            #pragma multi_compile_instancing
            #pragma multi_compile _ USE_SHAPE_LIGHT_TYPE_0
            #pragma multi_compile _ USE_SHAPE_LIGHT_TYPE_1
            #pragma multi_compile _ USE_SHAPE_LIGHT_TYPE_2
            #pragma multi_compile _ USE_SHAPE_LIGHT_TYPE_3
            // Older URP packages expect the shader to declare the active light textures.
            #if !defined(COMMON_2D_LIT_OUTPUTS)
                #include "Packages/com.unity.render-pipelines.universal/Shaders/2D/Include/LightingUtility.hlsl"
                #if USE_SHAPE_LIGHT_TYPE_0
                    SHAPE_LIGHT(0)
                #endif
                #if USE_SHAPE_LIGHT_TYPE_1
                    SHAPE_LIGHT(1)
                #endif
                #if USE_SHAPE_LIGHT_TYPE_2
                    SHAPE_LIGHT(2)
                #endif
                #if USE_SHAPE_LIGHT_TYPE_3
                    SHAPE_LIGHT(3)
                #endif
            #endif
            #include "Packages/com.unity.render-pipelines.universal/Shaders/2D/Include/CombinedShapeLightShared.hlsl"

            half4 Lit(SpriteData i) : SV_Target
            {
                half visible;
                half4 skin = Skin(i.uv, visible);
                SurfaceData2D surface;
                InputData2D input;
                // The URP combiner discards alpha-zero fragments. Resolve coverage
                // afterwards so independent emission survives outside the sprite.
                InitializeSurfaceData(skin.rgb, 1, half4(1,1,1,1), surface);
                InitializeInputData(i.uv, i.lightUV, input);
                half3 lit = CombinedShapeLightShared(surface, input).rgb;
                half4 glow = SAMPLE_TEXTURE2D(_EmissionMap, sampler_EmissionMap, i.uv);
                half3 radiance = glow.rgb * glow.a * visible * max(0, _EmissionStrength);
                return half4((lit * skin.a + radiance) * i.tint.rgb * i.tint.a, skin.a * i.tint.a);
            }
            ENDHLSL
        }
        Pass
        {
            Name "Normals"
            Tags { "LightMode"="NormalsRendering" }
            Blend SrcAlpha OneMinusSrcAlpha, One OneMinusSrcAlpha
            HLSLPROGRAM
            #pragma vertex SpriteVertex
            #pragma fragment Normals
            #pragma multi_compile_instancing
            half4 Normals(SpriteData i) : SV_Target
            {
                half unused;
                half alpha = Skin(i.uv, unused).a * i.tint.a;
                half3 n = UnpackNormal(SAMPLE_TEXTURE2D(_NormalMap, sampler_NormalMap, i.uv));
                half3 world = n.x * i.right + n.y * i.up + n.z * i.front;
                return half4(world * 0.5 + 0.5, alpha);
            }
            ENDHLSL
        }
    }
}
