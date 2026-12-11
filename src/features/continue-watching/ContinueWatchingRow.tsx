"use client";

import { ChevronLeft, ChevronRight, Play, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { MediaImage } from "@/components/ui/MediaImage";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { episodeLabel } from "@/features/watch/EpisodeDrawer";
import { PlayLink } from "@/features/watch/PlayLink";
import { SectionHeading } from "@/features/catalog/SectionHeading";
import { useContinueWatching } from "@/hooks/useWatchProgress";
import { useHorizontalScroll } from "@/hooks/useHorizontalScroll";
import { progressStore } from "@/services/progress/progress.store";
import type { MediaScope } from "@/types/media";
import type { ContinueItem } from "@/types/progress";
import { formatRuntime } from "@/utils/format";

const TITLE = "Continue Watching";

/** "S1:E3 · Pilot" for series, "42min left" for movies. */
function subline({ episode, position, duration }: ContinueItem): string {
  if (episode) return [episodeLabel(episode), episode.title].filter(Boolean).join(" · ");
  const minutesLeft = Math.ceil((duration - position) / 60);
  return minutesLeft > 1 ? `${formatRuntime(minutesLeft)} left` : "Almost done";
}

function ContinueCard({ item }: { item: ContinueItem }) {
  const { media, episode, position, duration } = item;
  const what = episode ? `${media.title}, ${episodeLabel(episode)}` : media.title;

  return (
    <article className="group relative overflow-hidden rounded-2xl bg-surface shadow-card transition-all duration-300 focus-within:scale-105 focus-within:shadow-glow hover:scale-105 hover:shadow-glow">
      <div className="relative aspect-video overflow-hidden bg-black">
        <MediaImage
          src={media.backdropUrl ?? episode?.thumbnailUrl ?? media.posterUrl}
          alt=""
          sizes="(min-width: 640px) 320px, 70vw"
          className="transition-transform duration-500 group-hover:scale-110"
        />
        <div className="absolute inset-0 bg-linear-to-t from-black/70 via-transparent to-transparent" />
        <span className="glass absolute top-1/2 left-1/2 grid size-12 -translate-1/2 place-items-center rounded-full text-white opacity-90 transition-all duration-300 group-hover:scale-110 group-hover:opacity-100 sm:opacity-0">
          <Play className="ml-0.5 size-5 fill-current" aria-hidden />
        </span>
        {position > 0 && duration > 0 && (
          <ProgressBar value={position / duration} className="absolute inset-x-3 bottom-2.5" />
        )}
      </div>

      <div className="px-3.5 pt-2.5 pb-3">
        <h3 className="truncate text-[15px] font-medium text-white">{media.title}</h3>
        <p className="mt-0.5 truncate text-xs text-muted">{subline(item)}</p>
      </div>

      {/* Stretched primary action; the remove button sits above it. */}
      <PlayLink
        media={media}
        aria-label={`${position > 0 ? "Resume" : "Play"} ${what}`}
        className="absolute inset-0 z-10 rounded-2xl focus-visible:outline-offset-[-2px]"
      />
      <button
        type="button"
        aria-label={`Remove ${media.title} from ${TITLE}`}
        title={`Remove from ${TITLE}`}
        onClick={() => progressStore.remove(media.id)}
        className="glass absolute top-2 right-2 z-20 grid size-8 cursor-pointer place-items-center rounded-full text-white opacity-100 transition-opacity hover:bg-white/15 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
      >
        <X className="size-4" aria-hidden />
      </button>
    </article>
  );
}

/**
 * Netflix-style "Continue Watching" rail: titles the viewer started, most
 * recent first, each resuming where it was left. Hidden when there are none.
 */
export function ContinueWatchingRow({ scope = "all" }: { scope?: MediaScope }) {
  const items = useContinueWatching(scope);
  // A separate component, so the scroll hook mounts with the list it measures.
  return items.length > 0 ? <Rail items={items} /> : null;
}

function Rail({ items }: { items: ContinueItem[] }) {
  const { ref, atStart, atEnd, scrollBy } = useHorizontalScroll<HTMLUListElement>();

  const arrows = (
    <div className="hidden gap-2 sm:flex">
      <Button size="icon" aria-label={`Scroll ${TITLE} left`} disabled={atStart} onClick={() => scrollBy(-1)} className="size-9">
        <ChevronLeft className="size-4" />
      </Button>
      <Button size="icon" aria-label={`Scroll ${TITLE} right`} disabled={atEnd} onClick={() => scrollBy(1)} className="size-9">
        <ChevronRight className="size-4" />
      </Button>
    </div>
  );

  return (
    <section aria-label={TITLE} className="space-y-1">
      <SectionHeading title={TITLE} actions={arrows} />
      {/* Vertical padding leaves room for the hover scale inside the scroll clip. */}
      <ul
        ref={ref}
        className="no-scrollbar -mx-4 flex snap-x snap-mandatory scroll-px-4 gap-4 overflow-x-auto px-4 py-4 sm:gap-5"
      >
        {items.map((item) => (
          <li key={item.media.id} className="w-64 shrink-0 snap-start sm:w-72 lg:w-80">
            <ContinueCard item={item} />
          </li>
        ))}
      </ul>
    </section>
  );
}
