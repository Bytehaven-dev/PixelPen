using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using UnityEditor;
using UnityEngine;

namespace PixelPen.Editor
{
    internal static class PixelPenPaperDollImporter
    {
        internal const string Extension = ".paperdoll.json";

        [DataContract]
        private sealed class Document
        {
            [DataMember] public string schemaVersion { get; set; }
            [DataMember] public string target { get; set; }
            [DataMember] public PaperDollManifest.Part[] baseLayers { get; set; }
            [DataMember] public PaperDollManifest.Slot[] slots { get; set; }
            [DataMember] public Preset[] outfitPresets { get; set; }
        }

        [DataContract]
        private sealed class Preset
        {
            [DataMember] public string id { get; set; }
            [DataMember] public string name { get; set; }
            [DataMember] public string variantId { get; set; }
            [DataMember] public Dictionary<string, string> activeItems { get; set; }
        }

        // JsonUtility does not read the activeItems dictionary, so normalize it at import time.
        private static readonly DataContractJsonSerializer Reader = new DataContractJsonSerializer(typeof(Document),
            new DataContractJsonSerializerSettings { UseSimpleDictionaryFormat = true });

        internal static IEnumerable<string> AtlasStems(string paperDollPath)
        {
            string directory = Path.GetDirectoryName(paperDollPath);
            if (!Directory.Exists(directory))
                yield break;

            string prefix = Path.GetFileName(paperDollPath);
            prefix = prefix.Substring(0, prefix.Length - Extension.Length) + "_";
            foreach (string path in Directory.EnumerateFiles(directory, "*" + PixelPenManifest.Extension))
            {
                if (Path.GetFileName(path).StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    yield return path.Substring(0, path.Length - PixelPenManifest.Extension.Length).Replace('\\', '/');
            }
        }

        internal static PaperDollManifest LoadForAtlas(string stem)
        {
            string fileName = Path.GetFileName(stem) + PixelPenManifest.Extension;
            var paths = Directory.EnumerateFiles(Path.GetDirectoryName(stem), "*" + Extension)
                .Where(path => fileName.StartsWith(Path.GetFileName(path).Substring(0,
                    Path.GetFileName(path).Length - Extension.Length) + "_", StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(path => path.Length).ThenBy(path => path, StringComparer.Ordinal);
            foreach (string path in paths)
            {
                Document document = Read(path);
                if (document == null || !TryFindAtlas(document, fileName, out var part, out var export, out var slotId))
                    continue;
                var source = AssetDatabase.LoadAssetAtPath<TextAsset>(path.Replace('\\', '/'));
                // Unity asset serialization cannot retain dictionaries. Keep exact, sorted
                // project-frame keys, including gaps, instead of a playback-time curve.
                for (int i = 0; i < document.slots.Length; ++i)
                {
                    ref var slot = ref document.slots[i];
                    if (slot.importedOrder == null) continue;
                    slot.frontFrames = Frames(slot.importedOrder, "front");
                    slot.backFrames = Frames(slot.importedOrder, "back");
                    slot.importedOrder = null;
                }
                var lut = export.files.Contains(Path.GetFileName(stem) + "_lut.png", StringComparer.OrdinalIgnoreCase)
                    ? AssetDatabase.LoadAssetAtPath<Texture2D>(stem + "_lut.png") : null;
                var outfits = (document.outfitPresets ?? Array.Empty<Preset>()).Where(item => item != null)
                    .Select(item => new PaperDollManifest.Outfit
                    {
                        id = item.id, name = item.name, variantId = item.variantId,
                        activeItems = item.activeItems?.Select(choice => new PaperDollManifest.OutfitItem
                        {
                            slotId = choice.Key, itemId = choice.Value
                        }).ToArray() ?? Array.Empty<PaperDollManifest.OutfitItem>()
                    }).ToArray();
                return new PaperDollManifest(source, document.baseLayers, document.slots, outfits,
                    part, export.variantId, slotId, lut);
            }
            return default;
        }

        private static Document Read(string path)
        {
            try
            {
                using var file = File.OpenRead(path);
                var document = Reader.ReadObject(file) as Document;
                if (document?.schemaVersion == "1.0" && document.target == "unity-2d" &&
                    document.baseLayers != null && document.slots != null)
                    return document;
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException ||
                error is SerializationException || error is System.Xml.XmlException)
            {
                Debug.LogWarning($"PixelPen: unable to read paper-doll manifest at {path}: {error.Message}");
            }
            return null;
        }

        private static int[] Frames(Dictionary<string, string> order, string band) =>
            order.Where(pair => pair.Value == band)
                .Select(pair => int.TryParse(pair.Key, out int index) ? index : -1)
                .Where(index => index >= 0).OrderBy(index => index).ToArray();

        private static bool TryFindAtlas(Document document, string file, out PaperDollManifest.Part part,
            out PaperDollManifest.PartExport export, out string slotId)
        {
            var layers = document.baseLayers.Select(item => (item, slot: (string)null))
                .Concat(document.slots.SelectMany(slot => (slot.items ?? Array.Empty<PaperDollManifest.Part>())
                    .Select(item => (item, slot: slot.id))));
            foreach (var layer in layers)
                foreach (var candidate in layer.item.exports ?? Array.Empty<PaperDollManifest.PartExport>())
                    if (candidate.files != null && candidate.files.Contains(file, StringComparer.OrdinalIgnoreCase))
                    {
                        part = layer.item;
                        export = candidate;
                        slotId = layer.slot;
                        return true;
                    }
            part = default;
            export = default;
            slotId = null;
            return false;
        }
    }
}
