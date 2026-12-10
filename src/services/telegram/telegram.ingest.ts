import "server-only";

import { splitCategories } from "@/config/categories";
import { telegramFileUrl } from "@/services/library/library.urls";
import { type EnrichmentReport, enrichMissing, lookupTmdb } from "@/services/library/library.enrichment";
import type { MediaDocument, TmdbEnrichment } from "@/services/library/media.schema";
import {
  attachPart,
  attachSubtitle,
  deleteMedia,
  detachSubtitles,
  getUpdateOffset,
  listTelegramMedia,
  removeReplacedMedia,
  setUpdateOffset,
  upsertMediaRecord,
} from "@/services/library/media.writer";
import { isTmdbConfigured } from "@/services/tmdb/tmdb.client";
import { formatDurationSeconds, type ParsedCaption, parseCaption, slugify } from "./caption.parser";
import { isMtprotoConfigured } from "./mtproto.client";
import { findDeletedMessages } from "./mtproto.stream";
import { parseSubtitleLanguage, SUBTITLE_FILE_RE } from "./subtitle.parser";
import { TelegramApiError, telegramApi } from "./telegram.client";
import type { TelegramConfig } from "./telegram.config";
import type { TelegramDocument, TelegramMessage, TelegramUpdate, TelegramVideo } from "./telegram.types";

export interface IngestReport {
  received: number;
  saved: {
    id: string;
    title: string;
    type: string;
    /** TMDB result at upload: matched, no match, or not attempted/failed (backfilled later). */
    poster: "found" | "not_found" | "pending";
  }[];
  skipped: { updateId: number; reason: string }[];
  /** Subtitle files attached to a video (posted as replies to it). */
  subtitles: { id: string; title: string; label: string }[];
  /** Parts 2… of split videos attached to part 1 ("2/3"). */
  parts: { id: string; title: string; part: string }[];
  /** TMDB backfill results (pull sync only). */
  enrichment?: EnrichmentReport;
  /** Pull sync only: true when a webhook is registered, so uploads arrive by push instead. */
  webhookActive?: boolean;
  /** Pull sync only: entries removed because their channel post was deleted. */
  pruned?: PruneReport;
}

export interface PruneReport {
  enabled: boolean;
  removed: string[];
  /** "Title — English" for each subtitle whose reply post was deleted. */
  removedSubtitles: string[];
  /** Why nothing was removed, if the check was skipped. */
  skipped?: string;
}

const VIDEO_FILE_RE = /\.(mp4|m4v|mov|webm|mkv)$/i;

const messageOf = (update: TelegramUpdate): TelegramMessage | undefined =>
  update.channel_post ?? update.edited_channel_post ?? update.message ?? update.edited_message;

/** Videos arrive as `video`, or as `document` when sent "as file". */
function videoOf(message: TelegramMessage): (TelegramVideo | TelegramDocument) | null {
  if (message.video) return message.video;
  const doc = message.document;
  if (doc && (doc.mime_type?.startsWith("video/") || VIDEO_FILE_RE.test(doc.file_name ?? ""))) return doc;
  return null;
}

/**
 * "Movie.part2of3.mp4" → part 2 of 3: a piece of a video too big for one
 * Telegram file. Telegram sometimes rewrites dots and dashes in file names
 * to underscores ("Movie_2026_part2of3.mp4"), so any separator is accepted.
 */
const PART_RE = /[._\s-]part(\d{1,2})of(\d{1,2})\.[^.]+$/i;

function partOf(file: { file_name?: string } | undefined): { index: number; count: number } | null {
  const match = PART_RE.exec(file?.file_name ?? "");
  if (!match) return null;
  const index = Number(match[1]);
  const count = Number(match[2]);
  return index >= 1 && count >= 2 && index <= count ? { index, count } : null;
}

/**
 * Attaches part 2… of a split video (a reply to part 1) to its entry;
 * returns a skip reason on failure. Like subtitles, a part that arrives
 * before its video gets the video ingested first, from the reply.
 */
async function ingestPart(
  message: TelegramMessage,
  file: TelegramVideo | TelegramDocument,
  part: { index: number; count: number },
  ctx: IngestContext,
): Promise<string | null> {
  const parent = message.reply_to_message;
  const video = parent && videoOf(parent);
  // Part 1 is the post this replies to. Its name normally says "part1ofN";
  // if Telegram mangled it beyond recognition, this part's own name is enough.
  const parentPart = partOf(video ?? undefined);
  if (!parent || !video || (parentPart && (parentPart.index !== 1 || parentPart.count !== part.count))) {
    return `part ${part.index} of ${part.count} must be a reply to part 1 of the same video`;
  }

  const entry = {
    index: part.index,
    fileId: file.file_id,
    fileUniqueId: file.file_unique_id,
    messageId: message.message_id,
    size: file.file_size ?? 0,
  };
  let title = await attachPart(video.file_unique_id, entry, part.count);
  if (!title) {
    const reason = await ingestVideo(parent, video, ctx);
    if (reason) return `part ${part.index}'s video post can't be added: ${reason}`;
    title = await attachPart(video.file_unique_id, entry, part.count);
  }
  if (!title) return `part ${part.index}'s video isn't in the library (check part 1's caption)`;
  ctx.report.parts.push({ id: video.file_unique_id, title, part: `${part.index}/${part.count}` });
  return null;
}

/** A subtitle file (.srt/.vtt) sent as a document. */
function subtitleOf(message: TelegramMessage): TelegramDocument | null {
  const doc = message.document;
  return doc && SUBTITLE_FILE_RE.test(doc.file_name ?? "") ? doc : null;
}

interface IngestContext {
  report: IngestReport;
  /** One TMDB lookup per title within a batch. */
  enrichments: Map<string, Promise<TmdbEnrichment | undefined>>;
}

/**
 * Attaches a subtitle reply to its video; returns a skip reason on failure.
 * Webhook updates can arrive in parallel, so the reply may beat its video:
 * the reply carries a copy of the video post, which is then ingested first.
 */
async function ingestSubtitle(
  message: TelegramMessage,
  file: TelegramDocument,
  ctx: IngestContext,
): Promise<string | null> {
  const parent = message.reply_to_message;
  if (!parent) return "subtitle file is not a reply — send it as a reply to its video post";
  const video = videoOf(parent);
  if (!video) return "subtitle file replies to a post without a video";

  const { label, lang } = parseSubtitleLanguage(message.caption, file.file_name);
  const subtitle = {
    fileId: file.file_id,
    fileUniqueId: file.file_unique_id,
    label,
    lang,
    messageId: message.message_id,
  };
  let title = await attachSubtitle(video.file_unique_id, subtitle);
  if (!title) {
    const reason = await ingestVideo(parent, video, ctx);
    if (reason) return `subtitle's video post can't be added: ${reason}`;
    title = await attachSubtitle(video.file_unique_id, subtitle);
  }
  if (!title) return "subtitle's video isn't in the library (check the video post's caption)";
  ctx.report.subtitles.push({ id: video.file_unique_id, title, label });
  return null;
}

/** Best-effort TMDB lookup at upload time; failures are retried by the next sync's backfill. */
async function enrich(caption: ParsedCaption): Promise<TmdbEnrichment | undefined> {
  if (!isTmdbConfigured()) return undefined;
  try {
    return await lookupTmdb(caption.title, caption.type, caption.releaseYear);
  } catch (error) {
    console.warn(`[telegram] TMDB enrichment failed for "${caption.title}"`, error);
    return undefined;
  }
}

/** Parses a video post's caption and upserts its entry; returns a skip reason on failure. */
async function ingestVideo(
  message: TelegramMessage,
  video: TelegramVideo | TelegramDocument,
  { report, enrichments }: IngestContext,
): Promise<string | null> {
  const caption = parseCaption(message.caption);
  if (!caption.ok) return caption.reason;

  const parsed = caption.value;
  const enrichKey = `${parsed.type}:${parsed.title}:${parsed.releaseYear}`;
  if (!enrichments.has(enrichKey)) enrichments.set(enrichKey, enrich(parsed));
  const tmdb = await enrichments.get(enrichKey)!;

  const durationSeconds = parsed.durationSeconds ?? ("duration" in video ? video.duration : null) ?? null;
  const thumb = video.thumbnail;

  const id = video.file_unique_id;
  const record: MediaDocument = {
    title: parsed.title,
    type: parsed.type,
    // Stored as written (canonicalised), e.g. "Comedy, Adventure"; split on read.
    category: splitCategories(parsed.category).join(", ") || "Uncategorized",
    telegramFileId: video.file_id,
    duration: durationSeconds ? formatDurationSeconds(durationSeconds) : "",
    thumbnailUrl: thumb ? telegramFileUrl(thumb.file_id) : null,
    createdAt: message.date * 1000,
    durationSeconds,
    mimeType: video.mime_type ?? null,
    fileSize: video.file_size ?? null,
    thumbnailFileId: thumb?.file_id ?? null,
    releaseYear: parsed.releaseYear,
    seriesKey: parsed.type === "series" ? slugify(parsed.title) : null,
    season: parsed.season,
    episode: parsed.episode,
    episodeTitle: parsed.episodeTitle,
    telegram: { chatId: message.chat.id, messageId: message.message_id },
    // Part 1 of a split video: hidden until parts 2… arrive (as replies). Only
    // written when the name says so: parts that arrived first set it themselves.
    ...(partOf(video) && { partCount: partOf(video)!.count }),
    ...(tmdb && { tmdb }),
  };

  await upsertMediaRecord(id, record);
  // A post whose file was replaced keeps its message id but gets a new file id.
  await removeReplacedMedia(message.chat.id, message.message_id, id);
  report.saved.push({
    id,
    title: record.title,
    type: record.type,
    poster: tmdb ? (tmdb.found ? "found" : "not_found") : "pending",
  });
  return null;
}

/** Validates, parses and upserts a batch of updates. Idempotent per file. */
export async function ingestUpdates(config: TelegramConfig, updates: TelegramUpdate[]): Promise<IngestReport> {
  const report: IngestReport = { received: updates.length, saved: [], skipped: [], subtitles: [], parts: [] };
  const ctx: IngestContext = { report, enrichments: new Map() };
  const skip = (updateId: number, reason: string) => report.skipped.push({ updateId, reason });

  for (const update of updates) {
    const message = messageOf(update);
    if (!message) {
      skip(update.update_id, "not a message");
      continue;
    }
    if (!config.allowedChatIds.has(message.chat.id)) {
      skip(update.update_id, `chat ${message.chat.id} is not in TELEGRAM_CHANNEL_ID / TELEGRAM_ADMIN_IDS`);
      continue;
    }
    const subtitle = subtitleOf(message);
    const video = subtitle ? null : videoOf(message);
    const part = partOf(video ?? undefined);
    const reason = subtitle
      ? await ingestSubtitle(message, subtitle, ctx)
      : video && part && part.index > 1
        ? await ingestPart(message, video, part, ctx)
        : video
          ? await ingestVideo(message, video, ctx)
          : "no video attached";
    if (reason) skip(update.update_id, reason);
  }

  return report;
}

const MAX_PAGES = 5;

/**
 * Pull mode: drains pending updates with `getUpdates`, persisting the
 * offset so each update is processed once. The offset only advances after a
 * page is stored, so a failure mid-batch is retried on the next sync.
 * Then backfills TMDB metadata for older or hand-entered documents.
 * Note: Telegram rejects `getUpdates` (409) while a webhook is registered.
 */
export async function pullUpdates(config: TelegramConfig): Promise<IngestReport> {
  const total: IngestReport = { received: 0, saved: [], skipped: [], subtitles: [], parts: [] };
  let offset = await getUpdateOffset();

  for (let page = 0; page < MAX_PAGES; page++) {
    let updates;
    try {
      updates = await telegramApi.getUpdates(config, offset);
    } catch (error) {
      // 409: a webhook is registered, so uploads are pushed to /api/telegram/webhook.
      if (error instanceof TelegramApiError && error.code === 409) {
        total.webhookActive = true;
        break;
      }
      throw error;
    }
    if (updates.length === 0) break;

    const report = await ingestUpdates(config, updates);
    total.received += report.received;
    total.saved.push(...report.saved);
    total.skipped.push(...report.skipped);
    total.subtitles.push(...report.subtitles);
    total.parts.push(...report.parts);

    offset = Math.max(...updates.map((u) => u.update_id)) + 1;
    await setUpdateOffset(offset);
    if (updates.length < 100) break;
  }

  // Fill in posters/synopses for anything still missing them.
  total.enrichment = await enrichMissing();
  total.pruned = await pruneDeletedPosts();
  return total;
}

/**
 * The Bot API never reports deleted posts, so ask Telegram (MTProto) which
 * posts still exist and remove entries for the ones that don't. Refuses to
 * remove more than half the library at once (e.g. if the bot lost access).
 */
async function pruneDeletedPosts(): Promise<PruneReport> {
  const nothing = { removed: [], removedSubtitles: [] };
  if (!isMtprotoConfigured()) return { enabled: false, ...nothing };
  try {
    const entries = await listTelegramMedia();
    const gone: typeof entries = [];
    const goneSubtitles: { entry: (typeof entries)[number]; messageIds: number[] }[] = [];
    const notes: string[] = [];
    for (const [chatId, items] of Map.groupBy(entries, (entry) => entry.chatId)) {
      // Subtitle replies live in the same channel as their video.
      const messageIds = [
        ...new Set(items.flatMap((item) => [item.messageId, ...item.partMessageIds, ...item.subtitles.map((s) => s.messageId)])),
      ];
      const deleted = new Set(await findDeletedMessages(chatId, messageIds));
      // Every post "missing" almost always means lost access, not deletion.
      if (deleted.size === messageIds.length) {
        notes.push(`All ${messageIds.length} post(s) in channel ${chatId} look deleted — skipped. Check the bot is still a channel admin.`);
        continue;
      }
      for (const item of items) {
        // A split video is unplayable without every part.
        if (deleted.has(item.messageId) || item.partMessageIds.some((id) => deleted.has(id))) gone.push(item);
        else {
          const subtitleIds = item.subtitles.map((s) => s.messageId).filter((id) => deleted.has(id));
          if (subtitleIds.length) goneSubtitles.push({ entry: item, messageIds: subtitleIds });
        }
      }
    }
    if (notes.length) return { enabled: true, ...nothing, skipped: notes.join(" ") };
    if (gone.length > 3 && gone.length > entries.length / 2) {
      return {
        enabled: true,
        ...nothing,
        skipped: `${gone.length} of ${entries.length} posts look deleted — removed nothing. Check the bot is still a channel admin.`,
      };
    }
    await deleteMedia(gone.map((item) => item.id));
    await Promise.all(goneSubtitles.map(({ entry, messageIds }) => detachSubtitles(entry.id, messageIds)));
    return {
      enabled: true,
      removed: gone.map((item) => item.title),
      removedSubtitles: goneSubtitles.flatMap(({ entry, messageIds }) =>
        entry.subtitles.filter((s) => messageIds.includes(s.messageId)).map((s) => `${entry.title} — ${s.label}`),
      ),
    };
  } catch (error) {
    console.warn("[telegram] could not check for deleted posts", error);
    return { enabled: true, ...nothing, skipped: "Couldn't reach Telegram to check for deleted posts." };
  }
}
