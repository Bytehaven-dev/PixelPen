using System;
using System.Collections.Generic;
using System.Runtime.Serialization;
using UnityEngine;

namespace PixelPen
{
    [Serializable]
    public struct PaperDollManifest
    {
        [Serializable, DataContract]
        public struct PartExport
        {
            [DataMember] public string variantId;
            [DataMember] public string[] files;
        }

        [Serializable, DataContract]
        public struct Part
        {
            [DataMember] public string id;
            [DataMember] public string name;
            [DataMember] public int zOrder;
            [DataMember] public PartExport[] exports;

            public bool TryGetExport(string variantId, out PartExport export)
            {
                foreach (PartExport entry in exports ?? Array.Empty<PartExport>())
                {
                    if (string.Equals(entry.variantId ?? "", variantId ?? "", StringComparison.Ordinal))
                    {
                        export = entry;
                        return true;
                    }
                }
                export = default;
                return false;
            }
        }

        [Serializable, DataContract]
        public struct Slot
        {
            [DataMember] public string id;
            [DataMember] public string name;
            [DataMember] public int zOrder;
            [DataMember] public string activeItem;
            [DataMember] public Part[] items;
            [DataMember(Name = "frameOrder")] internal Dictionary<string, string> importedOrder;
            [SerializeField] internal int[] backFrames, frontFrames;

            /// <summary>Use inside one SortingGroup. The three bands preserve the
            /// exported layer order and are disjoint even for all 64 layers.</summary>
            public int GetSortingOrder(int sourceFrameIndex)
            {
                if (backFrames != null && Array.BinarySearch(backFrames, sourceFrameIndex) >= 0)
                    return zOrder - 64;
                if (frontFrames != null && Array.BinarySearch(frontFrames, sourceFrameIndex) >= 0)
                    return zOrder + 64;
                return zOrder;
            }

            public bool TryGetItem(string itemId, out Part item)
            {
                foreach (Part candidate in items ?? Array.Empty<Part>())
                {
                    if (string.Equals(candidate.id, itemId, StringComparison.Ordinal))
                    {
                        item = candidate;
                        return true;
                    }
                }
                item = default;
                return false;
            }
        }

        [Serializable]
        public struct OutfitItem
        {
            public string slotId;
            public string itemId;
        }

        [Serializable]
        public struct Outfit
        {
            public string id;
            public string name;
            public string variantId;
            public OutfitItem[] activeItems;

            public string GetItemId(Slot slot)
            {
                foreach (OutfitItem item in activeItems ?? Array.Empty<OutfitItem>())
                {
                    if (string.Equals(item.slotId, slot.id, StringComparison.Ordinal))
                        return string.IsNullOrEmpty(item.itemId) ? null : item.itemId;
                }
                return string.IsNullOrEmpty(slot.activeItem) ? null : slot.activeItem;
            }
        }

        [SerializeField] private TextAsset sourceManifest;
        [SerializeField] private Part[] baseLayers;
        [SerializeField] private Slot[] slots;
        [SerializeField] private Outfit[] outfits;
        [SerializeField] private string partId, variantId, slotId;
        [SerializeField] private int partZ;
        [SerializeField] internal Texture2D paletteLut;

        public TextAsset SourceManifest => sourceManifest;
        public IReadOnlyList<Part> BaseLayers => baseLayers ?? Array.Empty<Part>();
        public IReadOnlyList<Slot> Slots => slots ?? Array.Empty<Slot>();
        public IReadOnlyList<Outfit> Outfits => outfits ?? Array.Empty<Outfit>();
        public string PartId => partId;
        public string VariantId => variantId;
        public string LayerId => string.IsNullOrEmpty(slotId) ? partId : slotId;

        internal PaperDollManifest(TextAsset source, Part[] layers, Slot[] equipment, Outfit[] presets,
            Part part, string variant, string slot, Texture2D lut)
        {
            sourceManifest = source;
            baseLayers = layers;
            slots = equipment;
            outfits = presets;
            partId = part.id;
            variantId = variant;
            slotId = slot;
            partZ = part.zOrder;
            paletteLut = lut;
        }

        public int GetSortingOrder(int sourceFrameIndex) =>
            !string.IsNullOrEmpty(slotId) && TryGetSlot(slotId, out var slot)
                ? slot.GetSortingOrder(sourceFrameIndex) : partZ;

        public bool TryGetSlot(string id, out Slot slot)
        {
            foreach (Slot candidate in slots ?? Array.Empty<Slot>())
            {
                if (string.Equals(candidate.id, id, StringComparison.Ordinal))
                {
                    slot = candidate;
                    return true;
                }
            }
            slot = default;
            return false;
        }

        public bool TryGetOutfit(string idOrName, out Outfit outfit)
        {
            outfit = default;
            bool matchesName = false;
            foreach (Outfit candidate in Outfits)
            {
                if (string.Equals(candidate.id, idOrName, StringComparison.Ordinal))
                {
                    outfit = candidate;
                    return true;
                }
                if (!matchesName && string.Equals(candidate.name, idOrName, StringComparison.Ordinal))
                {
                    outfit = candidate;
                    matchesName = true;
                }
            }
            return matchesName;
        }
    }
}
