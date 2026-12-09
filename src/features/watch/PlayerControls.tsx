"use client";

import {
  Captions,
  Check,
  Gauge,
  Layers,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type ComponentProps, type PointerEvent, type ReactNode, useCallback, useRef, useState } from "react";
import { useDismiss } from "@/hooks/useDismiss";
import { cn } from "@/utils/cn";
import { formatClock, type SubtitleOption, type useVideo } from "./useVideo";

type Video = ReturnType<typeof useVideo>;

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5];

/** Marks player UI: clicks on it never toggle play/pause (see WatchPlayer). */
export const PLAYER_UI = { "data-player-ui": "" };

function ControlButton({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-white transition-transform duration-150 hover:scale-110 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40 sm:size-12 [&_svg]:size-6 sm:[&_svg]:size-7",
        className,
      )}
      {...props}
    />
  );
}

/** Circular arrow with "10" inside, for the skip buttons. */
function SkipIcon({ forward }: { forward?: boolean }) {
  const Icon = forward ? RotateCw : RotateCcw;
  return (
    <span className="relative grid place-items-center">
      <Icon strokeWidth={1.75} />
      <span className="absolute pt-px text-[9px] font-bold sm:text-[10px]">10</span>
    </span>
  );
}

function SeekBar({ video }: { video: Video }) {
  const { currentTime, duration, bufferedEnd } = video.state;
  const barRef = useRef<HTMLDivElement>(null);
  // Preview position while dragging; the video only seeks on release.
  const [scrub, setScrub] = useState<number | null>(null);

  const timeAt = (clientX: number) => {
    const rect = barRef.current!.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * duration;
  };
  const shown = scrub ?? currentTime;
  const percent = (seconds: number) => `${duration ? (Math.min(seconds, duration) / duration) * 100 : 0}%`;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!duration) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setScrub(timeAt(event.clientX));
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (scrub !== null) setScrub(timeAt(event.clientX));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (scrub === null) return;
    video.actions.seekTo(timeAt(event.clientX));
    setScrub(null);
  };

  return (
    <div className="flex items-center gap-3 sm:gap-4">
      <div
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={`${formatClock(shown)} of ${formatClock(duration)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setScrub(null)}
        onKeyDown={(event) => {
          const step = { ArrowLeft: -5, ArrowRight: 5 }[event.key];
          if (step) video.actions.skip(step);
          else if (event.key === "Home") video.actions.seekTo(0);
          else if (event.key === "End") video.actions.seekTo(duration);
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
        className="group/seek relative flex h-6 flex-1 cursor-pointer touch-none items-center rounded focus-visible:outline-2 focus-visible:outline-accent"
      >
        <div className="relative h-1 w-full rounded-full bg-white/25 transition-[height] group-hover/seek:h-1.5">
          <div className="absolute inset-y-0 left-0 rounded-full bg-white/35" style={{ width: percent(bufferedEnd) }} />
          <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: percent(shown) }} />
        </div>
        <div
          className={cn(
            "pointer-events-none absolute top-1/2 size-3.5 -translate-1/2 rounded-full bg-accent shadow transition-transform group-hover/seek:scale-125",
            scrub !== null && "scale-125",
          )}
          style={{ left: percent(shown) }}
        />
      </div>
      {/* Time left, like most streaming players. */}
      <span className="min-w-12 text-right text-sm text-white/90 tabular-nums sm:text-base">
        {duration ? formatClock(duration - shown) : "--:--"}
      </span>
    </div>
  );
}

function VolumeControl({ video }: { video: Video }) {
  const { muted, volume } = video.state;
  const level = muted ? 0 : volume;
  const Icon = level === 0 ? VolumeX : level < 0.5 ? Volume1 : Volume2;
  return (
    <div className="group/volume flex items-center">
      <ControlButton aria-label={muted ? "Unmute" : "Mute"} onClick={video.actions.toggleMute}>
        <Icon />
      </ControlButton>
      {/* Phones and tablets set volume with their own buttons (iOS ignores it). */}
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={level}
        onChange={(event) => video.actions.setVolume(Number(event.target.value))}
        aria-label="Volume"
        className="w-0 cursor-pointer accent-accent opacity-0 transition-all duration-200 group-focus-within/volume:w-24 group-focus-within/volume:opacity-100 group-hover/volume:w-24 group-hover/volume:opacity-100 pointer-coarse:hidden"
      />
    </div>
  );
}

function Menu({ label, icon, open, onOpenChange, children }: {
  label: string;
  icon: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  useDismiss(ref, close, open);
  return (
    <div ref={ref} className="relative">
      <ControlButton aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => onOpenChange(!open)}>
        {icon}
      </ControlButton>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute right-0 bottom-full z-30 mb-3 min-w-48 rounded-2xl bg-black/90 p-2 shadow-2xl ring-1 ring-white/10 backdrop-blur-md"
        >
          <p className="px-3 pt-1 pb-2 text-xs font-semibold tracking-wide text-white/60 uppercase">{label}</p>
          {children}
        </div>
      )}
    </div>
  );
}

function MenuItem({ selected, onSelect, children }: { selected: boolean; onSelect: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left text-sm text-white hover:bg-white/10",
        selected && "font-semibold",
      )}
    >
      <Check className={cn("size-4 shrink-0 text-accent", !selected && "invisible")} aria-hidden />
      {children}
    </button>
  );
}

export type OpenMenu = "subtitles" | "speed" | null;

interface PlayerControlsProps {
  video: Video;
  visible: boolean;
  /** "American Dad!" and, for series, "S1:E1 Pilot". */
  title: string;
  episodeLine?: ReactNode;
  onNext?: () => void;
  nextLabel?: string;
  onEpisodes?: () => void;
  fullscreen: { active: boolean; available: boolean; toggle: () => void };
  menu: OpenMenu;
  onMenuChange: (menu: OpenMenu) => void;
}

/**
 * Bottom control bar: seek bar with time left, then play / skip / volume on
 * the left, the title in the middle, and next episode / episodes /
 * subtitles / speed / fullscreen on the right. On phones play and skip move
 * to the centre of the screen.
 */
export function PlayerControls({
  video,
  visible,
  title,
  episodeLine,
  onNext,
  nextLabel,
  onEpisodes,
  fullscreen,
  menu,
  onMenuChange,
}: PlayerControlsProps) {
  const { paused, rate } = video.state;
  // Read when the menu opens: tracks are added by script, not React.
  const [subtitles, setSubtitles] = useState<SubtitleOption[]>([]);
  const openMenu = (name: OpenMenu) => (open: boolean) => {
    if (open && name === "subtitles") setSubtitles(video.actions.subtitles());
    onMenuChange(open ? name : null);
  };
  const subtitleOn = subtitles.find((s) => s.showing);

  const playButton = (
    <ControlButton aria-label={paused ? "Play" : "Pause"} onClick={video.actions.togglePlay}>
      {paused ? <Play className="fill-current" /> : <Pause className="fill-current" />}
    </ControlButton>
  );

  return (
    <>
      {/* Phones: big play and skip buttons in the middle of the picture. */}
      <div
        className={cn(
          "pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-10 transition-opacity duration-300 sm:hidden",
          !visible && "opacity-0",
        )}
      >
        <div {...PLAYER_UI} className={cn("flex items-center gap-10", visible && "pointer-events-auto")}>
          <ControlButton aria-label="Back 10 seconds" onClick={() => video.actions.skip(-10)} className="[&_svg]:size-9">
            <SkipIcon />
          </ControlButton>
          <ControlButton
            aria-label={paused ? "Play" : "Pause"}
            onClick={video.actions.togglePlay}
            className="size-16 bg-black/40 [&_svg]:size-9"
          >
            {paused ? <Play className="ml-1 fill-current" /> : <Pause className="fill-current" />}
          </ControlButton>
          <ControlButton aria-label="Forward 10 seconds" onClick={() => video.actions.skip(10)} className="[&_svg]:size-9">
            <SkipIcon forward />
          </ControlButton>
        </div>
      </div>

      <div
        {...PLAYER_UI}
        className={cn(
          "absolute inset-x-0 bottom-0 z-10 bg-linear-to-t from-black/85 via-black/45 to-transparent px-3 pt-20 pb-3 transition-opacity duration-300 sm:px-8 sm:pb-6",
          !visible && "pointer-events-none opacity-0",
        )}
      >
        <SeekBar video={video} />

        <div className="mt-1 flex items-center gap-1 sm:mt-3 sm:gap-3">
          <div className="flex items-center gap-1 sm:gap-4">
            <div className="max-sm:hidden">{playButton}</div>
            <ControlButton aria-label="Back 10 seconds" onClick={() => video.actions.skip(-10)} className="max-sm:hidden">
              <SkipIcon />
            </ControlButton>
            <ControlButton aria-label="Forward 10 seconds" onClick={() => video.actions.skip(10)} className="max-sm:hidden">
              <SkipIcon forward />
            </ControlButton>
            <VolumeControl video={video} />
          </div>

          <p className="min-w-0 flex-1 truncate px-2 text-center text-white max-sm:invisible sm:text-lg">
            <span className="font-semibold">{title}</span>
            {episodeLine && <span className="ml-2 text-white/85">{episodeLine}</span>}
          </p>

          <div className="flex items-center gap-1 sm:gap-4">
            {onNext && (
              <ControlButton aria-label={nextLabel ?? "Next episode"} title={nextLabel} onClick={onNext}>
                <SkipForward />
              </ControlButton>
            )}
            {onEpisodes && (
              <ControlButton aria-label="Episodes" onClick={onEpisodes}>
                <Layers />
              </ControlButton>
            )}
            <Menu
              label="Subtitles"
              icon={<Captions />}
              open={menu === "subtitles"}
              onOpenChange={openMenu("subtitles")}
            >
              <MenuItem selected={!subtitleOn} onSelect={() => { video.actions.showSubtitle(null); onMenuChange(null); }}>
                Off
              </MenuItem>
              {subtitles.map((option, index) => (
                <MenuItem
                  key={`${option.language}-${index}`}
                  selected={option === subtitleOn}
                  onSelect={() => {
                    video.actions.showSubtitle(option.language);
                    onMenuChange(null);
                  }}
                >
                  {option.label}
                </MenuItem>
              ))}
              {subtitles.length === 0 && <p className="px-3 py-2 text-sm text-white/60">None for this video</p>}
            </Menu>
            <Menu label="Playback speed" icon={<Gauge />} open={menu === "speed"} onOpenChange={openMenu("speed")}>
              {SPEEDS.map((speed) => (
                <MenuItem
                  key={speed}
                  selected={rate === speed}
                  onSelect={() => {
                    video.actions.setRate(speed);
                    onMenuChange(null);
                  }}
                >
                  {speed === 1 ? "Normal" : `${speed}×`}
                </MenuItem>
              ))}
            </Menu>
            {fullscreen.available && (
              <ControlButton aria-label={fullscreen.active ? "Exit full screen" : "Full screen"} onClick={fullscreen.toggle}>
                {fullscreen.active ? <Minimize /> : <Maximize />}
              </ControlButton>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
