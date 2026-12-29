using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEditor.U2D.Sprites;
using UnityEngine;

namespace PixelPen.Editor
{
    internal sealed class PixelPenAssetPostprocessor : AssetPostprocessor
    {
        private static readonly (string Suffix, string Slot, TextureImporterType Type, bool Srgb)[] MaterialMaps =
        {
            ("_n", "_NormalMap", TextureImporterType.NormalMap, false),
            ("_e", "_EmissionMap", TextureImporterType.Default, true),
            ("_s", "_MaskTex", TextureImporterType.Default, false)
        };
        private const string LutSuffix = "_lut";
        private const float MillisecondSampleRate = 1000f;

        private static readonly Dictionary<string, bool> Pending = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        private static readonly EditorCurveBinding SpriteBinding = EditorCurveBinding.PPtrCurve("", typeof(SpriteRenderer), "m_Sprite");
        private static readonly EditorCurveBinding OrderBinding = EditorCurveBinding.FloatCurve("", typeof(SpriteRenderer), "m_SortingOrder");
        private static readonly EditorCurveBinding OffsetXBinding = EditorCurveBinding.FloatCurve("", typeof(Transform), "m_LocalPosition.x");
        private static readonly EditorCurveBinding OffsetYBinding = EditorCurveBinding.FloatCurve("", typeof(Transform), "m_LocalPosition.y");
        private static string activeStem;

        public override uint GetVersion() => 3;

        // Installing the package after dragging in a prefab does not necessarily
        // reimport its JSON. Recover missing imports after a domain reload too.
        [InitializeOnLoadMethod]
        private static void DiscoverExistingExports()
        {
            EditorApplication.delayCall += () =>
            {
                foreach (string guid in AssetDatabase.FindAssets("pixelpen t:TextAsset", new[] { "Assets" }))
                {
                    string path = AssetDatabase.GUIDToAssetPath(guid);
                    if (!path.EndsWith(PixelPenManifest.Extension, StringComparison.OrdinalIgnoreCase))
                        continue;
                    string stem = RemoveSuffix(path, PixelPenManifest.Extension);
                    if (!File.Exists(stem + "_Data.asset"))
                        Queue(stem, true);
                }
            };
        }

        private void OnPreprocessTexture()
        {
            if (!IsAssetPng(assetPath))
                return;

            var importer = (TextureImporter)assetImporter;
            string stem = RemoveSuffix(assetPath, ".png");
            if (PixelPenManifest.TryLoad(stem, out PixelPenManifest manifest))
            {
                bool indexed = !string.IsNullOrEmpty(manifest.lutImage);
                importer.textureType = TextureImporterType.Sprite;
                importer.spriteImportMode = SpriteImportMode.Multiple;
                importer.spritePixelsPerUnit = manifest.ppu;
                importer.sRGBTexture = !indexed;
                importer.alphaSource = TextureImporterAlphaSource.FromInput;
                importer.alphaIsTransparency = !indexed;
                ApplyPixelSettings(importer, Mathf.Max(manifest.size.w, manifest.size.h));

                var settings = new TextureImporterSettings();
                importer.ReadTextureSettings(settings);
                settings.spriteMeshType = SpriteMeshType.FullRect;
                importer.SetTextureSettings(settings);
                ApplySpriteRects(importer, manifest);
                return;
            }

            foreach (var map in MaterialMaps)
            {
                if (!TryGetCompanionStem(stem, map.Suffix, out string atlas) ||
                    !PixelPenManifest.TryLoad(atlas, out var owner) || !owner.UsesMaterial(atlas, map.Suffix))
                    continue;

                importer.textureType = map.Type;
                importer.convertToNormalmap = false;
                importer.sRGBTexture = map.Srgb;
                importer.alphaSource = TextureImporterAlphaSource.FromInput;
                importer.alphaIsTransparency = false;
                ApplyPixelSettings(importer, 4096);
                return;
            }
            if (TryGetCompanionStem(stem, LutSuffix, out string lutAtlas) &&
                     PixelPenManifest.TryLoad(lutAtlas, out var indexedManifest) &&
                     string.Equals(indexedManifest.lutImage, Path.GetFileName(assetPath), StringComparison.OrdinalIgnoreCase))
            {
                importer.textureType = TextureImporterType.Default;
                importer.sRGBTexture = true;
                importer.alphaSource = TextureImporterAlphaSource.FromInput;
                importer.alphaIsTransparency = false;
                ApplyPixelSettings(importer, 4096);
            }
        }

        private static void ApplyPixelSettings(TextureImporter importer, int requiredSize)
        {
            importer.filterMode = FilterMode.Point;
            importer.textureCompression = TextureImporterCompression.Uncompressed;
            importer.mipmapEnabled = false;
            importer.npotScale = TextureImporterNPOTScale.None;
            importer.wrapMode = TextureWrapMode.Clamp;
            importer.maxTextureSize = Mathf.Max(importer.maxTextureSize, Mathf.NextPowerOfTwo(requiredSize));
        }

        private static void ApplySpriteRects(TextureImporter importer, PixelPenManifest manifest)
        {
            var factories = new SpriteDataProviderFactories();
            factories.Init();
            ISpriteEditorDataProvider provider = factories.GetSpriteEditorDataProviderFromObject(importer);
            provider.InitSpriteEditorDataProvider();

            var existing = new Dictionary<string, SpriteRect>(StringComparer.Ordinal);
            foreach (SpriteRect rect in provider.GetSpriteRects())
                existing[rect.name] = rect;

            var frames = manifest.frames;
            var slices = new SpriteRect[frames.Length];
            for (int index = 0; index < frames.Length; index++)
            {
                PixelPenManifest.Frame frame = frames[index];
                if (!existing.TryGetValue(frame.name, out SpriteRect slice))
                    slice = new SpriteRect { name = frame.name, spriteID = GUID.Generate() };

                slice.rect = frame.rect.Value;
                slice.alignment = SpriteAlignment.Custom;
                slice.pivot = manifest.GetSlicePivot(frame, out _);
                slice.border = frame.slice9.Value;
                slices[index] = slice;
            }

            provider.SetSpriteRects(slices);
            provider.GetDataProvider<ISpriteNameFileIdDataProvider>()
                .SetNameFileIdPairs(slices.Select(slice => new SpriteNameFileIdPair(slice.name, slice.spriteID)));
            provider.Apply();
        }

        private static void OnPostprocessAllAssets(string[] imported, string[] deleted, string[] moved, string[] movedFrom)
        {
            foreach (string path in imported.Concat(moved).Concat(deleted).Concat(movedFrom))
            {
                if (path.EndsWith(PixelPenManifest.Extension, StringComparison.OrdinalIgnoreCase))
                    Queue(RemoveSuffix(path, PixelPenManifest.Extension), true);
                else if (path.StartsWith("Assets/", StringComparison.Ordinal) &&
                    path.EndsWith(PixelPenPaperDollImporter.Extension, StringComparison.OrdinalIgnoreCase))
                {
                    foreach (string atlas in PixelPenPaperDollImporter.AtlasStems(path))
                        Queue(atlas, false);
                }
                else if (IsAssetPng(path))
                {
                    string stem = RemoveSuffix(path, ".png");
                    Queue(stem, false);
                    foreach (var map in MaterialMaps)
                    {
                        if (TryGetCompanionStem(stem, map.Suffix, out string atlas))
                            Queue(atlas, false);
                    }
                    if (TryGetCompanionStem(stem, LutSuffix, out string lutAtlas))
                        Queue(lutAtlas, false);
                }
            }
        }

        private static void Queue(string stem, bool reimport)
        {
            if (!stem.StartsWith("Assets/", StringComparison.Ordinal) ||
                string.Equals(stem, activeStem, StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(stem + ".png") || !File.Exists(stem + PixelPenManifest.Extension))
                return;

            if (Pending.Count == 0)
                EditorApplication.delayCall += Flush;
            Pending.TryGetValue(stem, out bool alreadyRequiresImport);
            Pending[stem] = alreadyRequiresImport || reimport;
        }

        private static void Flush()
        {
            var work = Pending.ToArray();
            Pending.Clear();
            foreach (var entry in work)
            {
                activeStem = entry.Key;
                try
                {
                    if (PixelPenManifest.TryLoad(entry.Key, out PixelPenManifest manifest))
                        Rebuild(entry.Key, manifest, entry.Value);
                }
                catch (Exception error)
                {
                    Debug.LogError($"PixelPen: failed to import {entry.Key}: {error}");
                }
                finally
                {
                    activeStem = null;
                }
            }
        }

        private static void Rebuild(string stem, PixelPenManifest manifest, bool reimport)
        {
            string texturePath = stem + ".png";
            if (!(AssetImporter.GetAtPath(texturePath) is TextureImporter importer))
                return;

            string lutPath = stem + LutSuffix + ".png";
            if (!string.IsNullOrEmpty(manifest.lutImage) && File.Exists(lutPath) &&
                AssetImporter.GetAtPath(lutPath) is TextureImporter lutImporter &&
                (lutImporter.textureCompression != TextureImporterCompression.Uncompressed ||
                 lutImporter.filterMode != FilterMode.Point || lutImporter.mipmapEnabled || lutImporter.alphaIsTransparency))
                ForceImport(lutPath);

            bool mapsChanged = ApplyMaterialMaps(importer, stem, manifest);
            if (mapsChanged)
                AssetDatabase.WriteImportSettingsIfDirty(texturePath);
            if (reimport || mapsChanged)
                ForceImport(texturePath);

            var sprites = AssetDatabase.LoadAllAssetsAtPath(texturePath).OfType<Sprite>()
                .ToDictionary(sprite => sprite.name, StringComparer.Ordinal);
            if (manifest.frames.Any(frame => !sprites.ContainsKey(frame.name)))
            {
                Debug.LogWarning($"PixelPen: some manifest slices are missing from {texturePath}.");
                return;
            }

            string owner = "PixelPen-" + AssetDatabase.AssetPathToGUID(texturePath);
            var doll = PixelPenPaperDollImporter.LoadForAtlas(stem);
            BuildData(stem, manifest, owner, sprites, doll);
            foreach (PixelPenManifest.Tag tag in manifest.tags)
                BuildClip(stem, manifest, tag, sprites, owner, doll);
        }

        private static void ForceImport(string path) =>
            AssetDatabase.ImportAsset(path, ImportAssetOptions.ForceUpdate | ImportAssetOptions.ForceSynchronousImport);

        private static bool ApplyMaterialMaps(TextureImporter importer, string stem, PixelPenManifest manifest)
        {
            var textures = (importer.secondarySpriteTextures ?? Array.Empty<SecondarySpriteTexture>()).ToList();
            bool changed = false;
            foreach (var map in MaterialMaps)
            {
                string path = stem + map.Suffix + ".png";
                Texture2D texture = null;
                bool manual = textures.Any(item => item.name == map.Slot && item.texture != null &&
                    !string.Equals(AssetDatabase.GetAssetPath(item.texture), path, StringComparison.OrdinalIgnoreCase));
                if (!manual && manifest.UsesMaterial(stem, map.Suffix) && File.Exists(path) &&
                    !File.Exists(stem + map.Suffix + PixelPenManifest.Extension))
                {
                    if (AssetImporter.GetAtPath(path) is TextureImporter companion &&
                        (companion.textureType != map.Type || companion.sRGBTexture != map.Srgb ||
                         companion.filterMode != FilterMode.Point || companion.mipmapEnabled || companion.alphaIsTransparency ||
                         companion.textureCompression != TextureImporterCompression.Uncompressed || companion.maxTextureSize < 4096))
                        ForceImport(path);
                    texture = AssetDatabase.LoadAssetAtPath<Texture2D>(path);
                }

                if (texture == null)
                {
                    // An independently assigned secondary map may use the same shader slot.
                    changed |= textures.RemoveAll(item => item.name == map.Slot && (item.texture == null ||
                        string.Equals(AssetDatabase.GetAssetPath(item.texture), path, StringComparison.OrdinalIgnoreCase))) > 0;
                }
                else if (textures.Count(item => item.name == map.Slot) != 1 ||
                    !textures.Any(item => item.name == map.Slot && item.texture == texture))
                {
                    textures.RemoveAll(item => item.name == map.Slot);
                    textures.Add(new SecondarySpriteTexture { name = map.Slot, texture = texture });
                    changed = true;
                }
            }
            if (changed)
                importer.secondarySpriteTextures = textures.ToArray();
            return changed;
        }

        private static void BuildData(string stem, PixelPenManifest manifest, string owner,
            IReadOnlyDictionary<string, Sprite> sprites, PaperDollManifest doll)
        {
            string path = stem + "_Data.asset";
            if (!TryGetGeneratedAsset(path, owner, out PixelPenSpriteData data))
                return;

            bool create = data == null;
            if (create)
                data = ScriptableObject.CreateInstance<PixelPenSpriteData>();

            var source = AssetDatabase.LoadAssetAtPath<TextAsset>(stem + PixelPenManifest.Extension);
            manifest.Populate(data, source, doll, doll.SourceManifest ? sprites : null);
            SaveGeneratedAsset(path, owner, data, create);
        }

        private static void BuildClip(
            string stem, PixelPenManifest manifest, PixelPenManifest.Tag tag,
            IReadOnlyDictionary<string, Sprite> sprites, string owner, PaperDollManifest doll)
        {
            string path = $"{stem}_{FileTag(tag.name)}.anim";
            if (!TryGetGeneratedAsset(path, owner, out AnimationClip clip))
                return;

            bool create = clip == null;
            if (create)
                clip = new AnimationClip();

            var keys = new ObjectReferenceKeyframe[tag.frameIndices.Length + 1];
            var offsets = new Vector2[keys.Length];
            var orders = doll.SourceManifest ? new List<Keyframe>() : null;
            var events = new List<AnimationEvent>();
            int elapsedMs = 0;
            for (int i = 0; i < tag.frameIndices.Length; i++)
            {
                PixelPenManifest.Frame frame = manifest.frames[tag.frameIndices[i]];
                float time = elapsedMs / MillisecondSampleRate;
                keys[i] = new ObjectReferenceKeyframe { time = time, value = sprites[frame.name] };
                manifest.GetSlicePivot(frame, out Vector2 offset);
                offsets[i] = offset / manifest.ppu;
                if (orders != null)
                {
                    int order = doll.GetSortingOrder(frame.sourceFrameIndex);
                    if (orders.Count == 0 || orders[orders.Count - 1].value != order)
                        orders.Add(new Keyframe(time, order, float.PositiveInfinity, float.PositiveInfinity));
                }
                foreach (PixelPenManifest.FrameEvent frameEvent in frame.events ?? Array.Empty<PixelPenManifest.FrameEvent>())
                {
                    if (!string.IsNullOrWhiteSpace(frameEvent.name))
                        events.Add(new AnimationEvent { time = time, functionName = frameEvent.name, stringParameter = frameEvent.payload ?? "" });
                }
                elapsedMs += frame.durationMs;
            }

            keys[keys.Length - 1] = new ObjectReferenceKeyframe
            {
                time = elapsedMs / MillisecondSampleRate,
                value = keys[keys.Length - 2].value
            };
            offsets[offsets.Length - 1] = offsets[offsets.Length - 2];

            clip.frameRate = MillisecondSampleRate;
            AnimationUtility.SetObjectReferenceCurve(clip, SpriteBinding, keys);
            AnimationUtility.SetEditorCurve(clip, OrderBinding, orders == null ? null : new AnimationCurve(orders.ToArray()));
            ApplyPivotOffsets(clip, keys, offsets);
            AnimationUtility.SetAnimationEvents(clip, events.ToArray());
            var settings = AnimationUtility.GetAnimationClipSettings(clip);
            settings.loopTime = tag.loop;
            AnimationUtility.SetAnimationClipSettings(clip, settings);
            SaveGeneratedAsset(path, owner, clip, create);
        }

        private static void ApplyPivotOffsets(AnimationClip clip, ObjectReferenceKeyframe[] times, Vector2[] offsets)
        {
            AnimationCurve x = null, y = null;
            if (offsets.Any(offset => offset.x != 0f || offset.y != 0f))
            {
                var xKeys = new Keyframe[times.Length];
                var yKeys = new Keyframe[times.Length];
                for (int i = 0; i < times.Length; i++)
                {
                    xKeys[i] = new Keyframe(times[i].time, offsets[i].x, float.PositiveInfinity, float.PositiveInfinity);
                    yKeys[i] = new Keyframe(times[i].time, offsets[i].y, float.PositiveInfinity, float.PositiveInfinity);
                }
                x = new AnimationCurve(xKeys);
                y = new AnimationCurve(yKeys);
            }
            AnimationUtility.SetEditorCurve(clip, OffsetXBinding, x);
            AnimationUtility.SetEditorCurve(clip, OffsetYBinding, y);
        }

        private static bool TryGetGeneratedAsset<T>(string path, string owner, out T result) where T : UnityEngine.Object
        {
            var asset = AssetDatabase.LoadMainAssetAtPath(path);
            result = asset as T;
            if (result != null && AssetDatabase.GetLabels(result).Contains(owner))
                return true;
            if (asset == null && !File.Exists(path))
                return true;

            Debug.LogWarning($"PixelPen: keeps the existing asset at {path} because it belongs to another source.");
            return false;
        }

        private static void SaveGeneratedAsset(string path, string owner, UnityEngine.Object asset, bool create)
        {
            if (create)
            {
                AssetDatabase.CreateAsset(asset, path);
                AssetDatabase.SetLabels(asset, new[] { owner });
            }
            EditorUtility.SetDirty(asset);
            AssetDatabase.SaveAssetIfDirty(asset);
        }

        private static string FileTag(string name)
        {
            // Escape invalid filename characters and the escape marker itself to avoid collisions.
            var fileTag = new StringBuilder(name.Length);
            foreach (char c in name)
            {
                if (char.IsControl(c) || "~<>:\"/\\|?*".IndexOf(c) >= 0)
                    fileTag.Append('~').Append(((int)c).ToString("X4"));
                else
                    fileTag.Append(c);
            }
            return fileTag.ToString();
        }

        private static bool IsAssetPng(string path) =>
            path.StartsWith("Assets/", StringComparison.Ordinal) && path.EndsWith(".png", StringComparison.OrdinalIgnoreCase);

        private static string RemoveSuffix(string value, string suffix) => value.Substring(0, value.Length - suffix.Length);

        private static bool TryGetCompanionStem(string stem, string suffix, out string atlas)
        {
            atlas = null;
            if (!stem.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
                return false;
            atlas = RemoveSuffix(stem, suffix);
            return true;
        }
    }
}
