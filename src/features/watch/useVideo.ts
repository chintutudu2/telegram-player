"use client";

import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** Safari's prefixed video APIs (iPhone has no page fullscreen). */
type WebKitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture" | "fullscreen") => void;
};

export interface VideoState {
  /** A <video> is on screen (not a trailer, not the error screen). */
  present: boolean;
  paused: boolean;
  currentTime: number;
  duration: number;
  /** End of the buffered range around the playhead, in seconds. */
  bufferedEnd: number;
  muted: boolean;
  volume: number;
  rate: number;
  /** Intrinsic picture size (0 until known), to place subtitles on the picture. */
  videoWidth: number;
  videoHeight: number;
}

export interface SubtitleOption {
  label: string;
  language: string;
  showing: boolean;
}

const INITIAL: VideoState = {
  present: false,
  paused: true,
  currentTime: 0,
  duration: 0,
  bufferedEnd: 0,
  muted: false,
  volume: 1,
  rate: 1,
  videoWidth: 0,
  videoHeight: 0,
};

// Media events don't bubble, so the root listens in the capture phase and
// follows whichever <video> is inside (a new element per episode).
const EVENTS = [
  "loadstart", "loadedmetadata", "durationchange", "timeupdate", "progress", "play", "pause",
  "playing", "ended", "volumechange", "ratechange", "seeked", "emptied",
  // iPhone's own fullscreen player (see onEvent).
  "webkitbeginfullscreen", "webkitendfullscreen",
];

/*
 * Subtitles: the chosen track is "hidden" (the browser keeps its active cues
 * up to date) and the page draws them itself (SubtitleOverlay), so they can
 * sit above the control bar. Only iPhone's own fullscreen player, which the
 * page can't draw into, gets the browser's rendering ("showing").
 */
const isOn = (track: TextTrack) => track.mode !== "disabled";

function bufferedEnd(video: HTMLVideoElement): number {
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime + 0.5 && currentTime <= buffered.end(i)) return buffered.end(i);
  }
  return currentTime;
}

const subtitleTracks = (video: HTMLVideoElement) =>
  [...video.textTracks].filter((track) => track.kind === "subtitles" || track.kind === "captions");

/**
 * State and actions for the <video> inside `rootRef`. Speed and subtitle
 * choices carry over to the next episode.
 */
export function useVideo(rootRef: RefObject<HTMLElement | null>) {
  const [state, setState] = useState<VideoState>(INITIAL);
  /** Subtitle cues on screen right now. */
  const [cues, setCues] = useState<VTTCue[]>([]);
  const preferred = useRef<{ rate: number; subtitle: string | null }>({ rate: 1, subtitle: null });

  const getVideo = useCallback(() => (rootRef.current?.querySelector("video") ?? null) as WebKitVideo | null, [rootRef]);

  // Follows `cuechange` on every subtitle track (once per track).
  const watched = useRef(new WeakSet<TextTrack>());
  const watchCues = useCallback((video: HTMLVideoElement) => {
    for (const track of subtitleTracks(video)) {
      if (watched.current.has(track)) continue;
      watched.current.add(track);
      track.addEventListener("cuechange", () => {
        if (isOn(track)) setCues([...(track.activeCues ?? [])] as VTTCue[]);
      });
    }
  }, []);

  /** Turns `language` on (or all off) on this element, as "hidden" or "showing". */
  const applySubtitle = useCallback(
    (video: HTMLVideoElement, language: string | null, mode: "hidden" | "showing" = "hidden") => {
      watchCues(video);
      let active: VTTCue[] = [];
      for (const track of subtitleTracks(video)) {
        const on = language !== null && (track.language || track.label) === language;
        track.mode = on ? mode : "disabled";
        if (on) active = [...(track.activeCues ?? [])] as VTTCue[];
      }
      setCues(active);
    },
    [watchCues],
  );

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const read = (video: HTMLVideoElement | null) => {
      const next: VideoState = video
        ? {
            present: true,
            paused: video.paused || video.ended,
            currentTime: video.currentTime,
            duration: Number.isFinite(video.duration) ? video.duration : 0,
            bufferedEnd: bufferedEnd(video),
            muted: video.muted,
            volume: video.volume,
            rate: video.playbackRate,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
          }
        : INITIAL;
      // Skip re-renders when nothing changed (the observer below fires on any DOM change).
      setState((prev) => ((Object.keys(next) as (keyof VideoState)[]).every((k) => prev[k] === next[k]) ? prev : next));
    };

    const onEvent = (event: Event) => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement)) return;
      switch (event.type) {
        case "loadstart":
        case "emptied":
          setCues([]);
          break;
        case "loadedmetadata": {
          // A new episode: re-apply the viewer's speed and subtitle choice.
          const { rate, subtitle } = preferred.current;
          if (video.playbackRate !== rate) video.playbackRate = rate;
          applySubtitle(video, subtitle);
          break;
        }
        case "webkitbeginfullscreen":
          // Apple's player draws subtitles itself; ours can't reach it.
          applySubtitle(video, preferred.current.subtitle, "showing");
          break;
        case "webkitendfullscreen": {
          // Keep whatever was picked in Apple's player.
          const picked = subtitleTracks(video).find((track) => track.mode === "showing");
          preferred.current.subtitle = picked ? picked.language || picked.label : null;
          applySubtitle(video, preferred.current.subtitle);
          break;
        }
      }
      read(video);
    };

    for (const type of EVENTS) root.addEventListener(type, onEvent, true);
    // The <video> appears/disappears (episode change, error screen).
    const observer = new MutationObserver(() => read(getVideo()));
    observer.observe(root, { childList: true, subtree: true });
    read(getVideo());
    return () => {
      for (const type of EVENTS) root.removeEventListener(type, onEvent, true);
      observer.disconnect();
    };
  }, [rootRef, getVideo, applySubtitle]);

  const actions = {
    togglePlay() {
      const video = getVideo();
      if (!video) return;
      if (video.paused || video.ended) video.play().catch(() => {});
      else video.pause();
    },
    seekTo(seconds: number) {
      const video = getVideo();
      if (!video) return;
      const end = Number.isFinite(video.duration) ? video.duration : seconds;
      video.currentTime = Math.min(Math.max(seconds, 0), end);
      setState((s) => ({ ...s, currentTime: video.currentTime }));
    },
    skip(seconds: number) {
      const video = getVideo();
      if (video) actions.seekTo(video.currentTime + seconds);
    },
    toggleMute() {
      const video = getVideo();
      if (!video) return;
      video.muted = !video.muted;
      if (!video.muted && video.volume === 0) video.volume = 0.5;
    },
    setVolume(volume: number) {
      const video = getVideo();
      if (!video) return;
      video.volume = volume;
      video.muted = volume === 0;
    },
    setRate(rate: number) {
      preferred.current.rate = rate;
      const video = getVideo();
      if (video) video.playbackRate = rate;
    },
    subtitles(): SubtitleOption[] {
      const video = getVideo();
      return video
        ? subtitleTracks(video).map((track) => ({ label: track.label || track.language || "Subtitles", language: track.language || track.label, showing: isOn(track) }))
        : [];
    },
    /** `null` turns subtitles off. */
    showSubtitle(language: string | null) {
      preferred.current.subtitle = language;
      const video = getVideo();
      if (video) applySubtitle(video, language);
    },
    /** iPhone: the video alone goes fullscreen in Apple's player. */
    enterVideoFullscreen() {
      try {
        getVideo()?.webkitEnterFullscreen?.();
      } catch {
        // Refused before the video's metadata has loaded.
      }
    },
  };

  return { state, cues, actions };
}

/** "1:02:03" / "4:05". */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
