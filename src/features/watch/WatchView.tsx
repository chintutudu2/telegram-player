import { LoaderCircle } from "lucide-react";
import { io } from "next/cache";
import { notFound } from "next/navigation";
import { getSession } from "@/services/auth/session.server";
import { getMediaDetails } from "@/services/media/catalog.service";
import { getTitleProgress } from "@/services/progress/progress.repository";
import { parseMediaId } from "@/types/media";
import { WatchPlayer } from "./WatchPlayer";

/** Resolves a `/watch/[id]` param to full details, or 404s. */
export async function loadWatchDetails(id: string) {
  const ref = parseMediaId(id);
  const details = ref && (await getMediaDetails(ref.type, ref.sourceId));
  if (!details) notFound();
  return details;
}

interface WatchViewProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Where the signed-in viewer left off in this title (null if nowhere). */
async function loadSavedProgress(mediaId: string) {
  // Verifying the session compares its expiry with the clock; `io()` keeps
  // that out of the prerendered shell (as in UserMenu).
  await io();
  const session = await getSession();
  return session ? getTitleProgress(session.uid, mediaId) : null;
}

export async function WatchView({ params, searchParams }: WatchViewProps) {
  const { id } = await params;
  const { episode } = await searchParams;
  const [details, savedProgress] = await Promise.all([loadWatchDetails(id), loadSavedProgress(id)]);

  return (
    <WatchPlayer
      media={details}
      initialEpisodeId={typeof episode === "string" ? episode : undefined}
      savedProgress={savedProgress}
      backHref={details.type === "movie" ? "/movies" : "/series"}
    />
  );
}

export function WatchSkeleton() {
  return (
    <div role="status" aria-label="Loading player" className="grid size-full place-items-center">
      <LoaderCircle className="size-10 animate-spin text-accent" aria-hidden />
    </div>
  );
}
