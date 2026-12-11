import "server-only";

import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { getAdminDb, isFirebaseAdminConfigured } from "@/services/firebase/firebase.admin";
import { getMediaDetails } from "@/services/media/catalog.service";
import { parseMediaId } from "@/types/media";
import type { ContinueItem, PlayPosition, ProgressSave, WatchProgress } from "@/types/progress";
import { toContinueItem } from "./progress.logic";

/**
 * Where each viewer stopped: one `watchProgress/{uid}` doc per account,
 * holding `titles.{mediaId}` → WatchProgress. Written only through the Admin
 * SDK (the security rules deny clients everything outside `media`).
 */

const COLLECTION = "watchProgress";
/** Continue Watching shows at most this many titles. */
const LIST_LIMIT = 20;

export const isProgressConfigured = isFirebaseAdminConfigured;

const progressDoc = (uid: string) => getAdminDb().collection(COLLECTION).doc(uid);
const titlePath = (mediaId: string) => new FieldPath("titles", mediaId);

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function toPosition(value: unknown): PlayPosition | null {
  if (!value || typeof value !== "object") return null;
  const { position, duration } = value as Record<string, unknown>;
  return { position: num(position), duration: num(duration) };
}

/** Tolerant read of a stored entry; null when it's unusable. */
function toProgress(mediaId: string, value: unknown): WatchProgress | null {
  const base = toPosition(value);
  if (!base || !parseMediaId(mediaId)) return null;
  const data = value as Record<string, unknown>;
  const episodes =
    data.episodes && typeof data.episodes === "object"
      ? Object.fromEntries(
          Object.entries(data.episodes as Record<string, unknown>).flatMap(([id, v]) => {
            const position = toPosition(v);
            return position ? [[id, position]] : [];
          }),
        )
      : undefined;
  return {
    mediaId,
    episodeId: typeof data.episodeId === "string" ? data.episodeId : null,
    ...base,
    updatedAt: num(data.updatedAt),
    ...(episodes && { episodes }),
  };
}

async function readTitles(uid: string): Promise<WatchProgress[]> {
  const snapshot = await progressDoc(uid).get();
  const titles = snapshot.get("titles") as Record<string, unknown> | undefined;
  if (!titles || typeof titles !== "object") return [];
  return Object.entries(titles).flatMap(([id, value]) => toProgress(id, value) ?? []);
}

/** One title's progress, or null (also when progress isn't set up or the read fails). */
export async function getTitleProgress(uid: string, mediaId: string): Promise<WatchProgress | null> {
  if (!isProgressConfigured()) return null;
  try {
    const snapshot = await progressDoc(uid).get();
    return toProgress(mediaId, snapshot.get(titlePath(mediaId)));
  } catch (error) {
    // Playback mustn't depend on this: start from the beginning instead.
    console.error("[progress] read failed", error);
    return null;
  }
}

/** Titles with something left to watch, most recent first. */
export async function listContinueWatching(uid: string): Promise<ContinueItem[]> {
  const titles = (await readTitles(uid)).sort((a, b) => b.updatedAt - a.updatedAt);
  const items = await Promise.all(
    titles.map(async (progress) => {
      const ref = parseMediaId(progress.mediaId);
      // Cached catalog reads; titles since removed from the library drop out.
      const details = ref && (await getMediaDetails(ref.type, ref.sourceId));
      return details ? toContinueItem(details, progress) : null;
    }),
  );
  return items.filter((item) => item !== null).slice(0, LIST_LIMIT);
}

/**
 * Applies one save, unless a newer one already landed (saves can arrive out
 * of order: several devices, or requests sent while a page closes).
 */
export async function saveProgress(uid: string, save: ProgressSave): Promise<void> {
  const ref = progressDoc(uid);
  await getAdminDb().runTransaction(async (tx) => {
    const stored = (await tx.get(ref)).get(titlePath(save.mediaId)) as { updatedAt?: unknown } | undefined;
    if (num(stored?.updatedAt) > save.updatedAt) return;

    const { mediaId, episodeId, position, duration, updatedAt } = save;
    // A merge keeps the title's other episodes and every other title.
    tx.set(
      ref,
      {
        titles: {
          [mediaId]: {
            mediaId,
            episodeId,
            position,
            duration,
            updatedAt,
            ...(episodeId !== null && { episodes: { [episodeId]: { position, duration } } }),
          },
        },
      },
      { merge: true },
    );
  });
}

/** Forgets a title (Continue Watching's remove button). */
export async function removeProgress(uid: string, mediaId: string): Promise<void> {
  await progressDoc(uid).set({ titles: { [mediaId]: FieldValue.delete() } }, { merge: true });
}
