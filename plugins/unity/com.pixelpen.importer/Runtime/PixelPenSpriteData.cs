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
        public struct FrameEvent
        {
            public string name, payload;
        }

        [Serializable]
        internal struct Frame
        {
            public int sourceFrameIndex, durationMs;
            public Sprite sprite;
            public Vector2 spriteOffset;
            public Vector2 sourceSize;
            public Vector2 sourcePivot;
            public bool hasSourcePivot;
            public Hitbox[] hitboxes;
            public Socket[] sockets;
            public FrameEvent[] events;
        }

        [Serializable]
        internal struct Tag
        {
            public string name;
            public bool loop;
            public int[] frameIndices;
        }

        [SerializeField] private float pixelsPerUnit;
        [SerializeField] private Vector2 pivot;
        [SerializeField] private TextAsset sourceManifest;
        [SerializeField] private Frame[] frames = Array.Empty<Frame>();
        [SerializeField] private Tag[] tags = Array.Empty<Tag>();
        [SerializeField] private PaperDollManifest paperDollManifest;

        public float PixelsPerUnit => pixelsPerUnit;
        internal Vector2 DefaultSize => frames.Length > 0 ? frames[0].sourceSize : Vector2.zero;
        internal bool HasSocket(string key)
        {
            foreach (Frame frame in frames)
                foreach (Socket socket in frame.sockets)
                    if (socket.id == key || socket.name == key) return true;
            return false;
        }

        internal bool HasHitbox(string key)
        {
            foreach (Frame frame in frames)
                foreach (Hitbox box in frame.hitboxes)
                    if (box.id == key || box.name == key) return true;
            return false;
        }

        public Vector2 Pivot => pivot;
        public TextAsset SourceManifest => sourceManifest;
        public PaperDollManifest? PaperDoll => paperDollManifest.SourceManifest != null ? paperDollManifest : (PaperDollManifest?)null;

        /// <summary>Map a playback position (including repeated, reverse and ping-pong
        /// frames) back to its zero-based frame in the authored project.</summary>
        public bool TryGetSourceFrameIndex(string tag, int frame, out int index)
        {
            bool found = TryGetFrame(tag, frame, out var data);
            index = found ? data.sourceFrameIndex : -1;
            return found;
        }

        internal IReadOnlyList<Tag> Tags => tags;
        internal IReadOnlyList<Frame> Frames => frames;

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

        public IReadOnlyList<FrameEvent> GetEvents(string tag, int frame)
        {
            return TryGetFrame(tag, frame, out Frame data) && data.events != null ? data.events : Array.Empty<FrameEvent>();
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
