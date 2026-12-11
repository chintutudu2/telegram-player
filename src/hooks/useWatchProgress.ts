"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { progressStore } from "@/services/progress/progress.store";
import type { MediaScope } from "@/types/media";
import type { ContinueItem, WatchProgress } from "@/types/progress";

const useProgressSnapshot = () =>
  useSyncExternalStore(progressStore.subscribe, progressStore.getSnapshot, progressStore.getServerSnapshot);

/** This tab's progress for one title (null before hydration, or never watched). */
export function useTitleProgress(mediaId: string): WatchProgress | null {
  return useSyncExternalStore(
    progressStore.subscribe,
    () => progressStore.getSnapshot().titles[mediaId]?.progress ?? null,
    () => null,
  );
}

/**
 * Continue Watching for `scope`, most recent first. Re-fetched whenever the
 * page is shown (kept-alive pages re-run effects), so another device's
 * progress shows up too. Empty until the first fetch arrives.
 */
export function useContinueWatching(scope: MediaScope): ContinueItem[] {
  const snapshot = useProgressSnapshot();

  useEffect(() => {
    void progressStore.refresh();
  }, []);

  return useMemo(() => {
    if (!snapshot.loaded) return [];
    return Object.values(snapshot.titles)
      .flatMap(({ item }) => (item && (scope === "all" || item.media.type === scope) ? [item] : []))
      .sort((a, b) => b.progress.updatedAt - a.progress.updatedAt);
  }, [snapshot, scope]);
}
