"use client";

import { type RefObject, useEffect } from "react";
import { MIN_SAVED_SECONDS } from "@/services/progress/progress.logic";
import { progressStore } from "@/services/progress/progress.store";
import type { MediaDetails } from "@/types/media";
import type { PlayPosition } from "@/types/progress";

/** While playing, save this often (on top of pause, end and leaving). */
const SAVE_EVERY_MS = 30_000;

interface ProgressRecorderProps {
  /** Holds the player's <video> (a new element per episode). */
  rootRef: RefObject<HTMLElement | null>;
  media: MediaDetails;
  /** The episode playing; null for a movie. Re-key the recorder per episode. */
  episodeId: string | null;
}

/**
 * Saves where the viewer is in one movie or episode: every 30 s of playback,
 * on pause and at the end, and when leaving: another episode (this recorder
 * unmounts), another page (hidden pages run effect cleanups), or the tab
 * closing or going to the background. Renders nothing.
 */
export function ProgressRecorder({ rootRef, media, episodeId }: ProgressRecorderProps) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    // Last spot seen; leaving may happen after the <video> is already gone.
    let last: PlayPosition | null = null;
    let savedPosition = -1;
    let savedAt = Date.now();

    const save = () => {
      if (!last || last.position < MIN_SAVED_SECONDS || Math.abs(last.position - savedPosition) < 1) return;
      savedPosition = last.position;
      savedAt = Date.now();
      progressStore.record(media, { mediaId: media.id, episodeId, ...last, updatedAt: savedAt });
    };

    // Media events don't bubble: listen in the capture phase.
    const onVideoEvent = (event: Event) => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement) || !Number.isFinite(video.duration) || video.duration <= 0) return;
      last = { position: event.type === "ended" ? video.duration : video.currentTime, duration: video.duration };
      if (event.type !== "timeupdate") save();
      else if (!video.paused && Date.now() - savedAt >= SAVE_EVERY_MS) save();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };

    const events = ["timeupdate", "pause", "ended"];
    for (const type of events) root.addEventListener(type, onVideoEvent, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", save);
    return () => {
      for (const type of events) root.removeEventListener(type, onVideoEvent, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [rootRef, media, episodeId]);

  return null;
}
