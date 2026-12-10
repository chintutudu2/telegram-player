// Upload one movie to the Telegram channel with its caption and subtitle
// replies — then update the app's catalog (Firebase) and check it arrived.
//
// Runs on the owner's laptop only (not on the server). For series, see
// upload-series.mjs. Shared parts live in lib/upload-common.mjs.
//
//   npm run upload-movie -- login         once (same sign-in as upload-series)
//
//   npm run upload-movie -- ~/Downloads/"Vacation (2015)" --dry-run
//
//   …same without --dry-run to post. Add --subs <folder> when the subtitles
//   came as separate files.
//
// The path can be the movie's folder (the largest video in it is used;
// "sample"/"trailer" files are ignored) or the video file itself.
//
// Title and genres come from TMDB: the name and year are read from the folder
// name (else the file name, e.g. "Vacation.2015.1080p.BluRay.x264"), and the
// best match gives the exact title, year and up to 3 genres. Before posting it
// asks to confirm them (TMDB can pick the wrong movie).
//
// Options:
//   --title "Name (Year)"   set the title yourself (genres are still looked up)
//   --category "A, B"       set the genres yourself, e.g. "Comedy, Adventure"
//   --yes                   don't ask to confirm what TMDB found
//   --subs <folder>         separate subtitle files (.srt/.vtt, sub-folders too).
//                           Leave out when there are none.
//   --sub-lang English      subtitle name when a file doesn't say its language (default English)
//   --sub-langs en          subtitle languages to upload: codes or names, comma-separated
//                           (e.g. en,hi), or "all". Default: English only.
//   --dry-run               show the caption and subtitles; post nothing
//   --no-sync               don't update/check the catalog at the end
//   --app-url <url>         app to sync and check (default https://$DEPLOY_DOMAIN)
//   --keep-ready            don't delete the ready/ folder after a complete upload
//
// Steps:
//   1. prepare-videos.sh on the movie file: a browser-ready MP4 in <folder>/ready/,
//      subtitles inside the file extracted as .vtt.
//   2. Caption:  Title (Year) | Movie | Category | 1h 39m   (duration from the file),
//      checked with the app's caption parser.
//   3. Posts the video as a file (never recompressed, with a thumbnail), then
//      replies with its subtitle(s): one per language, the largest file; separate
//      files (--subs) win over extracted ones; files under 1 KB are skipped.
//   4. Runs the catalog sync and checks the movie (and its subtitles) is in the app.
//   5. Deletes the ready/ folder once that's confirmed.
//   Skipped if the movie is already in the app. Progress is saved in
//   <ready>/.telegram-upload.json, so it's safe to run again after a dropped connection.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { normalizeCategory } from "../src/config/categories.ts";
import { formatDurationSeconds, parseCaption } from "../src/services/telegram/caption.parser.ts";
import {
  appRequest,
  checkParts,
  cleanUp,
  confirm,
  confirmInApp,
  expandHome,
  extractedSubtitles,
  fail,
  handleAccountCommand,
  isPartFile,
  loadState,
  needsPosting,
  parseArgs,
  partsFor,
  pickSubtitles,
  postAll,
  prepare,
  printPlan,
  probe,
  requireTitleAndCategory,
  resolveTitleAndCategory,
  runSync,
  stateFileIn,
  SUBTITLE_FILE_RE,
  tmdb,
  VIDEO_FILE_RE,
  walk,
} from "./lib/upload-common.mjs";

const largest = (paths) => paths.toSorted((a, b) => statSync(b).size - statSync(a).size)[0];

/** The movie's video file, from a folder (largest non-sample video) or the file itself. */
function findMovie(input) {
  if (statSync(input).isFile()) {
    if (!VIDEO_FILE_RE.test(input)) fail(`Not a video file: ${input}`);
    return input;
  }
  const videos = readdirSync(input)
    .filter((name) => !name.startsWith(".") && VIDEO_FILE_RE.test(name) && !/\b(sample|trailer)\b/i.test(name))
    .map((name) => join(input, name));
  if (videos.length === 0) fail(`No video file in ${input}.`);
  const movie = largest(videos);
  if (videos.length > 1) {
    console.warn(`⚠ ${videos.length} videos in the folder: using the largest, ${basename(movie)}. Pass the file itself to pick another.`);
  }
  return movie;
}

/** The movie in the app with this title and year, or null. Throws if the app can't be read. */
async function movieInApp(options, name, year) {
  const results = await appRequest(options.appUrl, `/api/media?scope=movie&query=${encodeURIComponent(name)}`);
  return (
    (results ?? []).find(
      (m) => m.title.toLowerCase() === name.toLowerCase() && (year === null || m.releaseYear === year),
    ) ?? null
  );
}

// --- Title and genres from TMDB ----------------------------------------------------------

/** The best TMDB match for a guessed title: { title: "Name (Year)", category: "A, B" }, or null. */
async function lookupMovie(guess) {
  const search = async (year) =>
    (await tmdb("/search/movie", { query: guess.title, primary_release_year: year ?? undefined }))?.results ?? [];
  const results = guess.year ? await search(guess.year) : [];
  const match = results[0] ?? (await search(null))[0];
  if (!match) return null;
  const movie = await tmdb(`/movie/${match.id}`);
  const year = (movie?.release_date ?? match.release_date ?? "").slice(0, 4);
  const genres = (movie?.genres ?? [])
    .filter((genre) => genre.name !== "TV Movie") // a format, not a genre
    .map((genre) => normalizeCategory(genre.name)) // "Science Fiction" → "Sci-Fi"
    .slice(0, 3);
  return {
    title: `${(movie?.title ?? match.title).replace(/\|/g, "-")}${year ? ` (${year})` : ""}`,
    category: genres.join(", "),
  };
}

// --- Main -------------------------------------------------------------------------

const { command, options } = parseArgs(process.argv.slice(2));
if (!command) {
  fail('Usage: npm run upload-movie -- <movie folder or file> [--title "Name (Year)"] [--category "A, B"] [--subs <folder>] [--dry-run]   (or: login, logout)');
}
await handleAccountCommand(command);

const input = expandHome(command);
if (!existsSync(input)) fail(`Not found: ${input}`);

// A ready/ folder from an earlier run is used as is; otherwise prepare the movie file.
const isReady = basename(input) === "ready" && statSync(input).isDirectory();
const movieFile = isReady ? null : findMovie(input);

// Title and genres: as given, or looked up on TMDB from the name of what was
// passed (the movie's folder, or the file itself) first, then the other one.
const inputIsFile = statSync(input).isFile();
const folderName = basename(isReady || inputIsFile ? dirname(input) : input);
const fileName = movieFile ? basename(movieFile) : null;
const names = (inputIsFile ? [fileName, folderName] : [folderName, fileName]).filter(Boolean);
const fromTmdb = await resolveTitleAndCategory(options, names, lookupMovie, "movie");
requireTitleAndCategory(options, { title: "Vacation (2015)", category: "Comedy, Adventure" });

const readyDir = isReady ? input : prepare(movieFile, options);
const videos = readdirSync(readyDir).filter((name) => !name.startsWith(".") && /\.mp4$/i.test(name) && !isPartFile(name));
if (videos.length === 0) fail(`No .mp4 in ${readyDir}.`);
const videoName = isReady
  ? basename(largest(videos.map((name) => join(readyDir, name))))
  : `${basename(movieFile).replace(VIDEO_FILE_RE, "")}.mp4`;
if (!videos.includes(videoName)) fail(`Expected ${videoName} in ${readyDir}.`);

// Caption, checked with the app's own parser.
const path = join(readyDir, videoName);
const { duration, width, height } = probe(path);
const fields = [options.title, "Movie", options.category];
if (duration >= 60) fields.push(formatDurationSeconds(duration));
const caption = fields.join(" | ");
const parsed = parseCaption(caption);
const name = options.title.replace(/\s*\(\d{4}\)\s*$/, "").trim();
const year = Number(/\((\d{4})\)\s*$/.exec(options.title)?.[1]) || null;
if (!parsed.ok || parsed.value.type !== "movie" || parsed.value.title !== name) {
  fail(`Caption "${caption}" doesn't read back correctly${parsed.ok ? "" : ` (${parsed.reason})`}.`);
}

// Subtitles: separate files (--subs) and ones extracted from the video.
let separate = [];
if (options.subs) {
  if (!existsSync(options.subs) || !statSync(options.subs).isDirectory()) fail(`Subtitle folder not found: ${options.subs}`);
  separate = walk(options.subs, [readyDir]).filter((file) => SUBTITLE_FILE_RE.test(file));
  if (separate.length === 0) console.warn(`⚠ No .srt/.vtt files in ${options.subs}.`);
}
const item = {
  name: videoName,
  path,
  parts: partsFor(path, videoName),
  caption,
  duration,
  width,
  height,
  subtitles: pickSubtitles(separate, extractedSubtitles(readyDir, videoName), options.subLang, options.subLangs),
};

const stateFile = stateFileIn(readyDir);
const state = loadState(stateFile);

// Already in the app (posted by hand, or by an earlier run whose progress file is gone)?
let existing = null;
try {
  existing = state[item.name]?.messageId ? null : await movieInApp(options, name, year);
} catch (error) {
  console.warn(`⚠ Couldn't check ${options.appUrl} for the movie (${error.message}).`);
}
if (existing) {
  console.log(`ℹ ${options.title} is already in the app — nothing to upload.`);
  console.log("  To replace it, delete its post in the channel, run npm run sync -- --url <app>, then run this again.");
  process.exit(0);
}

const pending = needsPosting(item, state) ? [item] : [];
console.log(pending.length ? "\nTo post:\n" : `\n${options.title} is already posted.`);
printPlan(pending);
if (options.dryRun) {
  console.log("\nDry run: nothing was posted.");
  process.exit(0);
}
// TMDB can pick the wrong movie (remakes, same names): check before posting.
if (pending.length && fromTmdb && !options.yes && !(await confirm(`\nPost it as "${options.title}" (${options.category})?`))) {
  console.log('Nothing was posted. Run again with --title "Name (Year)" (and --category) to set them yourself.');
  process.exit(0);
}

await postAll(pending, state, stateFile);

let complete = false;
if (options.sync) {
  await runSync(options.appUrl);
  complete = await confirmInApp(async () => {
    const movie = await movieInApp(options, name, year);
    if (!movie) return [`${options.title}: not in the app`];
    const details = await appRequest(options.appUrl, `/api/media/movie/${movie.sourceId}`);
    return [
      ...((details?.subtitles?.length ?? 0) < item.subtitles.length ? [`${options.title}: subtitles missing`] : []),
      ...(await checkParts(options.appUrl, item, details?.streamUrl, options.title)),
    ];
  }, `${options.title} is in the app${item.parts ? `, all ${item.parts.length} parts playing as one` : ""}${item.subtitles.length ? ", with its subtitles" : ""}`);
}
cleanUp(readyDir, input, options, complete);
process.exit(0);
