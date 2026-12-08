using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using UnityEngine;

[assembly: InternalsVisibleTo("PixelPen.Importer.Editor")]

namespace PixelPen
{
    public sealed class PixelPenSpriteData : ScriptableObject
    {
        [Serializable]
        public struct Hitbox
        {
            public string id;
            public string name;
            public string kind;
            public Rect rect;
        }

        [Serializable]
        public struct Socket
        {
            public string id;
            public string name;
            public Vector2 position;
            public float angle;
        }

        [Serializable]
        internal struct Frame
        {
            public Vector2 sourceSize;
            public Vector2 sourcePivot;
            public bool hasSourcePivot;
            public Hitbox[] hitboxes;
            public Socket[] sockets;
        }

        [Serializable]
        internal struct Tag
        {
            public string name;
            public int[] frameIndices;
        }

        [SerializeField] private float pixelsPerUnit;
        [SerializeField] private Vector2 pivot;
        [SerializeField] private TextAsset sourceManifest;
        [SerializeField] private Frame[] frames = Array.Empty<Frame>();
        [SerializeField] private Tag[] tags = Array.Empty<Tag>();
        [SerializeField] private PaperDollManifest paperDollManifest;

        public float PixelsPerUnit => pixelsPerUnit;
        public Vector2 Pivot => pivot;
        public TextAsset SourceManifest => sourceManifest;
        public PaperDollManifest? PaperDoll => paperDollManifest.SourceManifest != null ? paperDollManifest : (PaperDollManifest?)null;

        /// <summary>Returns the authored pivot relative to the full source frame, in bottom-left normalized coordinates.</summary>
        public Vector2 GetFramePivot(string tag, int frame)
        {
            return TryGetFrame(tag, frame, out Frame data) && data.hasSourcePivot ? data.sourcePivot : pivot;
        }

        public IReadOnlyList<Hitbox> GetHitboxes(string tag, int frame)
        {
            return TryGetFrame(tag, frame, out Frame data) ? data.hitboxes : Array.Empty<Hitbox>();
        }

        public IReadOnlyList<Socket> GetSockets(string tag, int frame)
        {
            return TryGetFrame(tag, frame, out Frame data) ? data.sockets : Array.Empty<Socket>();
        }

        public bool TryGetSocket(string tag, int frame, string name, out Vector2 pos, out float angle)
        {
            if (name != null && TryGetFrame(tag, frame, out Frame data))
            {
                foreach (Socket socket in data.sockets)
                {
                    if (string.Equals(socket.name, name, StringComparison.Ordinal))
                    {
                        pos = socket.position;
                        angle = socket.angle;
                        return true;
                    }
                }
            }

            pos = default;
            angle = 0f;
            return false;
        }

        public bool TryGetSourceSize(string tag, int frame, out Vector2 size)
        {
            if (TryGetFrame(tag, frame, out Frame data))
            {
                size = data.sourceSize;
                return true;
            }

            size = default;
            return false;
        }

        private bool TryGetFrame(string tag, int frame, out Frame data)
        {
            foreach (Tag clip in tags)
            {
                if (string.Equals(clip.name, tag, StringComparison.Ordinal))
                {
                    if ((uint)frame < (uint)clip.frameIndices.Length)
                    {
                        data = frames[clip.frameIndices[frame]];
                        return true;
                    }
                    break;
                }
            }

            data = default;
            return false;
        }

        internal void ReplaceImport(float ppu, Vector2 sourcePivot, TextAsset manifest, Frame[] newFrames, Tag[] newTags,
            PaperDollManifest paperDoll = default)
        {
            pixelsPerUnit = ppu;
            pivot = sourcePivot;
            sourceManifest = manifest;
            frames = newFrames;
            tags = newTags;
            paperDollManifest = paperDoll;
        }
    }
}
