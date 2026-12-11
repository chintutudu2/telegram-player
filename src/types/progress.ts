import type { Media, MediaEpisode } from "./media";

/** A spot in one movie or episode, in seconds. */
export interface PlayPosition {
  position: number;
  duration: number;
}

/** One viewer's progress in one title (a movie or a whole series). */
export interface WatchProgress extends PlayPosition {
  mediaId: string;
  /** Series: the episode played last (its spot is `position`). Movies: null. */
  episodeId: string | null;
  /** Epoch ms of the save. The newer copy wins (server vs. this tab). */
  updatedAt: number;
  /** Series: every episode started, by episode id. */
  episodes?: Record<string, PlayPosition>;
}

/** What the player reports: where it is now in one movie or episode. */
export type ProgressSave = Omit<WatchProgress, "episodes">;

/** A "Continue Watching" entry: the title and what to play next. */
export interface ContinueItem {
  media: Media;
  progress: WatchProgress;
  /** The episode to play (series); null for movies. */
  episode: MediaEpisode | null;
  /** Where that starts, in seconds: 0 for a next episode not yet begun. */
  position: number;
  /** Its length in seconds; 0 when unknown. */
  duration: number;
}
