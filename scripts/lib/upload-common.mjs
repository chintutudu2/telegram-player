// Shared by upload-series.mjs and upload-movie.mjs: signing in to Telegram as
// the owner, preparing files, picking subtitles, posting a video with its
// subtitle replies, resumable progress, and talking to the app.
//
// Runs on the owner's laptop only (not on the server).

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { Api, Logger, sessions, TelegramClient } from "telegram";
import {
  ISO_639_2,
  lookupLanguage,
  parseSubtitleLanguage,
  SUBTITLE_FILE_RE,
} from "../../src/services/telegram/subtitle.parser.ts";

export { SUBTITLE_FILE_RE };

const SESSION_FILE =
  process.env.TELEGRAM_USER_SESSION_FILE || join(homedir(), ".config", "telegram-player", "session");
const STATE_NAME = ".telegram-upload.json";
const MIN_SUBTITLE_BYTES = 1024;
const SCRIPTS_DIR = resolve(dirname(new URL(import.meta.url).pathname), "..");

export const fail = (message) => {
  console.error(`✖ ${message}`);
  process.exit(1);
};
export const expandHome = (path) => resolve(path.replace(/^~(?=$|\/)/, homedir()));
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

if (existsSync("/.dockerenv")) fail("This script runs on your laptop, not on the server.");

// --- Arguments ----------------------------------------------------------------

/** Options shared by both scripts; the first non-option argument is the command/path. */
export function parseArgs(argv) {
  const options = { dryRun: false, sync: true, subLang: "English" };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => argv[++i] ?? fail(`Missing value for ${arg}.`);
    if (arg === "--title") options.title = value().trim();
    else if (arg === "--category") options.category = value().trim();
    else if (arg === "--subs") options.subs = expandHome(value());
    else if (arg === "--sub-lang") options.subLang = value().trim();
    else if (arg === "--sub-langs") options.subLangs = parseLanguages(value());
    else if (arg === "--app-url") options.appUrl = value().trim().replace(/\/+$/, "");
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-sync") options.sync = false;
    else if (arg === "--keep-ready") options.keepReady = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg.startsWith("--")) fail(`Unknown option ${arg}.`);
    else positional.push(arg);
  }
  options.appUrl ??= `https://${process.env.DEPLOY_DOMAIN?.trim() || "tplayer.ccodes.in"}`;
  options.subLangs ??= parseLanguages("en");
  return { command: positional[0], options };
}

/**
 * --sub-langs "en,hi" / "English, Hindi" / "all" → a Set of ISO 639-1 codes
 * (null = every language).
 */
function parseLanguages(text) {
  if (/^\s*all\s*$/i.test(text)) return null;
  const codes = text.split(/[\s,]+/).filter(Boolean).map((token) => {
    const language = lookupLanguage(token);
    if (!language?.lang) fail(`Unknown subtitle language "${token}" in --sub-langs (use codes like en,hi or names like English).`);
    return language.lang;
  });
  return new Set(codes);
}

/** The wanted languages as prepare-videos.sh's SUB_LANGS: both code styles ("en,eng"). */
const subLangsForPrepare = (wanted) =>
  wanted
    ? [...wanted].flatMap((code) => [code, ...Object.keys(ISO_639_2).filter((three) => ISO_639_2[three] === code)]).join(",")
    : "all";

/** Title/category checks shared by both scripts. */
export function requireTitleAndCategory(options, example) {
  if (!options.title) fail(`Missing --title, e.g. --title "${example.title}".`);
  if (!options.category) fail(`Missing --category, e.g. --category "${example.category}".`);
  if (!/\(\d{4}\)\s*$/.test(options.title)) {
    console.warn(`⚠ Add the year to --title, e.g. "${example.title}" — TMDB matches are much better with it.`);
  }
}

// --- Telegram client ------------------------------------------------------------

function makeClient(sessionString) {
  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash) {
    fail("Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env.local (from my.telegram.org).");
  }
  const client = new TelegramClient(new sessions.StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 10,
    floodSleepThreshold: 600, // wait out Telegram's rate limits instead of failing
    baseLogger: new Logger("none"),
  });
  client.setParseMode(undefined); // captions are plain text (titles may contain * or _)
  return client;
}

const savedSession = () => (existsSync(SESSION_FILE) ? readFileSync(SESSION_FILE, "utf8").trim() : "");

function ask(question, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    rl._writeToOutput = (text) => {
      if (text.startsWith(question)) rl.output.write(text);
    };
  }
  return new Promise((done) =>
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      done(answer.trim());
    }),
  );
}

async function login() {
  const client = makeClient("");
  await client.start({
    phoneNumber: () => ask("Phone number (with country code, e.g. +91…): "),
    phoneCode: () => ask("Code Telegram just sent you (in the Telegram app): "),
    password: () => ask("Two-step verification password: ", { hidden: true }),
    onError: (error) => console.error(`✖ ${error.message}`),
  });
  mkdirSync(dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(SESSION_FILE, client.session.save(), { mode: 0o600 });
  chmodSync(SESSION_FILE, 0o600);
  const me = await client.getMe();
  console.log(`✔ Signed in as ${me.firstName ?? ""}${me.username ? ` (@${me.username})` : ""}. Session saved to ${SESSION_FILE}`);
  await client.disconnect();
}

async function logout() {
  const session = savedSession();
  if (!session) return console.log("ℹ Not signed in.");
  const client = makeClient(session);
  try {
    await client.connect();
    await client.invoke(new Api.auth.LogOut());
  } catch {
    // Already revoked (e.g. from Telegram's Devices list); just delete the file.
  }
  rmSync(SESSION_FILE, { force: true });
  console.log("✔ Signed out and deleted the session file.");
  await client.disconnect().catch(() => {});
}

/** Handles `login` / `logout` (one session shared by both scripts); exits if it did. */
export async function handleAccountCommand(command) {
  if (command === "login") await login();
  else if (command === "logout") await logout();
  else return;
  process.exit(0);
}

async function connect() {
  const session = savedSession();
  if (!session) fail("Not signed in. Run: npm run upload-series -- login");
  const client = makeClient(session);
  await client.connect();
  if (!(await client.checkAuthorization())) {
    fail("The saved session expired or was revoked. Run: npm run upload-series -- login");
  }
  return client;
}

async function resolveChannel(client) {
  const id = Number((process.env.TELEGRAM_CHANNEL_ID ?? "").split(",")[0]?.trim());
  if (!Number.isSafeInteger(id) || id === 0) fail("Set TELEGRAM_CHANNEL_ID in .env.local.");
  try {
    return await client.getEntity(id);
  } catch {
    await client.getDialogs({ limit: 500 }); // a fresh session knows no chats yet
    try {
      return await client.getEntity(id);
    } catch {
      fail(`Your account can't see channel ${id}. Make sure you're an admin of it.`);
    }
  }
}

/** Asks a yes/no question (Enter = yes). Without a terminal (e.g. piped), answers yes. */
export async function confirm(question) {
  if (!process.stdin.isTTY) return true;
  return !/^n/i.test(await ask(`${question} [Y/n] `));
}

// --- TMDB ---------------------------------------------------------------------------

/** GET from TMDB with the app's credentials; null when TMDB isn't set up or the request fails. */
export async function tmdb(path, params = {}) {
  const token = process.env.TMDB_ACCESS_TOKEN?.trim();
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!token && !apiKey) return null;
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  for (const [key, value] of Object.entries({ language: "en-US", ...params })) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  if (!token) url.searchParams.set("api_key", apiKey);
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? response.json() : null;
  } catch {
    return null;
  }
}

// --- Files ------------------------------------------------------------------------

export const VIDEO_FILE_RE = /\.(mp4|mkv|mov|m4v|avi|webm)$/i;

/** Release-name junk that ends a title ("Pilot 1080p WEB-DL x264", "Vacation 2015 BluRay"). */
export const JUNK_RE =
  /[[(]|\b(480p|576p|720p|1080p|2160p|4k|uhd|web|webrip|web-dl|webdl|hdtv|hdrip|bluray|blu-ray|brrip|bdrip|dvdrip|x264|x265|h264|h265|hevc|avc|aac|ac3|eac3|ddp|dd5|10bit|proper|repack|amzn|nf|hulu|dsnp|internal)\b/i;

// --- Title and genres from TMDB -------------------------------------------------------------

/**
 * A title and year read from a folder or file name: "Vacation (2015)",
 * "Vacation.2015.1080p.BluRay.x264", "Blade Runner 2049 (2017)". The year is
 * the last one in the name (so a year that's part of the title stays in it).
 */
export function guessFromName(fileOrFolder) {
  let text = fileOrFolder.replace(VIDEO_FILE_RE, "");
  if (!/\s/.test(text)) text = text.replace(/[._]/g, " ");
  const years = [...text.matchAll(/(?:^|[\s([])((?:19|20)\d{2})(?=$|[\s)\]])/g)].filter((m) => m.index > 0);
  const year = years.at(-1);
  let title = year ? text.slice(0, year.index) : text;
  const junk = JUNK_RE.exec(title);
  if (junk && junk.index > 0) title = title.slice(0, junk.index);
  title = title.replace(/\s+/g, " ").replace(/^[\s\-–—:.([]+|[\s\-–—:.([]+$/g, "");
  return title ? { title, year: year ? Number(year[1]) : null } : null;
}

/**
 * Fills in --title / --category from TMDB when they weren't given. `names` are
 * folder/file names to read the title from, best first; `lookup(guess)` finds
 * the match ({ title: "Name (Year)", category: "A, B", ...extra }) or null.
 * Returns what came from TMDB (null if nothing did), plus the match itself.
 */
export async function resolveTitleAndCategory(options, names, lookup, kind) {
  if (options.title && options.category) return null;
  if (!process.env.TMDB_ACCESS_TOKEN?.trim() && !process.env.TMDB_API_KEY?.trim()) {
    fail('TMDB isn\'t set up (TMDB_ACCESS_TOKEN in .env.local), so give --title "Name (Year)" and --category "A, B".');
  }
  const guesses = options.title
    ? [{ title: options.title.replace(/\s*\(\d{4}\)\s*$/, ""), year: Number(/\((\d{4})\)\s*$/.exec(options.title)?.[1]) || null }]
    : names.map(guessFromName).filter(Boolean);
  for (const guess of guesses) {
    const found = await lookup(guess);
    if (!found) continue;
    const fromTmdb = { title: !options.title, category: !options.category && Boolean(found.category), match: found };
    options.title ??= found.title;
    if (!options.category && found.category) options.category = found.category;
    if (!options.category) fail(`TMDB has no genres for ${options.title}. Give --category "A, B".`);
    const what = [fromTmdb.title && `title "${options.title}"`, fromTmdb.category && `genres "${options.category}"`];
    if (what.some(Boolean)) console.log(`ℹ From TMDB: ${what.filter(Boolean).join(", ")}`);
    return fromTmdb.title || fromTmdb.category ? fromTmdb : null;
  }
  fail(
    `Couldn't find ${guesses[0] ? `"${guesses[0].title}"` : `this ${kind}`} on TMDB. ` +
      'Give --title "Name (Year)" and --category "A, B" yourself.',
  );
}

/** Every file under `dir` (hidden files and any folder named in `skip` left out). */
export function walk(dir, skip = []) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name.startsWith(".") || skip.includes(path)) return [];
    return entry.isDirectory() ? walk(path, skip) : [path];
  });
}

/**
 * Runs prepare-videos.sh on a folder or a single video file; returns the
 * ready/ folder. A path that already is a ready/ folder is used as is.
 */
export function prepare(target, options) {
  if (basename(target) === "ready" && statSync(target).isDirectory()) return target;
  const prepared = spawnSync("bash", [join(SCRIPTS_DIR, "prepare-videos.sh"), target], {
    stdio: "inherit",
    env: { ...process.env, FROM_UPLOAD_SCRIPT: "1", SUB_LANGS: subLangsForPrepare(options.subLangs) },
  });
  if (prepared.status !== 0) fail("prepare-videos.sh failed (see above).");
  return join(statSync(target).isDirectory() ? target : dirname(target), "ready");
}

export function probe(file) {
  const result = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file],
    { encoding: "utf8" },
  );
  const data = JSON.parse(result.stdout || "{}");
  return {
    duration: Math.round(Number(data.format?.duration) || 0),
    width: data.streams?.[0]?.width ?? 0,
    height: data.streams?.[0]?.height ?? 0,
  };
}

// --- Subtitles ----------------------------------------------------------------------

/**
 * Language of a separate subtitle file: the last name part ("….en.srt",
 * "….English.srt"), else a language name anywhere ("2_English.srt").
 * Two-letter codes only count as the last part ("It" is also a word).
 */
function languageOfFile(name) {
  const tokens = name.replace(SUBTITLE_FILE_RE, "").split(/[\s._\-()[\]]+/).filter(Boolean);
  const last = tokens.at(-1);
  if (last && lookupLanguage(last)) return lookupLanguage(last);
  for (const token of tokens.toReversed()) {
    if (token.length > 3 && lookupLanguage(token)) return lookupLanguage(token);
  }
  return null;
}

/** Subtitle files extracted next to a prepared video (`<stem>.<lang>.vtt`). */
export function extractedSubtitles(readyDir, videoName) {
  const stem = videoName.replace(/\.mp4$/i, "");
  return readdirSync(readyDir)
    .filter((file) => file.startsWith(`${stem}.`) && SUBTITLE_FILE_RE.test(file))
    .map((file) => join(readyDir, file));
}

/**
 * One subtitle per wanted language (`wanted`: Set of ISO 639-1 codes, null =
 * all): separate files (--subs) before ones extracted from the video, regular
 * before SDH, then the largest. Tiny files ("forced" tracks) are skipped.
 */
export function pickSubtitles(separate, extracted, fallbackLabel, wanted = null) {
  const best = new Map();
  const fallback = lookupLanguage(fallbackLabel);
  const consider = (path, language, rank) => {
    const size = statSync(path).size;
    if (size < MIN_SUBTITLE_BYTES) return;
    const lang = language?.lang ?? fallback?.lang ?? null;
    if (wanted && lang && !wanted.has(lang)) return;
    // SDH ("[door creaks]" captions) only when there's no regular file. Not "hi": that's Hindi.
    if (/(^|[\s._-])(sdh|cc)([\s._-]|$)/i.test(basename(path).replace(SUBTITLE_FILE_RE, ""))) rank -= 0.5;
    const label = language?.label ?? fallbackLabel;
    const key = language?.lang ?? label.toLowerCase();
    const current = best.get(key);
    if (!current || rank > current.rank || (rank === current.rank && size > current.size)) {
      best.set(key, { path, name: basename(path), label, size, rank });
    }
  };
  for (const path of separate) consider(path, languageOfFile(basename(path)), 2);
  for (const path of extracted) {
    const detected = parseSubtitleLanguage(undefined, basename(path));
    consider(path, detected.lang ? detected : null, 1);
  }
  return [...best.values()];
}

// --- Videos over 2 GB ---------------------------------------------------------------
//
// Telegram takes files up to 2000 MB (without Premium). A bigger MP4 is cut
// into byte-exact parts: part 1 is posted with the caption, parts 2… reply to
// it, and the app streams them back as one file, so playback is seamless.
// Parts are 1900 MB, a whole number of the 512 KB pieces streaming reads, so
// no read ever spans two parts.

const MIB = 1024 * 1024;
const PART_LIMIT = 2000 * MIB;
const PART_SIZE = 1900 * MIB;
const PART_FILE_RE = /\.part\d+of\d+\.mp4$/i;

/** A part file left by an interrupted upload, not a video of its own. */
export const isPartFile = (name) => PART_FILE_RE.test(name);

/** The parts a video is posted as, or null when it fits in one Telegram file. */
export function partsFor(path, name) {
  const size = statSync(path).size;
  if (size <= PART_LIMIT) return null;
  const count = Math.ceil(size / PART_SIZE);
  const stem = name.replace(/\.mp4$/i, "");
  return Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    name: `${stem}.part${i + 1}of${count}.mp4`,
    path: join(dirname(path), `${stem}.part${i + 1}of${count}.mp4`),
    start: i * PART_SIZE,
    size: Math.min(PART_SIZE, size - i * PART_SIZE),
  }));
}

/** Cuts one part out of the full MP4 (skipped if already cut). */
export async function writePart(source, part) {
  if (existsSync(part.path) && statSync(part.path).size === part.size) return;
  await pipeline(
    createReadStream(source, { start: part.start, end: part.start + part.size - 1 }),
    createWriteStream(part.path),
  );
}

const formatSize = (bytes) => (bytes >= 1000 * MIB ? `${(bytes / 1024 / MIB).toFixed(1)} GB` : `${Math.round(bytes / MIB)} MB`);

/** Prints each video's caption and subtitles (the dry-run preview). */
export function printPlan(items, { note = () => "" } = {}) {
  for (const item of items) {
    console.log(`• ${item.name}`);
    console.log(`   caption:  ${item.caption}${note(item)}`);
    if (item.parts) {
      console.log(`   over 2 GB (${formatSize(statSync(item.path).size)}): posted as ${item.parts.length} parts, played as one`);
    }
    if (item.subtitles.length === 0) console.log("   subtitle: none");
    for (const s of item.subtitles) console.log(`   subtitle: ${s.name}  →  reply captioned "${s.label}"`);
  }
}

// --- Progress (resumable) -------------------------------------------------------------

export const stateFileIn = (readyDir) => join(readyDir, STATE_NAME);
export const loadState = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const saveState = (file, state) => writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

/** True if this video or any of its subtitles still needs posting. */
export const needsPosting = (item, state) => {
  const entry = state[item.name];
  return (
    !entry?.messageId ||
    (item.parts ?? []).slice(1).some((part) => !entry.parts?.[part.name]) ||
    item.subtitles.some((s) => !entry.subtitles?.[s.name])
  );
};

// --- Posting ------------------------------------------------------------------------

function makeThumbnail(item) {
  const out = join(tmpdir(), `tplayer-thumb-${process.pid}.jpg`);
  const at = Math.min(Math.max(item.duration * 0.1, 1), 300);
  const result = spawnSync("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-y", "-ss", String(at), "-i", item.path, "-frames:v", "1",
    "-vf", "scale=320:320:force_original_aspect_ratio=decrease", "-q:v", "6", out,
  ]);
  return result.status === 0 && existsSync(out) ? out : null;
}

function progress(label) {
  let last = -1;
  return (fraction) => {
    const percent = Math.floor(fraction * 100);
    if (percent === last) return;
    last = percent;
    if (process.stdout.isTTY) process.stdout.write(`\r   ${label} ${percent}%   `);
    else if (percent % 25 === 0) console.log(`   ${label} ${percent}%`);
  };
}

/**
 * Posts one video as a file (part 1 of it, when it's over 2 GB), then
 * replies with its remaining parts, then with each of its subtitles.
 */
async function postVideo(client, channel, item, entry) {
  const [firstPart, ...moreParts] = item.parts ?? [];
  const count = item.parts?.length ?? 1;

  if (!entry.messageId) {
    if (firstPart) await writePart(item.path, firstPart);
    const thumb = item.width && item.height ? makeThumbnail(item) : null;
    const message = await client.sendFile(channel, {
      file: firstPart?.path ?? item.path,
      caption: item.caption,
      forceDocument: true, // sent "as file": never recompressed
      workers: 8,
      ...(thumb && { thumb }),
      attributes: [
        new Api.DocumentAttributeFilename({ fileName: firstPart?.name ?? item.name }),
        ...(thumb
          ? [new Api.DocumentAttributeVideo({ duration: item.duration, w: item.width, h: item.height, supportsStreaming: true })]
          : []),
      ],
      progressCallback: progress(firstPart ? `uploading part 1 of ${count}` : "uploading"),
    });
    if (thumb) rmSync(thumb, { force: true });
    if (firstPart) rmSync(firstPart.path, { force: true });
    if (process.stdout.isTTY) process.stdout.write("\r");
    entry.messageId = message.id;
    console.log(`   ✔ ${firstPart ? `part 1 of ${count}` : "video"} posted                    `);
  }

  entry.parts ??= {};
  for (const part of moreParts) {
    if (entry.parts[part.name]) continue;
    await writePart(item.path, part);
    const reply = await client.sendFile(channel, {
      file: part.path,
      caption: `Part ${part.index} of ${count}`,
      forceDocument: true,
      workers: 8,
      replyTo: entry.messageId,
      attributes: [new Api.DocumentAttributeFilename({ fileName: part.name })],
      progressCallback: progress(`uploading part ${part.index} of ${count}`),
    });
    rmSync(part.path, { force: true });
    if (process.stdout.isTTY) process.stdout.write("\r");
    entry.parts[part.name] = reply.id;
    console.log(`   ✔ part ${part.index} of ${count} posted                    `);
  }

  entry.subtitles ??= {};
  for (const subtitle of item.subtitles) {
    if (entry.subtitles[subtitle.name]) continue;
    const reply = await client.sendFile(channel, {
      file: subtitle.path,
      caption: subtitle.label,
      forceDocument: true,
      replyTo: entry.messageId,
      attributes: [new Api.DocumentAttributeFilename({ fileName: subtitle.name })],
    });
    entry.subtitles[subtitle.name] = reply.id;
    console.log(`   ✔ ${subtitle.label} subtitles replied`);
  }
  if (item.subtitles.length === 0) console.log("   – no subtitles");
}

/** Posts each item in order (video, then its subtitle replies), saving progress after each. */
export async function postAll(items, state, stateFile) {
  if (items.length === 0) return;
  const client = await connect();
  const channel = await resolveChannel(client);
  try {
    for (const [index, item] of items.entries()) {
      console.log(`\n→ [${index + 1}/${items.length}] ${item.caption}`);
      const entry = (state[item.name] ??= {});
      try {
        await postVideo(client, channel, item, entry);
      } finally {
        saveState(stateFile, state); // keep progress even if this one failed halfway
      }
    }
  } catch (error) {
    fail(`Upload stopped: ${error.message}\n  Run the same command again to continue where it stopped.`);
  }
  await client.disconnect();
  console.log(`\n✔ Posted ${items.length} video(s).`);
}

// --- The app ------------------------------------------------------------------------

/** Calls the app's API with the TELEGRAM_SYNC_SECRET service token. */
export async function appRequest(appUrl, path, init = {}) {
  const secret = process.env.TELEGRAM_SYNC_SECRET?.trim();
  if (!secret) throw new Error("TELEGRAM_SYNC_SECRET is not set in .env.local.");
  const response = await fetch(`${appUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(120_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error(body?.error?.message ?? `HTTP ${response.status}`), { status: response.status });
  }
  return body?.data;
}

/** How many bytes the app streams for a video (its Content-Range total), or null. */
async function streamedSize(appUrl, streamUrl) {
  const response = await fetch(new URL(streamUrl, appUrl), {
    headers: { Authorization: `Bearer ${process.env.TELEGRAM_SYNC_SECRET?.trim()}`, Range: "bytes=0-0" },
    signal: AbortSignal.timeout(60_000),
  });
  await response.body?.cancel();
  const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
  return total ? Number(total) : null;
}

/**
 * Problems with a split video in the app: it should stream as one file the
 * size of the local MP4. Fewer bytes means a part wasn't attached.
 */
export async function checkParts(appUrl, item, streamUrl, label) {
  if (!item.parts || !streamUrl) return [];
  const expected = statSync(item.path).size;
  const actual = await streamedSize(appUrl, streamUrl);
  return actual === expected
    ? []
    : [`${label}: only ${actual ? formatSize(actual) : "part"} of ${formatSize(expected)} plays — a part isn't attached`];
}

/** Runs the catalog sync (posters, deleted posts; pulls posts when no webhook is set). */
export async function runSync(appUrl) {
  console.log(`\n→ Updating the catalog on ${appUrl}`);
  try {
    const report = await appRequest(appUrl, "/api/telegram/sync", { method: "POST" });
    if (report.webhookActive) console.log("   ✔ webhook active: uploads were added as they were posted");
    else console.log(`   ✔ added ${report.saved.length} video(s) and ${report.subtitles?.length ?? 0} subtitle(s)`);
    for (const item of report.skipped ?? []) console.log(`   ⚠ update ${item.updateId}: ${item.reason}`);
    if (report.enrichment?.enriched?.length) console.log(`   ✔ posters added: ${report.enrichment.enriched.join(", ")}`);
  } catch (error) {
    console.log(`   ⚠ sync failed: ${error.message}`);
  }
}

/**
 * Retries `findMissing` (returns a list of problems) for ~30 s while webhook
 * deliveries land, then reports. Returns true when nothing is missing.
 */
export async function confirmInApp(findMissing, okMessage) {
  let missing = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await sleep(5_000);
    try {
      missing = await findMissing();
    } catch (error) {
      missing = [`couldn't read it from the app (${error.message})`];
    }
    if (missing.length === 0) break;
  }
  if (missing.length === 0) {
    console.log(`   ✔ ${okMessage}`);
    return true;
  }
  console.log("   ⚠ not everything is in the app yet:");
  for (const line of missing) console.log(`     – ${line}`);
  console.log("   Wait a minute and re-run the same command: what's posted is skipped, only the check runs again.");
  return false;
}

/** Deletes the ready/ folder once everything is confirmed in the app. */
export function cleanUp(readyDir, input, options, complete) {
  if (readyDir === input) return; // the ready/ folder itself was given: leave it alone
  if (complete && !options.keepReady) {
    rmSync(readyDir, { recursive: true, force: true });
    console.log(`   ✔ deleted ${readyDir}`);
  } else if (!complete && options.sync) {
    console.log(`   ℹ kept ${readyDir} (not everything is confirmed in the app yet)`);
  }
}
