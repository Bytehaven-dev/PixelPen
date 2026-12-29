using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Scripting;

// The generated prefab deliberately has no compile-time package reference.
[assembly: AlwaysLinkAssembly]

namespace PixelPen
{
    /// <summary>Optional gameplay bindings for a standalone PixelPen prefab.
    /// The prefab remains the only animation clock and owns the material.</summary>
    [Preserve, DisallowMultipleComponent, AddComponentMenu("")]
    public sealed class PixelPenMetadataPlayer : MonoBehaviour
    {
        public event Action<string, string> FrameEvent;
        public PixelPenSpriteData Data { get; private set; }
        public string CurrentTag { get; private set; }
        public int CurrentFrame { get; private set; }

        private SpriteRenderer visual;
        private readonly List<Transform> markers = new List<Transform>();
        private readonly List<BoxCollider2D> boxes = new List<BoxCollider2D>();

        // Called by the exported script only in Play mode. No reference to
        // the package is serialized in a scene, prefab or generated script.
        [Preserve]
        public static Func<string, int, bool, Vector2> BindPrefab(
            GameObject root, SpriteRenderer renderer, TextAsset manifest)
        {
            if (!manifest || !renderer || !Application.IsPlaying(root)) return null;
            var player = root.GetComponent<PixelPenMetadataPlayer>();
            if (!player || !player.Data || player.Data.SourceManifest != manifest)
            {
                var parsed = PixelPenManifest.Read(manifest);
                if (parsed == null)
                {
                    Debug.LogWarning("PixelPen: invalid frame metadata. Using the prefab's default pivot.", root);
                    return null;
                }
                if (!player) player = root.AddComponent<PixelPenMetadataPlayer>();
                if (player.Data) Destroy(player.Data);
                player.Data = ScriptableObject.CreateInstance<PixelPenSpriteData>();
                player.Data.hideFlags = HideFlags.HideAndDontSave;
                parsed.Populate(player.Data, manifest);
            }
            player.visual = renderer;
            player.RefreshBindings();
            return player.ApplyFrame;
        }

        /// <summary>Re-scan after adding marker or collider children at runtime.</summary>
        public void RefreshBindings()
        {
            markers.Clear();
            boxes.Clear();
            if (!Data || !visual) return;
            foreach (Transform child in transform)
            {
                if (child == visual.transform) continue;
                if (Data.HasSocket(child.name)) markers.Add(child);
                if (Data.HasHitbox(child.name) && child.TryGetComponent(out BoxCollider2D collider))
                    boxes.Add(collider);
            }
        }

        private Vector2 ApplyFrame(string tag, int frame, bool entered)
        {
            CurrentTag = tag;
            CurrentFrame = frame;
            if (!Data.TryGetSourceSize(tag, frame, out Vector2 size))
                return Vector2.Scale(Data.Pivot, Data.DefaultSize);
            Vector2 pivot = Vector2.Scale(Data.GetFramePivot(tag, frame), size);
            var flip = new Vector2(visual.flipX ? -1 : 1, visual.flipY ? -1 : 1);
            var sockets = Data.GetSockets(tag, frame);
            foreach (Transform marker in markers)
            {
                if (!marker) continue;
                int match = -1;
                for (int i = 0; i < sockets.Count; i++)
                {
                    if (sockets[i].id == marker.name) { match = i; break; }
                    if (match < 0 && sockets[i].name == marker.name) match = i;
                }
                if (match >= 0)
                {
                    var socket = sockets[match];
                    Vector2 p = Vector2.Scale(socket.position - pivot, flip) / Data.PixelsPerUnit;
                    marker.localPosition = new Vector3(p.x, p.y, marker.localPosition.z);
                    float a = socket.angle * flip.x * flip.y + (visual.flipX ? 180 : 0);
                    marker.localRotation = Quaternion.Euler(0, 0, a);
                }
                if (marker.gameObject.activeSelf != (match >= 0))
                    marker.gameObject.SetActive(match >= 0);
            }
            var hitboxes = Data.GetHitboxes(tag, frame);
            foreach (var box in boxes)
            {
                if (!box) continue;
                int match = -1;
                for (int i = 0; i < hitboxes.Count; i++)
                {
                    if (hitboxes[i].id == box.name) { match = i; break; }
                    if (match < 0 && hitboxes[i].name == box.name) match = i;
                }
                box.enabled = match >= 0;
                if (!box.enabled) continue;
                var rect = hitboxes[match].rect;
                Vector2 center = Vector2.Scale(rect.center - pivot, flip) / Data.PixelsPerUnit;
                box.offset = box.transform.InverseTransformPoint(transform.TransformPoint(center));
                var scale = box.transform.localScale;
                box.size = new Vector2(rect.width / Mathf.Max(Mathf.Abs(scale.x), 0.00001f),
                    rect.height / Mathf.Max(Mathf.Abs(scale.y), 0.00001f)) / Data.PixelsPerUnit;
            }
            if (entered)
            {
                var events = Data.GetEvents(tag, frame);
                for (int i = 0; i < events.Count; i++)
                    if (!string.IsNullOrWhiteSpace(events[i].name))
                        FrameEvent?.Invoke(events[i].name, events[i].payload);
            }
            return pivot;
        }

        private void OnDestroy()
        {
            if (Data) Destroy(Data);
        }
    }
}
