// PixelPen standalone sprite. The optional importer supplies gameplay data.
// MIT license (see the accompanying PixelPen shader).
using System;
using System.Reflection;
using UnityEngine;

namespace PixelPen.Generated.G__ID__
{
    [ExecuteAlways, DisallowMultipleComponent, AddComponentMenu("")]
    public sealed class __CLASS__ : MonoBehaviour
    {
        [Serializable] private struct Frame {
            public Rect rect;
            public Vector2 center;
            public int durationMs;
        }
        [Serializable] private struct Clip {
            public string tag;
            public bool loop;
            public int[] order;
        }

        [SerializeField, HideInInspector] private Texture2D atlas;
        [SerializeField, HideInInspector] private TextAsset metadata;
        [SerializeField, HideInInspector] private SpriteRenderer visual;
        [SerializeField, HideInInspector] private Frame[] frames;
        [SerializeField, HideInInspector] private Clip[] clips;
        [SerializeField, HideInInspector] private float ppu;
        [SerializeField, HideInInspector] private Vector2 pivot;
        public string initialTag;
        public bool playOnEnable = true;
        public string CurrentTag => clips[clip].tag;
        public int CurrentFrame { get; private set; }
        public bool Playing { get; private set; }

        private Sprite[] sprites;
        private Func<string, int, bool, Vector2> pose;
        private int clip;
        private double elapsed;
        private bool pendingStart;
        private bool flipX, flipY;

        private void OnEnable()
        {
            if (!atlas || !visual || frames == null || clips == null || clips.Length == 0) return;
            sprites = new Sprite[frames.Length];
            if (Application.IsPlaying(gameObject) && metadata)
            {
                // A typed delegate avoids a package reference and per-frame reflection.
                var type = Type.GetType("PixelPen.PixelPenMetadataPlayer, PixelPen.Importer");
                var bind = type?.GetMethod("BindPrefab", BindingFlags.Static | BindingFlags.Public);
                if (bind != null)
                    pose = bind.Invoke(null, new object[] { gameObject, visual, metadata }) as Func<string, int, bool, Vector2>;
            }
            SelectTag(initialTag);
            Playing = Application.IsPlaying(gameObject) && playOnEnable;
            pendingStart = Playing;
            Show(false);
        }

        private void OnDisable()
        {
            Playing = false;
            pendingStart = false;
            pose = null;
            if (sprites == null) return;
            if (visual && Array.IndexOf(sprites, visual.sprite) >= 0) visual.sprite = null;
            foreach (var s in sprites)
                if (s)
                {
                    if (Application.IsPlaying(gameObject)) Destroy(s);
                    else DestroyImmediate(s);
                }
            sprites = null;
        }

        private void SelectTag(string tag)
        {
            clip = Array.FindIndex(clips, item => item.tag == tag);
            if (clip < 0) clip = 0;
            CurrentFrame = 0;
            elapsed = 0;
        }

        public void Play(string tag)
        {
            if (sprites == null) return;
            SelectTag(tag);
            Playing = true;
            pendingStart = false;
            Show(true);
        }

        public void Pause() { Playing = false; pendingStart = false; }
        public void SetFrame(int index)
        {
            if (sprites == null || (uint)index >= (uint)clips[clip].order.Length) return;
            bool changed = CurrentFrame != index;
            CurrentFrame = index;
            elapsed = 0;
            Show(changed);
        }

        private void Update()
        {
            if (sprites == null || !visual) return;
            if (pendingStart)
            {
                pendingStart = false;
                Show(true);
            }
            if (Playing && Application.IsPlaying(gameObject))
            {
                elapsed += Time.deltaTime * 1000.0;
                while (Playing && sprites != null)
                {
                    var sequence = clips[clip];
                    int duration = frames[sequence.order[CurrentFrame]].durationMs;
                    if (duration <= 0 || elapsed < duration) break;
                    elapsed -= duration;
                    if (CurrentFrame + 1 < sequence.order.Length) CurrentFrame++;
                    else if (sequence.loop) CurrentFrame = 0;
                    else { Playing = false; break; }
                    Show(true);
                }
            }
            if (sprites != null && (flipX != visual.flipX || flipY != visual.flipY || !visual.sprite))
                Show(false);
        }

        private void Show(bool entered)
        {
            int index = clips[clip].order[CurrentFrame];
            var frame = frames[index];
            if (!sprites[index])
            {
                // FullRect preserves emission even where the diffuse texture has zero alpha.
                var sprite = Sprite.Create(atlas, frame.rect, new Vector2(.5f, .5f), ppu, 0, SpriteMeshType.FullRect);
                if (!sprite) return;
                sprite.hideFlags = HideFlags.HideAndDontSave;
                sprites[index] = sprite;
            }
            visual.sprite = sprites[index];
            flipX = visual.flipX;
            flipY = visual.flipY;
            Vector2 origin = pose == null ? pivot : pose(CurrentTag, CurrentFrame, entered);
            Vector2 p = (frame.center - origin) / ppu;
            visual.transform.localPosition = new Vector3(flipX ? -p.x : p.x, flipY ? -p.y : p.y, 0);
        }
    }
}
