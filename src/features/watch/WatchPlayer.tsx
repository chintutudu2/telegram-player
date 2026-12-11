"use client";

import { ArrowLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { type MouseEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTitleProgress } from "@/hooks/useWatchProgress";
import { newerProgress, pickStart, startPosition } from "@/services/progress/progress.logic";
import { progressStore } from "@/services/progress/progress.store";
import type { MediaDetails, MediaEpisode } from "@/types/media";
import type { WatchProgress } from "@/types/progress";
import { cn } from "@/utils/cn";
import { enterFullscreen, exitFullscreen } from "@/utils/fullscreen";
import { EpisodeDrawer, episodeLabel } from "./EpisodeDrawer";
import { MediaPlayer } from "./MediaPlayer";
import { type OpenMenu, PLAYER_UI, PlayerControls } from "./PlayerControls";
import { ProgressRecorder } from "./ProgressRecorder";
import { SubtitleOverlay } from "./SubtitleOverlay";
import { useVideo } from "./useVideo";

const IDLE_MS = 3000;

function subscribeFullscreen(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

const subscribeNever = () => () => {};

/** Server render and hydration assume no fullscreen; the client corrects it. */
function useFullscreen() {
  const active = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenElement !== null,
    () => false,
  );
  const supported = useSyncExternalStore(
    subscribeFullscreen,
    () => document.fullscreenEnabled,
    () => false,
  );
  // iPhone has no page fullscreen, only the video's own (Apple's player).
  const videoOnly = useSyncExternalStore(
    subscribeNever,
    () => "webkitEnterFullscreen" in HTMLVideoElement.prototype,
    () => false,
  );
  return { active, supported, videoOnly };
}

/** True after `delay` ms without activity; `wake` resets it, `hide` ends it now. */
function useIdle(delay: number) {
  const [idle, setIdle] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setIdle(true), delay);
  }, [delay]);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setIdle(true);
  }, []);

  useEffect(() => {
    timer.current = setTimeout(() => setIdle(true), delay);
    return () => clearTimeout(timer.current);
  }, [delay]);

  return { idle, wake, hide };
}

/** Keys typed into these mean something else. */
const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

interface WatchPlayerProps {
  media: MediaDetails;
  /** From `?episode=`; falls back to where the viewer left off, then the first episode. */
  initialEpisodeId?: string;
  /** The viewer's saved progress in this title, read by the server render. */
  savedProgress: WatchProgress | null;
  /** Where "back" goes when there's no in-app history (e.g. a shared link). */
  backHref: string;
}

/**
 * Full-screen player: the video fills the frame, with Back at the top and a
 * control bar at the bottom (see PlayerControls), plus a right-hand episode
 * drawer for series. The browser's own video controls are off.
 *
 * Episodes switch on the client and the URL is updated in place, so there is
 * no server round trip and Back still leaves the player.
 *
 * It opens where the viewer left off (episode and spot) and saves progress
 * as it plays (ProgressRecorder), for Continue Watching.
 */
export function WatchPlayer(props: WatchPlayerProps) {
  // Every Play (a push navigation) gets a fresh player, which opens at the
  // latest saved spot, even one saved on another device since. A kept-alive
  // page would carry on from its own, possibly stale, spot. Browser
  // back/forward still restores the kept-alive player as it was.
  const { bfcacheId } = useRouter();
  return <Player key={bfcacheId} {...props} />;
}

function Player({ media, initialEpisodeId, savedProgress, backHref }: WatchPlayerProps) {
  const router = useRouter();
  const rootRef = useRef<HTMLDivElement>(null);
  const episodes = media.episodeList ?? [];

  // This tab's copy can be newer than the server's (a save still in flight).
  const progress = newerProgress(useTitleProgress(media.id), savedProgress);
  useEffect(() => progressStore.seed(media, savedProgress), [media, savedProgress]);

  // What's playing, and the spot it started from.
  const [playing, setPlaying] = useState(() => {
    const start = pickStart(media, progress, initialEpisodeId);
    return { id: start.episodeId, startAt: start.position };
  });
  const currentId = playing.id;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menu, setMenu] = useState<OpenMenu>(null);
  const { idle, wake, hide } = useIdle(IDLE_MS);
  const fullscreen = useFullscreen();
  const video = useVideo(rootRef);

  const index = episodes.findIndex((e) => e.id === currentId);
  const current = index >= 0 ? episodes[index] : undefined;
  const next = current ? episodes[index + 1] : undefined;
  const playable: MediaDetails = current
    ? { ...media, streamUrl: current.streamUrl, subtitles: current.subtitles }
    : media;

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  const selectEpisode = (episode: MediaEpisode) => {
    setDrawerOpen(false);
    if (episode.id === currentId) return;
    // Picks up where this episode was left, if it was started and not finished.
    setPlaying({ id: episode.id, startAt: startPosition(progress?.episodes?.[episode.id]) });
    const url = new URL(window.location.href);
    url.searchParams.set("episode", episode.id);
    window.history.replaceState(null, "", url);
  };

  // Guards against leaving twice (Back exits fullscreen, which fires the
  // fullscreen listener below as well).
  const leavingRef = useRef(false);
  const goBack = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    exitFullscreen();
    if (window.history.length > 1) router.back();
    else router.push(backHref);
  }, [router, backHref]);

  // Our exit-fullscreen button stays in the player; Esc or the browser's own
  // UI leaving fullscreen leaves it (see below).
  const stayRef = useRef(false);
  const toggleFullscreen = () => {
    if (fullscreen.supported) {
      if (document.fullscreenElement) {
        stayRef.current = true;
        exitFullscreen();
      } else enterFullscreen();
    } else video.actions.enterVideoFullscreen();
  };

  const overlayOpenRef = useRef(false);
  useEffect(() => {
    overlayOpenRef.current = drawerOpen || menu !== null;
  }, [drawerOpen, menu]);

  // Netflix-style exits: leaving fullscreen (Esc, the browser's own UI) leaves
  // the player, and so does Esc when not fullscreen (unless it closes the
  // drawer or a menu). Effects re-run when a hidden page is shown again,
  // which resets the state from the last visit.
  useEffect(() => {
    leavingRef.current = false;
    let wasFullscreen = document.fullscreenElement !== null;
    const onFullscreenChange = () => {
      const isFullscreen = document.fullscreenElement !== null;
      if (wasFullscreen && !isFullscreen && !stayRef.current) goBack();
      stayRef.current = false;
      wasFullscreen = isFullscreen;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.fullscreenElement) return;
      if (!overlayOpenRef.current) goBack();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [goBack]);

  // Keyboard shortcuts: Space/K play-pause, ←/→ 10 s, F fullscreen, M mute.
  const shortcutsRef = useRef<(event: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    shortcutsRef.current = (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (!video.state.present || overlayOpenRef.current) return;
      const onButton = event.target instanceof HTMLButtonElement; // Space/Enter press it instead
      const run: Record<string, () => void> = {
        ...(!onButton && { " ": video.actions.togglePlay }),
        k: video.actions.togglePlay,
        ArrowLeft: () => video.actions.skip(-10),
        ArrowRight: () => video.actions.skip(10),
        f: toggleFullscreen,
        m: video.actions.toggleMute,
      };
      const action = run[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      if (!action) return;
      event.preventDefault();
      action();
      wake();
    };
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => shortcutsRef.current(event);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Controls stay up while paused or loading, and over a trailer or the error
  // screen (no <video>); they only auto-hide during playback.
  const showChrome = drawerOpen || menu !== null || !idle || !video.state.present || video.state.paused;

  // Mouse: moving shows the controls, clicking the picture plays/pauses.
  // Touch: tapping the picture shows/hides the controls.
  const pointerTypeRef = useRef("mouse");
  const ignoreClickRef = useRef(false);
  const onPointerDown = (event: { pointerType: string; target: EventTarget }) => {
    pointerTypeRef.current = event.pointerType;
    // A tap that closes the drawer or a menu shouldn't also toggle anything.
    ignoreClickRef.current = overlayOpenRef.current;
    const onControls = event.target instanceof Element && event.target.closest("[data-player-ui]");
    if (event.pointerType !== "touch" || onControls) wake();
  };
  const onClick = (event: MouseEvent) => {
    const onUi = event.target instanceof Element && event.target.closest("[data-player-ui], button, a, input, aside");
    if (onUi || ignoreClickRef.current || !video.state.present) return;
    if (pointerTypeRef.current === "touch") {
      if (showChrome && !video.state.paused) hide();
      else wake();
    } else {
      video.actions.togglePlay();
      wake();
    }
  };

  return (
    <div
      ref={rootRef}
      onPointerMove={(event) => event.pointerType !== "touch" && wake()}
      onPointerDown={onPointerDown}
      onClick={onClick}
      className={cn("relative size-full select-none", !showChrome && "cursor-none")}
    >
      <MediaPlayer key={`player:${current?.id ?? media.id}`} media={playable} startAt={playing.startAt} />
      <ProgressRecorder key={`progress:${current?.id ?? media.id}`} rootRef={rootRef} media={media} episodeId={current?.id ?? null} />

      {video.state.present && (
        <SubtitleOverlay
          cues={video.cues}
          controlsVisible={showChrome}
          videoWidth={video.state.videoWidth}
          videoHeight={video.state.videoHeight}
        />
      )}

      <div
        {...PLAYER_UI}
        className={cn(
          "absolute inset-x-0 top-0 z-10 flex items-center gap-3 bg-linear-to-b from-black/80 to-transparent p-3 pb-12 transition-opacity duration-300 sm:p-6 sm:pb-16",
          showChrome ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <button
          type="button"
          aria-label="Back"
          onClick={goBack}
          className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-white transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-accent sm:size-12"
        >
          <ArrowLeft className="size-7 sm:size-8" />
        </button>
        {/* On wider screens the title sits in the bottom bar instead. */}
        <div className={cn("min-w-0 flex-1", video.state.present && "sm:hidden")}>
          <h1 className="truncate font-semibold text-white drop-shadow sm:text-2xl">{media.title}</h1>
          {current && (
            <p className="truncate text-sm text-white/80">
              <span className="font-medium text-accent">{episodeLabel(current)}</span> {current.title}
            </p>
          )}
        </div>
      </div>

      {video.state.present && (
        <PlayerControls
          video={video}
          visible={showChrome}
          title={media.title}
          episodeLine={current && `${episodeLabel(current)}  ${current.title}`}
          onNext={next && (() => selectEpisode(next))}
          nextLabel={next && `Next episode: ${episodeLabel(next)} ${next.title}`}
          onEpisodes={current && (() => setDrawerOpen(true))}
          fullscreen={{
            active: fullscreen.active,
            available: fullscreen.supported || fullscreen.videoOnly,
            toggle: toggleFullscreen,
          }}
          menu={menu}
          onMenuChange={setMenu}
        />
      )}

      {current && (
        <div {...PLAYER_UI} className="contents">
          <EpisodeDrawer
            key={`episodes:${current.id}`}
            open={drawerOpen}
            onClose={closeDrawer}
            episodes={episodes}
            currentId={current.id}
            progress={progress?.episodes}
            onSelect={selectEpisode}
          />
        </div>
      )}
    </div>
  );
}
