using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEngine;

namespace PixelPen
{
    [Serializable]
    internal sealed class PixelPenManifest
    {
        internal const string Extension = ".pixelpen.json";
        private const string Unspecified = "<unspecified>";

        #pragma warning disable CS0649 // Populated by JsonUtility.
        public string schemaVersion;
        public string image;
        public bool materialMapsDeclared;
        public string normalImage = Unspecified;
        public string emissionImage = Unspecified;
        public string specularImage = Unspecified;
        public string lutImage;
        public ImageSize size;
        public float ppu;
        public Vector2 pivot;
        public Frame[] frames;
        public Tag[] tags;

        [Serializable]
        public struct ImageSize
        {
            public int w, h;
            public Vector2 Value => new Vector2(w, h);
        }

        [Serializable]
        public struct Bounds
        {
            public float x, y, w, h;
            public Rect Value => new Rect(x, y, w, h);
        }

        // A reference type lets JsonUtility distinguish an absent pivot from the valid corner (0, 0).
        [Serializable]
        public sealed class FramePivot
        {
            public float x, y;
            public Vector2 Value => new Vector2(x, y);
        }

        [Serializable]
        public struct Borders
        {
            public float left, bottom, right, top;
            public Vector4 Value => new Vector4(left, bottom, right, top);
        }

        [Serializable]
        public sealed class Frame
        {
            public string name;
            public int sourceFrameIndex;
            public Bounds rect;
            public ImageSize sourceSize;
            public Bounds spriteSourceSize;
            public FramePivot pivot;
            public Vector2 pivotOffset;
            public Borders slice9;
            public int durationMs;
            public Box[] hitboxes;
            public Socket[] sockets;
            public FrameEvent[] events;
        }

        [Serializable]
        public sealed class Tag
        {
            public string name;
            public bool loop;
            public int[] frameIndices;
        }

        [Serializable]
        public struct Box
        {
            public string id, name, kind;
            public Bounds rect;
        }

        [Serializable]
        public struct Socket
        {
            public string id, name;
            public float x, y, angle;
        }

        [Serializable]
        public struct FrameEvent
        {
            public string name, payload;
        }
        #pragma warning restore CS0649

        internal Vector2 GetSlicePivot(Frame frame, out Vector2 offset)
        {
            offset = frame.pivotOffset;
            if (frame.pivot != null)
                return frame.pivot.Value;
            if (!HasSourceRect(frame))
                return pivot;

            Vector2 requested = Vector2.Scale(pivot, frame.sourceSize.Value) - frame.spriteSourceSize.Value.position;
            var size = frame.rect.Value.size;
            var clamped = new Vector2(Mathf.Clamp(requested.x, 0f, size.x), Mathf.Clamp(requested.y, 0f, size.y));
            offset = clamped - requested;
            return new Vector2(clamped.x / size.x, clamped.y / size.y);
        }

        internal Vector2 GetSourcePivot(Frame frame)
        {
            if (frame.pivot == null)
                return pivot;

            // The exporter stores a clamped crop pivot plus the signed pixel delta to the authored origin.
            Vector2 position = frame.spriteSourceSize.Value.position +
                Vector2.Scale(frame.pivot.Value, frame.rect.Value.size) - frame.pivotOffset;
            return new Vector2(position.x / frame.sourceSize.w, position.y / frame.sourceSize.h);
        }

        private static bool HasSourceRect(Frame frame) => frame.spriteSourceSize.w > 0f && frame.spriteSourceSize.h > 0f;

        internal bool UsesMaterial(string stem, string suffix)
        {
            string file = suffix == "_n" ? normalImage : suffix == "_e" ? emissionImage : specularImage;
            // Only older manifests that omit this property may discover companions by suffix.
            if (!materialMapsDeclared && file == Unspecified)
                return true;
            return string.Equals(file, Path.GetFileName(stem) + suffix + ".png", StringComparison.OrdinalIgnoreCase);
        }

        internal void Populate(PixelPenSpriteData data, TextAsset source, PaperDollManifest paperDoll = default,
            IReadOnlyDictionary<string, Sprite> partSprites = null)
        {
            var convertedFrames = frames.Select(frame => new PixelPenSpriteData.Frame
            {
                sourceFrameIndex = frame.sourceFrameIndex,
                durationMs = frame.durationMs,
                sprite = partSprites == null ? null : partSprites[frame.name],
                spriteOffset = frame.pivotOffset / ppu,
                sourceSize = frame.sourceSize.Value,
                sourcePivot = GetSourcePivot(frame),
                hasSourcePivot = true,
                hitboxes = (frame.hitboxes ?? Array.Empty<PixelPenManifest.Box>()).Select(box => new PixelPenSpriteData.Hitbox
                {
                    id = box.id, name = box.name, kind = box.kind, rect = box.rect.Value
                }).ToArray(),
                events = (frame.events ?? Array.Empty<FrameEvent>()).Select(item => new PixelPenSpriteData.FrameEvent
                {
                    name = item.name, payload = item.payload ?? ""
                }).ToArray(),
                sockets = (frame.sockets ?? Array.Empty<PixelPenManifest.Socket>()).Select(socket => new PixelPenSpriteData.Socket
                {
                    id = socket.id, name = socket.name, position = new Vector2(socket.x, socket.y), angle = socket.angle
                }).ToArray()
            }).ToArray();
            var convertedTags = tags.Select(tag => new PixelPenSpriteData.Tag
            {
                name = tag.name, frameIndices = tag.frameIndices, loop = tag.loop
            }).ToArray();
            data.ReplaceImport(ppu, pivot, source, convertedFrames, convertedTags, paperDoll);
        }

        internal static PixelPenManifest Read(TextAsset source)
        {
            var parsed = new PixelPenManifest();
            try { JsonUtility.FromJsonOverwrite(source.text, parsed); }
            catch (ArgumentException) { return null; }
            return parsed.IsValid(null) ? parsed : null;
        }

#if UNITY_EDITOR
        internal static bool TryLoad(string stem, out PixelPenManifest manifest)
        {
            string path = stem + Extension;
            manifest = null;
            if (!File.Exists(path))
                return false;

            try
            {
                var parsed = new PixelPenManifest();
                JsonUtility.FromJsonOverwrite(File.ReadAllText(path), parsed);
                if (!parsed.IsValid(stem))
                {
                    Debug.LogWarning($"PixelPen: invalid version 1.0 sprite manifest at {path}.");
                    return false;
                }
                manifest = parsed;
                return true;
            }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException || error is ArgumentException)
            {
                Debug.LogWarning($"PixelPen: unable to read {path}: {error.Message}");
                return false;
            }
        }

#endif
        private bool IsValid(string stem)
        {
            if (schemaVersion != "1.0" || !(ppu > 0f) || float.IsInfinity(ppu) ||
                (stem != null && !string.Equals(image, Path.GetFileName(stem) + ".png", StringComparison.OrdinalIgnoreCase)) ||
                size.w <= 0 || size.w > 4096 || size.h <= 0 || size.h > 4096 ||
                frames == null || frames.Length == 0 || tags == null || tags.Length == 0)
                return false;

            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (Frame frame in frames)
            {
                if (frame == null || string.IsNullOrEmpty(frame.name) || !names.Add(frame.name) ||
                    frame.durationMs <= 0 || frame.durationMs > 10000 ||
                    frame.sourceSize.w <= 0 || frame.sourceSize.h <= 0 ||
                    frame.rect.x < 0 || frame.rect.y < 0 || !(frame.rect.w > 0) || !(frame.rect.h > 0) ||
                    !(frame.rect.x + frame.rect.w <= size.w) || !(frame.rect.y + frame.rect.h <= size.h))
                    return false;
            }

            names.Clear();
            foreach (Tag tag in tags)
            {
                if (tag == null || string.IsNullOrWhiteSpace(tag.name) || !names.Add(tag.name) ||
                    tag.frameIndices == null || tag.frameIndices.Length == 0)
                    return false;

                foreach (int index in tag.frameIndices)
                {
                    if ((uint)index >= (uint)frames.Length)
                        return false;
                }
            }
            return true;
        }
    }
}
