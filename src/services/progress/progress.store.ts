import type { MediaDetails } from "@/types/media";
import type { ContinueItem, ProgressSave, WatchProgress } from "@/types/progress";
import { fetchJson } from "@/utils/http";
import { applySave, toContinueItem } from "./progress.logic";

/**
 * This tab's view of the viewer's watch progress, read through
 * `useSyncExternalStore`. The server (`/api/progress`) is the source of truth
 * across devices; this store applies the player's saves at once, so Continue
 * Watching and the episode list are current before the request lands.
 * For each title the copy saved last wins.
 */

interface TitleState {
  progress: WatchProgress;
  /** Null when there's nothing left to watch. */
  item: ContinueItem | null;
}

export interface ProgressSnapshot {
  /** The server's list has arrived (Continue Watching waits for it). */
  loaded: boolean;
  titles: Readonly<Record<string, TitleState>>;
}

const ENDPOINT = "/api/progress";
const SERVER_SNAPSHOT: ProgressSnapshot = { loaded: false, titles: {} };

function createProgressStore() {
  const listeners = new Set<() => void>();
  let snapshot: ProgressSnapshot = SERVER_SNAPSHOT;
  /** Removed in this tab, by id → when; keeps late server copies from bringing them back. */
  const removedAt = new Map<string, number>();
  let refreshing: Promise<void> | null = null;

  const update = (titles: Record<string, TitleState>, loaded = snapshot.loaded) => {
    snapshot = { loaded, titles };
    listeners.forEach((listener) => listener());
  };

  /** True if `progress` is newer than what's here and wasn't removed since. */
  const isNewer = (progress: WatchProgress) => {
    const current = snapshot.titles[progress.mediaId]?.progress;
    return (!current || progress.updatedAt > current.updatedAt) && progress.updatedAt > (removedAt.get(progress.mediaId) ?? -1);
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => SERVER_SNAPSHOT,

    /** Fetches Continue Watching (again): other devices may have moved on. */
    refresh(): Promise<void> {
      refreshing ??= fetchJson<ContinueItem[]>(ENDPOINT)
        .then((items) => {
          const titles = { ...snapshot.titles };
          for (const item of items) {
            if (isNewer(item.progress)) titles[item.media.id] = { progress: item.progress, item };
          }
          update(titles, true);
        })
        .catch(() => update(snapshot.titles, true)) // signed out, offline… keep what's here
        .finally(() => {
          refreshing = null;
        });
      return refreshing;
    },

    /** The player's copy from the server render, unless this tab has newer. */
    seed(media: MediaDetails, progress: WatchProgress | null) {
      if (!progress || !isNewer(progress)) return;
      update({ ...snapshot.titles, [media.id]: { progress, item: toContinueItem(media, progress) } });
    },

    /** Applies a save here at once and sends it to the server. */
    record(media: MediaDetails, save: ProgressSave) {
      removedAt.delete(media.id);
      const progress = applySave(snapshot.titles[media.id]?.progress, save);
      update({ ...snapshot.titles, [media.id]: { progress, item: toContinueItem(media, progress) } });
      // keepalive: still delivered when this is the page closing.
      fetch(ENDPOINT, {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(save),
      }).catch(() => {}); // offline: the next save carries the newer spot anyway
    },

    remove(mediaId: string) {
      removedAt.set(mediaId, Date.now());
      const titles = { ...snapshot.titles };
      delete titles[mediaId];
      update(titles);
      fetch(`${ENDPOINT}?id=${encodeURIComponent(mediaId)}`, { method: "DELETE" }).catch(() => {});
    },
  };
}

export const progressStore = createProgressStore();
