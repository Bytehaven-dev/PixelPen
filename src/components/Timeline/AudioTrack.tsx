import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Trash2, Volume2, VolumeX } from "lucide-react";
import { readBinaryFile } from "../../core/bridge";
import { getLocale } from "../../core/i18n";
import { projectRelativeAssetPath, resolveProjectAssetPath } from "../../core/metadata/assetPaths";
import { decodeAudio, getFrameStartTimes, playAudioScrub, playSyncedAudio, sampleWaveformPeaks } from "../../core/motion/audioSync";
import { observePlayback } from "../../core/timeline/playback";
import type { AudioTrackRef, Frame } from "../../core/types";
import { label as uiLabel } from "../../ui";
import { InlineNumber, TimelineIcon } from "./controls";
import { ToggleChip } from "../ui/Controls";

type AudioSource = File | string;
type AudioResource = { source: AudioSource; audio?: AudioBuffer; error?: string };
const files = new WeakMap<File, Promise<AudioBuffer>>();
const paths = new Map<string, Promise<AudioBuffer>>();
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function loadAudio(source: AudioSource): Promise<AudioBuffer> {
  const existing = typeof source === "string" ? paths.get(source) : files.get(source);
  if (existing) return existing;
  const request = (typeof source === "string" ? readBinaryFile(source) : source.arrayBuffer()).then(decodeAudio);
  if (typeof source === "string") {
    paths.set(source, request);
    if (paths.size > 3) paths.delete(paths.keys().next().value!);
  } else files.set(source, request);
  void request.catch(() => {
    if (typeof source === "string" && paths.get(source) === request) paths.delete(source);
    else if (typeof source !== "string") files.delete(source);
  });
  return request;
}

export function useDecodedAudio(source: AudioSource | undefined): AudioResource | undefined {
  const [resource, setResource] = useState<AudioResource>();
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    void loadAudio(source).then((audio) => {
      if (!cancelled) setResource({ source, audio });
    }).catch((error) => {
      if (!cancelled) setResource({ source, error: errorText(error) });
    });
    return () => { cancelled = true; };
  }, [source]);
  return resource?.source === source ? resource : undefined;
}

export function usePreviewAudioContext() {
  const audio = useRef<AudioContext | null>(null);
  useEffect(() => () => {
    const context = audio.current;
    audio.current = null;
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }, []);
  return useCallback(() => audio.current ??= new AudioContext({ latencyHint: "interactive" }), []);
}

export type AudioTrackProps = {
  expanded: boolean;
  frames: readonly Frame[];
  frameIndex: number;
  playing: boolean;
  track?: AudioTrackRef;
  projectPath?: string | null;
  gutter: number;
  column: number;
  viewport: { left: number; width: number };
  onTrackChange(track: AudioTrackRef | undefined): void;
  onSelect(frameIndex: number): void;
};

export function AudioTrack(props: AudioTrackProps) {
  const { frames, frameIndex, playing, gutter, column, viewport, projectPath } = props;
  const locale = getLocale();
  const [local, setLocal] = useState<{ track: AudioTrackRef; source: AudioSource }>();
  const [scrub, setScrub] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const context = usePreviewAudioContext();
  const filePicker = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const alive = useRef(false);
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; }, [props]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const track = local?.track ?? props.track;
  const source = local?.source ?? (track ? resolveProjectAssetPath(track.path, projectPath) : undefined);
  const resource = useDecodedAudio(source);
  const audio = resource?.audio;
  const starts = useMemo(() => getFrameStartTimes(frames), [frames]);
  const offset = track?.offsetMs ?? 0;
  const waveform = useMemo(() => audio ? sampleWaveformPeaks(audio, frames, offset) : [], [audio, frames, offset]);
  const previousFrame = useRef(frameIndex);

  useEffect(() => {
    if (!audio || track?.muted) return;
    function unlock() {
      try {
        const player = context();
        if (player.state !== "running") void player.resume().catch(() => {});
      } catch (cause) { setError(errorText(cause)); }
    }
    window.addEventListener("pointerdown", unlock, { capture: true, once: true });
    window.addEventListener("keydown", unlock, { capture: true, once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    };
  }, [audio, context, track?.muted]);

  useEffect(() => {
    if (!audio || !track || track.muted) return;
    let stop: (() => void) | undefined;
    const unsubscribe = observePlayback(frames, (session) => {
      stop?.();
      stop = undefined;
      if (!session) return;
      try { stop = playSyncedAudio(context(), audio, frames, session, track, (cause) => setError(errorText(cause))); }
      catch (cause) { setError(errorText(cause)); }
    });
    return () => { unsubscribe(); stop?.(); };
  }, [audio, context, frames, track]);

  useEffect(() => {
    const changed = previousFrame.current !== frameIndex;
    previousFrame.current = frameIndex;
    if (!changed || playing || !scrub || !audio || !track || track.muted) return;
    try { return playAudioScrub(context(), audio, starts[frameIndex], track, (cause) => setError(errorText(cause))); }
    catch (cause) { setError(errorText(cause)); }
  }, [audio, context, frameIndex, playing, scrub, starts, track]);

  useLayoutEffect(() => {
    const node = canvas.current;
    const painter = node?.getContext("2d");
    if (!node || !painter) return;
    const width = node.width, height = node.height;
    const styles = getComputedStyle(node);
    painter.clearRect(0, 0, width, height);
    painter.fillStyle = styles.getPropertyValue("--rule");
    painter.fillRect(gutter, height / 2, Math.max(0, width - gutter), 1);
    const first = Math.max(0, Math.floor(viewport.left / column));
    const last = Math.min(frames.length, Math.ceil((viewport.left + width - gutter) / column));
    for (let index = first; index < last; index++) {
      const x = gutter + index * column - viewport.left;
      const current = index === frameIndex;
      if (current) {
        painter.fillStyle = "rgba(205, 239, 155, .10)";
        painter.fillRect(x, 0, column, height);
      }
      painter.fillStyle = styles.getPropertyValue("--rule");
      painter.fillRect(x, 0, 1, height);
      const peaks = waveform[index]?.peaks;
      if (!peaks) continue;
      painter.fillStyle = styles.getPropertyValue(current ? "--accent" : "--muted");
      const stride = column / peaks.length;
      peaks.forEach((peak, bin) => {
        if (!peak) return;
        const amplitude = Math.max(1, Math.round(peak * (height / 2 - 3) / 255));
        painter.fillRect(Math.round(x + bin * stride + 1), height / 2 - amplitude, Math.max(1, Math.floor(stride) - 2), amplitude * 2);
      });
    }
    if (gutter) {
      painter.fillStyle = styles.getPropertyValue("--panel");
      painter.fillRect(0, 0, gutter - 1, height);
      painter.fillStyle = styles.getPropertyValue("--muted");
      painter.font = "11px " + styles.getPropertyValue("--mono");
      painter.fillText(locale === "en-US" ? "Audio" : "音频", 6, 18);
    }
  }, [props.expanded, column, frameIndex, frames.length, gutter, locale, viewport, waveform]);

  function replace(next: AudioTrackRef) {
    if (local) setLocal({ ...local, track: next });
    else props.onTrackChange(next);
  }

  async function choose(picked?: File) {
    if (loading) return;
    if (!picked && (!projectPath || !isTauri())) {
      filePicker.current?.click();
      return;
    }
    setLoading(true);
    setError("");
    try {
      const path = picked ?? await open({ multiple: false, filters: [{ name: uiLabel("音频", "Audio"), extensions: ["wav", "ogg", "mp3"] }] });
      if (!path || Array.isArray(path) || !alive.current) return;
      const chosen = typeof path === "string" ? resolveProjectAssetPath(path) : path;
      await loadAudio(chosen);
      if (!alive.current) return;
      const currentProjectPath = latest.current.projectPath;
      const relative = typeof chosen === "string" && currentProjectPath
        ? projectRelativeAssetPath(currentProjectPath, chosen) : undefined;
      const next = { path: relative ?? (typeof chosen === "string" ? chosen : chosen.name), offsetMs: 0, volume: 1, muted: false };
      if (relative) {
        setLocal(undefined);
        latest.current.onTrackChange(next);
      } else setLocal({ track: next, source: chosen });
    } catch (cause) {
      if (alive.current) setError(uiLabel("无法打开音频 · ", "Unable to open audio · ") + errorText(cause));
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  if (!props.expanded) return null;
  return <div className="pp-timeline-audio" aria-label={uiLabel("时间轴音频参考轨", "Timeline reference audio track")}>
    <div className="pp-timeline-audio-controls">
      <input type="file" hidden ref={filePicker} accept=".wav,.ogg,.mp3,audio/wav,audio/ogg,audio/mpeg" onChange={(event) => {
        const picked = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (picked) void choose(picked);
      }} />
      <TimelineIcon title={uiLabel("打开本地音频", "Open local audio")} disabled={loading} action={() => void choose()}><FolderOpen /></TimelineIcon>
      {track && <>
        <TimelineIcon title={track.muted ? uiLabel("取消音轨静音", "Unmute audio track") : uiLabel("音轨静音", "Mute audio track")} action={() => replace({ ...track, muted: !track.muted })}>
          {track.muted ? <VolumeX /> : <Volume2 />}
        </TimelineIcon>
        <InlineNumber label={uiLabel("音轨偏移（毫秒）", "Audio offset (ms)")} value={track.offsetMs} suffix="ms" min={-Number.MAX_SAFE_INTEGER} max={Number.MAX_SAFE_INTEGER}
          onCommit={(offsetMs) => replace({ ...track, offsetMs })} />
        <InlineNumber label={uiLabel("音轨音量（百分比）", "Audio volume (%)")} value={Math.round(track.volume * 100)} suffix="%" min={0} max={100}
          onCommit={(volume) => replace({ ...track, volume: volume / 100 })} />
        <ToggleChip
          checked={scrub}
          onChange={setScrub}
          label={uiLabel("切帧试听", "Scrub audio")}
          icon={<Volume2 size={12} />}
        />
        <span className="pp-timeline-audio-name" title={track.path}>{track.path.split(/[\\/]/).at(-1)}{local && uiLabel(" · 临时", " · Temp")}</span>
        <TimelineIcon title={uiLabel("移除音轨", "Remove audio track")} action={() => {
          setLocal(undefined);
          setError("");
          if (props.track) props.onTrackChange(undefined);
        }}><Trash2 /></TimelineIcon>
      </>}
      {loading && <span role="status">{uiLabel("正在解码…", "Decoding…")}</span>}
      {(error || resource?.error) && <span role="alert" title={error || resource?.error}>{error || resource?.error}</span>}
    </div>
    <canvas ref={canvas} className="pp-timeline-audio-waveform" height={28} width={Math.max(1, Math.round(viewport.width))}
      role="img" aria-label={uiLabel("按帧时长对齐的音频波形", "Audio waveform aligned to frame durations")} onClick={(event) => {
        const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
        const index = Math.floor((x + viewport.left - gutter) / column);
        if (x >= gutter && index >= 0 && index < frames.length) props.onSelect(index);
      }} />
  </div>;
}
