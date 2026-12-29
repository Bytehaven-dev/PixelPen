using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Rendering;

namespace PixelPen
{
    /// <summary>One clock and one world sorting group for a set of bySlotItem
    /// imports. Only the selected item of each slot needs a renderer.</summary>
    [DisallowMultipleComponent, RequireComponent(typeof(SortingGroup))]
    [AddComponentMenu("PixelPen/Paper Doll Rig")]
    public sealed class PixelPenPaperDollRig : MonoBehaviour
    {
        [Tooltip("Drop the *_Data assets of one paper-doll export here. / 放入同一次纸娃娃导出的全部 *_Data 资产。")]
        public PixelPenSpriteData[] parts = Array.Empty<PixelPenSpriteData>();
        [Tooltip("Leave empty for the first animation. / 留空时播放首个动画标签。")]
        public string initialTag;
        [Tooltip("Outfit ID or name. Leave empty for defaults. / 套装 ID 或名称，留空时使用默认装备。")]
        public string initialOutfit;
        [Tooltip("For indexed exports assign a PixelPen/Palette Swap material. / 索引图集请指定 PixelPen/Palette Swap 材质。")]
        public Material partMaterial;
        [Min(0), Tooltip("Palette LUT row. / 换色查找表行号。")] public int skinIndex;

        public string CurrentTag => clip.name;
        public int CurrentFrame { get; private set; }
        public int SourceFrameIndex => clock ? clock.Frames[clip.frameIndices[CurrentFrame]].sourceFrameIndex : -1;
        public bool Playing { get; set; }

        private readonly Dictionary<(string, string), PixelPenSpriteData> library = new Dictionary<(string, string), PixelPenSpriteData>();
        private readonly Dictionary<string, SpriteRenderer> visuals = new Dictionary<string, SpriteRenderer>();
        private readonly Dictionary<string, PixelPenSpriteData> selected = new Dictionary<string, PixelPenSpriteData>();
        private PixelPenSpriteData clock;
        private PixelPenSpriteData.Tag clip;
        private string variant;
        private double elapsed;
        private int appliedSkin;
        private MaterialPropertyBlock properties;

        private void Start()
        {
            if (!clock && !Initialize())
                Debug.LogWarning("PixelPen: check the paper-doll assets, tag and outfit. / 请检查纸娃娃分件、动画标签及套装。", this);
        }

        /// <summary>Also available before Start for programmatically assembled rigs.</summary>
        public bool Initialize()
        {
            if (clock) return true;
            if (parts == null || parts.Length == 0 || !parts[0] || !(parts[0].PaperDoll is PaperDollManifest doll))
                return false;
            library.Clear();
            foreach (var part in parts)
            {
                if (!part || !(part.PaperDoll is PaperDollManifest item) || item.SourceManifest != doll.SourceManifest ||
                    string.IsNullOrEmpty(item.PartId) || part.Frames.Count != parts[0].Frames.Count ||
                    (item.paletteLut && (!partMaterial || !partMaterial.HasProperty("_PaletteLut"))))
                    return false;
                for (int i = 0; i < part.Frames.Count; ++i)
                {
                    var pose = part.Frames[i];
                    if (!pose.sprite || pose.durationMs <= 0 || pose.sourceFrameIndex != parts[0].Frames[i].sourceFrameIndex)
                        return false;
                }
                // A one-shot skin export has no base atlas. Match the Godot rig's fallback.
                if (!library.ContainsKey((item.PartId, ""))) library[(item.PartId, "")] = part;
                library[(item.PartId, item.VariantId ?? "")] = part;
            }
            clock = parts[0];
            if (Play(initialTag) && ApplyOutfit(initialOutfit)) return true;
            clock = null;
            Playing = false;
            return false;
        }

        private PixelPenSpriteData Resolve(string id, string skin)
        {
            if (library.TryGetValue((id, skin ?? ""), out var data)) return data;
            return library.TryGetValue((id, ""), out data) ? data : null;
        }

        /// <summary>Apply by ID or exact name, or pass null to restore the defaults.</summary>
        public bool ApplyOutfit(string idOrName)
        {
            if (!clock || !(clock.PaperDoll is PaperDollManifest doll)) return false;
            PaperDollManifest.Outfit outfit = default;
            if (!string.IsNullOrEmpty(idOrName) && !doll.TryGetOutfit(idOrName, out outfit)) return false;
            var next = new Dictionary<string, PixelPenSpriteData>();
            foreach (var layer in doll.BaseLayers)
                next[layer.id] = Resolve(layer.id, outfit.variantId);
            foreach (var slot in doll.Slots)
            {
                var id = outfit.GetItemId(slot);
                if (!string.IsNullOrEmpty(id))
                {
                    if (!slot.TryGetItem(id, out _)) return false;
                    next[slot.id] = Resolve(id, outfit.variantId);
                }
            }
            foreach (var part in next.Values)
                if (!part) return false;
            variant = outfit.variantId;
            selected.Clear();
            foreach (var entry in next) selected.Add(entry.Key, entry.Value);
            Draw();
            return true;
        }

        /// <summary>Swap or unequip a single slot at the current playback position.</summary>
        public bool EquipItem(string slotId, string itemId)
        {
            if (!clock || !(clock.PaperDoll is PaperDollManifest doll) || !doll.TryGetSlot(slotId, out var slot))
                return false;
            if (string.IsNullOrEmpty(itemId)) selected.Remove(slotId);
            else
            {
                var part = Resolve(itemId, variant);
                if (!part || !slot.TryGetItem(itemId, out _)) return false;
                selected[slotId] = part;
            }
            Draw();
            return true;
        }

        public bool Play(string tag)
        {
            if (!SetFrame(tag, 0)) return false;
            Playing = true;
            return true;
        }

        /// <summary>Pause on a playback position. Set Playing to resume from here.</summary>
        public bool SetFrame(string tag, int position)
        {
            if (!clock) return false;
            foreach (var candidate in clock.Tags)
            {
                if (!string.IsNullOrEmpty(tag) && candidate.name != tag) continue;
                if ((uint)position >= (uint)candidate.frameIndices.Length) return false;
                clip = candidate;
                CurrentFrame = position;
                elapsed = 0;
                Playing = false;
                Draw();
                return true;
            }
            return false;
        }

        private void Update()
        {
            if (!clock) return;
            int previous = CurrentFrame;
            if (Playing) elapsed += Time.deltaTime * 1000.0;
            while (Playing)
            {
                int duration = clock.Frames[clip.frameIndices[CurrentFrame]].durationMs;
                if (duration <= 0) { Playing = false; break; }
                if (elapsed < duration) break;
                elapsed -= duration;
                if (CurrentFrame + 1 < clip.frameIndices.Length) ++CurrentFrame;
                else if (clip.loop) CurrentFrame = 0;
                else Playing = false;
            }
            if (previous != CurrentFrame || appliedSkin != skinIndex) Draw();
        }

        private void Draw()
        {
            int index = clip.frameIndices[CurrentFrame];
            appliedSkin = skinIndex;
            foreach (var entry in visuals)
                if (!selected.ContainsKey(entry.Key)) entry.Value.enabled = false;
            foreach (var entry in selected)
            {
                if (!visuals.TryGetValue(entry.Key, out var renderer))
                {
                    var child = new GameObject(entry.Key) { layer = gameObject.layer };
                    child.transform.SetParent(transform, false);
                    renderer = child.AddComponent<SpriteRenderer>();
                    if (partMaterial) renderer.sharedMaterial = partMaterial;
                    visuals.Add(entry.Key, renderer);
                }
                var pose = entry.Value.Frames[index];
                var doll = entry.Value.PaperDoll.Value;
                renderer.enabled = isActiveAndEnabled;
                renderer.sprite = pose.sprite;
                renderer.transform.localPosition = pose.spriteOffset;
                renderer.sortingOrder = doll.GetSortingOrder(pose.sourceFrameIndex);
                if (partMaterial && partMaterial.HasProperty("_UsePalette"))
                {
                    properties ??= new MaterialPropertyBlock();
                    properties.Clear();
                    properties.SetFloat("_UsePalette", doll.paletteLut ? 1 : 0);
                    if (doll.paletteLut) properties.SetTexture("_PaletteLut", doll.paletteLut);
                    properties.SetFloat("_SkinIndex", skinIndex);
                    renderer.SetPropertyBlock(properties);
                }
            }
        }

        private void OnDisable()
        {
            foreach (var renderer in visuals.Values)
                if (renderer) renderer.enabled = false;
        }

        private void OnEnable()
        {
            if (clock) Draw();
        }

        private void OnDestroy()
        {
            foreach (var renderer in visuals.Values)
                if (renderer) Destroy(renderer.gameObject);
        }
    }
}
