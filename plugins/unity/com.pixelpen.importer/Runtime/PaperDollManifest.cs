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

        public TextAsset SourceManifest => sourceManifest;
        public IReadOnlyList<Part> BaseLayers => baseLayers ?? Array.Empty<Part>();
        public IReadOnlyList<Slot> Slots => slots ?? Array.Empty<Slot>();
        public IReadOnlyList<Outfit> Outfits => outfits ?? Array.Empty<Outfit>();

        internal PaperDollManifest(TextAsset source, Part[] layers, Slot[] equipment, Outfit[] presets)
        {
            sourceManifest = source;
            baseLayers = layers;
            slots = equipment;
            outfits = presets;
        }

        public bool TryGetSlot(string id, out Slot slot)
        {
            foreach (Slot candidate in Slots)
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
