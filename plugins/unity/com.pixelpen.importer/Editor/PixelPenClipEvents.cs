using System;
using System.Collections.Generic;
using System.Linq;
using UnityEditor;
using UnityEngine;

namespace PixelPen.Editor
{
    // Populate replaces both arrays. Holding their previous values until this
    // import finishes also gives old projects a baseline without a new asset.
    internal sealed class PixelPenClipEvents
    {
        private const string Menu = "Assets/PixelPen/Use Manifest Events";
        private readonly IReadOnlyList<PixelPenSpriteData.Frame> frames;
        private readonly Dictionary<string, int[]> tags = new Dictionary<string, int[]>(StringComparer.Ordinal);

        internal PixelPenClipEvents(PixelPenSpriteData data)
        {
            if (data == null || data.Tags == null)
                return;
            frames = data.Frames;
            foreach (var tag in data.Tags)
                if (!string.IsNullOrEmpty(tag.name))
                    tags[tag.name] = tag.frameIndices;
        }

        private static string Text(string zh, string en) =>
            Application.systemLanguage == SystemLanguage.ChineseSimplified ||
            Application.systemLanguage == SystemLanguage.ChineseTraditional ||
            Application.systemLanguage == SystemLanguage.Chinese ? zh : en;

        private static void Append(List<AnimationEvent> result, int ms, string name, string payload)
        {
            if (!string.IsNullOrWhiteSpace(name))
                result.Add(new AnimationEvent { time = ms / PixelPenAssetPostprocessor.MillisecondSampleRate,
                    functionName = name, stringParameter = payload ?? "" });
        }

        private static AnimationEvent[] Generate(PixelPenManifest manifest, PixelPenManifest.Tag tag)
        {
            var result = new List<AnimationEvent>();
            int ms = 0;
            foreach (int index in tag.frameIndices)
            {
                var frame = manifest.frames[index];
                foreach (var item in frame.events ?? Array.Empty<PixelPenManifest.FrameEvent>())
                    Append(result, ms, item.name, item.payload);
                ms += frame.durationMs;
            }
            return result.ToArray();
        }

        private AnimationEvent[] Previous(PixelPenManifest manifest, PixelPenManifest.Tag tag, out bool retimed)
        {
            retimed = false;
            if (frames == null || !tags.TryGetValue(tag.name, out int[] indices) || indices == null || indices.Length == 0)
                return null;
            var result = new List<AnimationEvent>();
            int ms = 0;
            retimed = indices.Length != tag.frameIndices.Length;
            for (int i = 0; i < indices.Length; ++i)
            {
                if ((uint)indices[i] >= (uint)frames.Count)
                    return null;
                var frame = frames[indices[i]];
                if (!retimed)
                {
                    var next = manifest.frames[tag.frameIndices[i]];
                    retimed = next.durationMs != frame.durationMs || next.sourceFrameIndex != frame.sourceFrameIndex;
                }
                foreach (var item in frame.events ?? Array.Empty<PixelPenSpriteData.FrameEvent>())
                    Append(result, ms, item.name, item.payload);
                ms += frame.durationMs;
            }
            return result.ToArray();
        }

        private static bool Matches(AnimationEvent[] current, AnimationEvent[] generated)
        {
            if (generated == null || current.Length != generated.Length)
                return false;
            for (int i = 0; i < current.Length; ++i)
            {
                var a = current[i];
                var b = generated[i];
                if (a.time != b.time || a.functionName != b.functionName || (a.stringParameter ?? "") != b.stringParameter ||
                    a.intParameter != b.intParameter || a.floatParameter != b.floatParameter ||
                    a.objectReferenceParameter != b.objectReferenceParameter || a.messageOptions != b.messageOptions)
                    return false;
            }
            return true;
        }

        internal void Update(AnimationClip clip, bool create, PixelPenManifest manifest, PixelPenManifest.Tag tag)
        {
            var incoming = Generate(manifest, tag);
            if (!create)
            {
                var current = AnimationUtility.GetAnimationEvents(clip);
                if (Matches(current, incoming))
                    return;
                var baseline = Previous(manifest, tag, out bool retimed);
                // Treat the entire track as one edit. Merging individual calls
                // can restore a deleted event or fire the same attack twice.
                if (!Matches(current, baseline))
                {
                    if (retimed || !Matches(incoming, baseline))
                    {
                        var message = Text("已保留 Unity 事件，请核对触发时间。要改用清单，请选中片段并执行",
                            "Kept Unity events. Check their timing. To replace them, select the clip and choose");
                        Debug.LogWarning($"PixelPen · {AssetDatabase.GetAssetPath(clip)} · {message} {Menu}", clip);
                    }
                    return;
                }
            }
            AnimationUtility.SetAnimationEvents(clip, incoming);
        }

        [MenuItem(Menu, true)]
        private static bool CanRestore() =>
            Selection.objects.Length == 1 && Selection.activeObject is AnimationClip clip &&
            AssetDatabase.IsMainAsset(clip) && AssetDatabase.GetLabels(clip).Any(IsOwner);

        private static bool IsOwner(string label) =>
            label.StartsWith("PixelPen-", StringComparison.Ordinal) && label.Length == "PixelPen-".Length + 32;

        private static AnimationEvent[] ManifestEvents(AnimationClip clip)
        {
            // A copied clip can retain its source label. Check the exact
            // generated path as well before offering to replace its events.
            string path = AssetDatabase.GetAssetPath(clip);
            foreach (string label in AssetDatabase.GetLabels(clip).Where(IsOwner))
            {
                string png = AssetDatabase.GUIDToAssetPath(label.Substring("PixelPen-".Length));
                if (string.IsNullOrEmpty(png) || !png.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
                    continue;
                string stem = png.Substring(0, png.Length - 4);
                if (!PixelPenManifest.TryLoad(stem, out var manifest))
                    continue;
                foreach (var tag in manifest.tags)
                    if (path == $"{stem}_{PixelPenAssetPostprocessor.FileTag(tag.name)}.anim")
                        return Generate(manifest, tag);
            }
            return null;
        }

        [MenuItem(Menu)]
        private static void Restore()
        {
            if (!CanRestore())
                return;
            var clip = (AnimationClip)Selection.activeObject;
            var events = ManifestEvents(clip);
            if (events == null)
            {
                Debug.LogWarning(Text("PixelPen 找不到此片段对应的清单和标签。",
                    "PixelPen could not match this clip to a manifest and tag."), clip);
                return;
            }
            if (!EditorUtility.DisplayDialog("PixelPen", Text(
                $"用清单中的 {events.Length} 个事件替换 {clip.name} 的全部事件？",
                $"Replace all events in {clip.name} with {events.Length} events from the manifest?"),
                Text("替换事件", "Replace events"), Text("取消", "Cancel")))
                return;
            Replace(clip, events);
        }

        private static void Replace(AnimationClip clip, AnimationEvent[] events)
        {
            Undo.RegisterCompleteObjectUndo(clip, "PixelPen · Use Manifest Events");
            AnimationUtility.SetAnimationEvents(clip, events);
            EditorUtility.SetDirty(clip);
            AssetDatabase.SaveAssetIfDirty(clip);
        }
    }
}
