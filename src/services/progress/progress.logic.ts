import type { Media, MediaDetails, MediaEpisode } from "@/types/media";
import type { ContinueItem, PlayPosition, ProgressSave, WatchProgress } from "@/types/progress";

/**
 * Resume rules shared by the server (Continue Watching list) and the player
 * (where to start). Pure: no I/O, safe on both sides.
 */

/** Past this share of the length a movie or episode counts as watched (credits). */
export const FINISHED_RATIO = 0.95;
/** Shorter visits aren't saved (an accidental click, or the moment before a resume seek). */
export const MIN_SAVED_SECONDS = 5;

export const isFinished = ({ position, duration }: PlayPosition) => duration > 0 && position >= duration * FINISHED_RATIO;

/** Where to start one movie or episode: its saved spot, or 0 if new or finished. */
export const startPosition = (saved: PlayPosition | undefined | null) => (saved && !isFinished(saved) ? saved.position : 0);

/** Whichever copy was saved last. */
export function newerProgress(a: WatchProgress | null | undefined, b: WatchProgress | null | undefined): WatchProgress | null {
  if (!a || !b) return a ?? b ?? null;
  return a.updatedAt >= b.updatedAt ? a : b;
}

/** `prev` with one save applied (the server does the same with a Firestore merge). */
export function applySave(prev: WatchProgress | null | undefined, save: ProgressSave): WatchProgress {
  const { mediaId, episodeId, position, duration, updatedAt } = save;
  return {
    mediaId,
    episodeId,
    position,
    duration,
    updatedAt,
    ...(episodeId !== null && { episodes: { ...prev?.episodes, [episodeId]: { position, duration } } }),
  };
}

interface ResumePoint {
  episode: MediaEpisode | null;
  position: number;
  duration: number;
}

/**
 * What "Continue" plays for a title: the spot in the movie or last episode,
 * or the next episode once that one is finished. Null when there's nothing
 * left (movie or final episode watched) or the episode no longer exists.
 */
export function resumePoint(media: MediaDetails, progress: WatchProgress): ResumePoint | null {
  const { position, duration } = progress;

  if (progress.episodeId === null) {
    return isFinished(progress) ? null : { episode: null, position, duration };
  }

  const episodes = media.episodeList ?? [];
  const index = episodes.findIndex((e) => e.id === progress.episodeId);
  if (index < 0) return null;
  if (!isFinished(progress)) return { episode: episodes[index], position, duration };

  const next = episodes[index + 1];
  if (!next) return null;
  const saved = progress.episodes?.[next.id];
  return { episode: next, position: startPosition(saved), duration: saved?.duration ?? (next.runtime ?? 0) * 60 };
}

/** Only the card fields: drops the stream URL, subtitles and episode list. */
export function toMedia(details: MediaDetails): Media {
  const { id, sourceId, source, type, title, overview, posterUrl, backdropUrl, releaseYear, rating, voteCount, genres, runtime, seasons, episodes } =
    details;
  return { id, sourceId, source, type, title, overview, posterUrl, backdropUrl, releaseYear, rating, voteCount, genres, runtime, seasons, episodes };
}

export function toContinueItem(media: MediaDetails, progress: WatchProgress): ContinueItem | null {
  const resume = resumePoint(media, progress);
  return resume && { media: toMedia(media), progress, ...resume };
}

/**
 * Where the player opens a title: `?episode=` if given (at its saved spot),
 * else the resume point, else the beginning (first episode).
 */
export function pickStart(
  media: MediaDetails,
  progress: WatchProgress | null,
  requestedEpisodeId?: string,
): { episodeId: string | undefined; position: number } {
  const episodes = media.episodeList ?? [];
  if (episodes.length === 0) {
    return { episodeId: undefined, position: progress?.episodeId === null ? startPosition(progress) : 0 };
  }

  const requested = episodes.find((e) => e.id === requestedEpisodeId);
  if (requested) return { episodeId: requested.id, position: startPosition(progress?.episodes?.[requested.id]) };

  const resume = progress && resumePoint(media, progress);
  if (resume?.episode) return { episodeId: resume.episode.id, position: resume.position };
  return { episodeId: episodes[0].id, position: 0 };
}

/** Validates an untrusted save (API input). Positions are rounded to 0.1 s. */
export function parseSave(body: unknown, now: number): ProgressSave | null {
  if (!body || typeof body !== "object") return null;
  const { mediaId, episodeId, position, duration, updatedAt } = body as Record<string, unknown>;
  const isId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,140}$/.test(v);
  const isSeconds = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 48 * 3600;

  if (!isId(mediaId) || !(episodeId === null || isId(episodeId))) return null;
  if (!isSeconds(position) || !isSeconds(duration) || duration === 0 || position > duration + 1) return null;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return null;

  const tenths = (v: number) => Math.round(v * 10) / 10;
  return {
    mediaId,
    episodeId,
    position: tenths(Math.min(position, duration)),
    duration: tenths(duration),
    // A device clock running ahead mustn't block later saves from others.
    updatedAt: Math.min(Math.trunc(updatedAt), now),
  };
}
