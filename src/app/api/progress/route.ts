import type { NextRequest } from "next/server";
import { getSession } from "@/services/auth/session.server";
import { getMediaDetails } from "@/services/media/catalog.service";
import { parseSave } from "@/services/progress/progress.logic";
import {
  isProgressConfigured,
  listContinueWatching,
  removeProgress,
  saveProgress,
} from "@/services/progress/progress.repository";
import { parseMediaId } from "@/types/media";
import type { ContinueItem } from "@/types/progress";
import { handleRoute, jsonError, jsonOk } from "@/utils/route";

/**
 * The signed-in viewer's watch progress:
 *   GET                 → Continue Watching (ContinueItem[], newest first)
 *   POST {ProgressSave} → save where the player is
 *   DELETE ?id=<mediaId> → remove a title from Continue Watching
 */

const PRIVATE = { headers: { "Cache-Control": "private, no-store" } };

/** The approved viewer's uid; proxy.ts already checked, this re-checks. */
async function viewerId(): Promise<string | null> {
  const session = await getSession();
  return session?.status === "approved" ? session.uid : null;
}

export async function GET() {
  return handleRoute(async () => {
    const uid = await viewerId();
    if (!uid) return jsonError(401, "Sign in required.");
    // Not set up: there's simply nothing to continue.
    if (!isProgressConfigured()) return jsonOk<ContinueItem[]>([], PRIVATE);
    return jsonOk(await listContinueWatching(uid), PRIVATE);
  });
}

export async function POST(request: NextRequest) {
  return handleRoute(async () => {
    const uid = await viewerId();
    if (!uid) return jsonError(401, "Sign in required.");
    if (!isProgressConfigured()) return jsonError(503, "Watch progress is not configured.");

    const save = parseSave(await request.json().catch(() => null), Date.now());
    const ref = save && parseMediaId(save.mediaId);
    if (!save || !ref) return jsonError(400, "Invalid progress.");

    // Only real titles (and their own episodes) get stored.
    const details = await getMediaDetails(ref.type, ref.sourceId);
    if (!details) return jsonError(404, "Media not found.");
    const validEpisode =
      ref.type === "tv"
        ? save.episodeId !== null && (details.episodeList ?? []).some((e) => e.id === save.episodeId)
        : save.episodeId === null;
    if (!validEpisode) return jsonError(400, "Invalid episode.");

    await saveProgress(uid, save);
    return jsonOk({ saved: true }, PRIVATE);
  });
}

export async function DELETE(request: NextRequest) {
  return handleRoute(async () => {
    const uid = await viewerId();
    if (!uid) return jsonError(401, "Sign in required.");
    if (!isProgressConfigured()) return jsonError(503, "Watch progress is not configured.");

    const id = request.nextUrl.searchParams.get("id");
    if (!id || !parseMediaId(id)) return jsonError(400, "Invalid media id.");

    await removeProgress(uid, id);
    return jsonOk({ removed: true }, PRIVATE);
  });
}
