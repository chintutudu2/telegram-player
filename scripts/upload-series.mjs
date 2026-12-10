// Upload one season folder of a series to the Telegram channel, episode by
// episode, with captions and subtitle replies — then update the app's
// catalog (Firebase) and check every episode arrived.
//
// Runs on the owner's laptop only (not on the server). For movies, see
// upload-movie.mjs. Shared parts live in lib/upload-common.mjs.
//
//   npm run upload-series -- login        once: sign in to YOUR Telegram account
//
//   npm run upload-series -- ~/Downloads/"American Dad! (2005)"/"Season 1" --dry-run
//
//   …same without --dry-run to post. Add --subs <folder> when the subtitles
//   came as separate files.
//
//   npm run upload-series -- logout       sign this script out, delete its session
//
// Options:
//   --title "Name (Year)"   set the title yourself; it must be identical for every season
//                           (that's how episodes group). Default: from TMDB, see below.
//   --category "A, B"       set the genres yourself, e.g. "Animation, Comedy". Default: TMDB.
//   --yes                   don't ask to confirm what TMDB found
//   --subs <folder>         separate subtitle files (.srt/.vtt, searched in sub-folders
//                           too), matched to episodes by the SxxEyy / 1x01 in their name
//                           or folder. Leave out when there are none.
//   --sub-lang English      subtitle name when a file doesn't say its language (default English)
//   --sub-langs en          subtitle languages to upload: codes or names, comma-separated
//                           (e.g. en,hi), or "all". Default: English only.
//   --dry-run               show every caption and subtitle; post nothing
//   --no-sync               don't update/check the catalog at the end
//   --app-url <url>         app to sync and check (default https://$DEPLOY_DOMAIN)
//   --keep-ready            don't delete <folder>/ready/ after a complete upload
//
// Title and genres come from TMDB: the show's name is read from the season
// folder ("American Dad! (2005) Season 12"), the folder above it
// ("American Dad! (2005)/Season 12"), or the episode file names
// ("American.Dad.S12E01…"); the best match gives the exact title, year and up to
// 3 genres. Before posting it asks to confirm them.
//
// Steps:
//   1. prepare-videos.sh: browser-ready MP4s in <folder>/ready/ and subtitles
//      inside the files extracted as .vtt. (Pass the ready/ folder to skip.)
//   2. Caption per episode:  Title (Year) | Series | Category | 22m | S01E01 | Episode title
//      Season/episode from the file name, duration from the file, episode title
//      from the file name or else TMDB. Checked with the app's caption parser.
//   3. For each episode in order: post the video as a file (never recompressed,
//      with a thumbnail), then reply with its subtitle(s), then the next episode.
//      Subtitles: one per language, the largest file; separate files (--subs) win
//      over ones extracted from the video; files under 1 KB (empty "forced"
//      tracks) are skipped. No subtitles → the episode is posted without.
//   4. Runs the catalog sync on the app and checks every posted episode (and
//      its subtitles) is in the library.
//   5. Deletes <folder>/ready/ once everything is confirmed in the app. It's
//      kept if anything is missing, so a re-run can finish without converting again.
//   Episodes already in the app are skipped. Progress is saved in
//   <ready>/.telegram-upload.json, so it's safe to run again after a dropped connection.
//
// Why your account and not the bot: bots can only upload 50 MB through the Bot
// API. The session file (~/.config/telegram-player/session) is as good as being
// logged in to your Telegram: keep it private; `logout` revokes it.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { splitCategories } from "../src/config/categories.ts";
import { formatDurationSeconds, parseCaption, slugify } from "../src/services/telegram/caption.parser.ts";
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
  JUNK_RE,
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

// --- Episodes in file names ----------------------------------------------------------

const EPISODE_PATTERNS = [/S(\d{1,2})[\s._-]*E(\d{1,3})/i, /(?:^|[^\d])(\d{1,2})x(\d{2,3})(?!\d)/i];

function episodeOf(text) {
  for (const pattern of EPISODE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return { season: Number(match[1]), episode: Number(match[2]), end: match.index + match[0].length };
  }
  return null;
}

const episodeKey = ({ season, episode }) => `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

function episodeTitleOf(stem, end) {
  let rest = stem.slice(end);
  if (!/\s/.test(stem)) rest = rest.replace(/[._]/g, " "); // "Show.S01E01.Pilot.1080p"
  const junk = JUNK_RE.exec(rest);
  if (junk) rest = rest.slice(0, junk.index);
  rest = rest.replace(/\|/g, "-").replace(/\s+/g, " ").replace(/^[\s\-–—:.]+|[\s\-–—:.]+$/g, "");
  return rest.length >= 2 ? rest : null;
}

/** Separate subtitle files by episode ("S01E01" → files), from --subs. */
function separateSubtitles(folder) {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) fail(`Subtitle folder not found: ${folder}`);
  const byEpisode = new Map();
  const unmatched = [];
  for (const path of walk(folder)) {
    if (!SUBTITLE_FILE_RE.test(path)) continue;
    // The episode code may be in the file name or a folder ("Subs/Show.S01E01…/2_English.srt").
    const episode = episodeOf(basename(path)) ?? episodeOf(relative(folder, path));
    if (!episode) {
      unmatched.push(relative(folder, path));
      continue;
    }
    const key = episodeKey(episode);
    byEpisode.set(key, [...(byEpisode.get(key) ?? []), path]);
  }
  return { byEpisode, unmatched };
}

// --- TMDB episode titles -------------------------------------------------------------

/** The best TMDB match for a guessed show: { id, title: "Name (Year)", category: "A, B" }, or null. */
async function lookupShow(guess) {
  const search = async (year) =>
    (await tmdb("/search/tv", { query: guess.title, first_air_date_year: year ?? undefined }))?.results ?? [];
  const results = guess.year ? await search(guess.year) : [];
  const match = results[0] ?? (await search(null))[0];
  if (!match) return null;
  const show = await tmdb(`/tv/${match.id}`);
  const year = (show?.first_air_date ?? match.first_air_date ?? "").slice(0, 4);
  // TV genres come combined ("Sci-Fi & Fantasy", "Action & Adventure"): split them.
  const genres = [...new Set((show?.genres ?? []).flatMap((genre) => splitCategories(genre.name)))].slice(0, 3);
  return {
    id: match.id,
    title: `${(show?.name ?? match.name).replace(/\|/g, "-")}${year ? ` (${year})` : ""}`,
    category: genres.join(", "),
  };
}

/**
 * Names to read the show's title from, best first: the season folder without
 * its "Season 12" part, the folder above it, and the start of an episode's
 * file name ("American.Dad.S13E01…" → "American.Dad").
 */
function showNames(folder) {
  const own = basename(folder).replace(/[\s._-]*\b(season|series|s)[\s._-]*\d+\b.*$/i, "");
  let fromEpisode = "";
  for (const name of readdirSync(folder).filter((file) => VIDEO_FILE_RE.test(file))) {
    const match = EPISODE_PATTERNS.map((pattern) => pattern.exec(name)).find(Boolean);
    if (match?.index > 0) {
      fromEpisode = name.slice(0, match.index);
      break;
    }
  }
  // "~/Downloads/Season 2": a folder like Downloads says nothing about the show.
  const parent = basename(dirname(folder));
  const generic = /^(downloads?|desktop|documents|movies|films?|tv|tv shows|shows|series|videos?|torrents?|media|complete[d]?)$/i;
  return [own, generic.test(parent) ? "" : parent, fromEpisode].filter((name) => name.trim().length > 1);
}

/** "S01E01" → episode name, for the seasons asked; empty when TMDB isn't set up or has no match. */
async function tmdbEpisodeTitles(title, seasons, showId) {
  const titles = new Map();
  try {
    const name = title.replace(/\s*\(\d{4}\)\s*$/, "");
    const year = /\((\d{4})\)\s*$/.exec(title)?.[1];
    const id = showId ?? (await tmdb("/search/tv", { query: name, first_air_date_year: year }))?.results?.[0]?.id;
    if (!id) return titles;
    for (const season of seasons) {
      const data = await tmdb(`/tv/${id}/season/${season}`);
      for (const episode of data?.episodes ?? []) {
        if (episode.name) titles.set(episodeKey({ season, episode: episode.episode_number }), episode.name.trim());
      }
    }
  } catch {
    // Titles are optional: captions just leave them out.
  }
  return titles;
}

// --- Planning ---------------------------------------------------------------------

async function buildPlan(readyDir, options) {
  const videos = readdirSync(readyDir).filter((name) => !name.startsWith(".") && /\.mp4$/i.test(name) && !isPartFile(name));
  if (videos.length === 0) fail(`No .mp4 files in ${readyDir}.`);
  const separate = options.subs ? separateSubtitles(options.subs) : { byEpisode: new Map(), unmatched: [] };

  const problems = separate.unmatched.map((name) => `subtitle file ${name}: no SxxEyy / 1x01 in its name — not used`);
  const found = [];
  for (const name of videos) {
    const stem = name.replace(/\.mp4$/i, "");
    const episode = episodeOf(stem);
    if (!episode) {
      problems.push(`${name}: no SxxEyy / 1x01 in the file name — skipped`);
      continue;
    }
    found.push({ name, episode, key: episodeKey(episode), fileTitle: episodeTitleOf(stem, episode.end) });
  }

  // Episode titles: from the file name, else TMDB.
  const needTitles = found.filter((item) => !item.fileTitle);
  const tmdbTitles = needTitles.length
    ? await tmdbEpisodeTitles(options.title, [...new Set(needTitles.map((item) => item.episode.season))], options.tmdbShowId)
    : new Map();

  const plan = [];
  for (const { name, episode, key, fileTitle } of found) {
    const { duration, width, height } = probe(join(readyDir, name));
    const episodeTitle = (fileTitle ?? tmdbTitles.get(key) ?? null)?.replace(/\|/g, "-") ?? null;
    const fields = [options.title, "Series", options.category];
    if (duration >= 60) fields.push(formatDurationSeconds(duration));
    fields.push(key);
    if (episodeTitle) fields.push(episodeTitle);
    const caption = fields.join(" | ");

    // Check it reads back exactly as intended, using the app's own parser.
    const parsed = parseCaption(caption);
    const ok =
      parsed.ok &&
      parsed.value.type === "series" &&
      parsed.value.season === episode.season &&
      parsed.value.episode === episode.episode &&
      parsed.value.episodeTitle === episodeTitle;
    if (!ok) {
      problems.push(`${name}: caption "${caption}" doesn't read back correctly — skipped`);
      continue;
    }

    plan.push({
      name,
      key,
      path: join(readyDir, name),
      parts: partsFor(join(readyDir, name), name),
      caption,
      titleSource: fileTitle ? "file name" : episodeTitle ? "TMDB" : null,
      duration,
      width,
      height,
      order: episode.season * 10_000 + episode.episode,
      subtitles: pickSubtitles(separate.byEpisode.get(key) ?? [], extractedSubtitles(readyDir, name), options.subLang, options.subLangs),
    });
  }
  plan.sort((a, b) => a.order - b.order);

  const duplicates = plan.filter((item, index) => plan.findIndex((other) => other.key === item.key) !== index);
  if (duplicates.length) fail(`Two files are the same episode: ${duplicates.map((item) => item.key).join(", ")}. Remove one.`);
  return { plan, problems };
}

// --- The app ------------------------------------------------------------------------

const seriesKeyOf = (title) => slugify(title.replace(/\s*\(\d{4}\)\s*$/, ""));

/** "S01E01" → episode for this series in the app; throws if the app can't be read. */
async function appEpisodes(options) {
  try {
    const details = await appRequest(options.appUrl, `/api/media/tv/${seriesKeyOf(options.title)}`);
    return new Map((details?.episodeList ?? []).map((e) => [episodeKey(e), e]));
  } catch (error) {
    if (error.status === 404) return new Map(); // series not uploaded yet
    throw error;
  }
}

// --- Main -------------------------------------------------------------------------

const { command, options } = parseArgs(process.argv.slice(2));
if (!command) {
  fail('Usage: npm run upload-series -- <season folder> --title "Name (Year)" --category "A, B" [--subs <folder>] [--dry-run]   (or: login, logout)');
}
await handleAccountCommand(command);

const folder = expandHome(command);
if (!existsSync(folder) || !statSync(folder).isDirectory()) fail(`Folder not found: ${folder}`);

// Title and genres: as given, or looked up on TMDB from the folder / file names.
// (Passing the ready/ folder: read the names from the folder it's in.)
const sourceFolder = basename(folder) === "ready" ? dirname(folder) : folder;
const fromTmdb = await resolveTitleAndCategory(options, showNames(sourceFolder), lookupShow, "show");
options.tmdbShowId = fromTmdb?.match?.id;
requireTitleAndCategory(options, { title: "American Dad! (2005)", category: "Animation, Comedy" });

const readyDir = prepare(folder, options);
const stateFile = stateFileIn(readyDir);
const state = loadState(stateFile);
const { plan, problems } = await buildPlan(readyDir, options);
for (const problem of problems) console.warn(`⚠ ${problem}`);

// Episodes already in the app (posted by hand, or by an earlier run whose
// progress file is gone) are skipped so they don't appear twice.
let inApp = null;
try {
  inApp = await appEpisodes(options);
} catch (error) {
  console.warn(`⚠ Couldn't check ${options.appUrl} for episodes already uploaded (${error.message}).`);
}
const alreadyInApp = plan.filter((item) => !state[item.name]?.messageId && inApp?.has(item.key));
for (const item of alreadyInApp) {
  const subs = inApp.get(item.key).subtitles?.length ?? 0;
  console.log(`ℹ ${item.key} is already in the app${subs ? " (with subtitles)" : " (no subtitles)"} — skipped`);
}
const pending = plan.filter((item) => !alreadyInApp.includes(item) && needsPosting(item, state));

console.log(`\n${plan.length} episode(s) found, ${plan.length - pending.length} already posted, ${pending.length} to post:\n`);
printPlan(pending, { note: (item) => (item.titleSource === "TMDB" ? "   (episode title from TMDB — check it)" : "") });
if (options.dryRun) {
  console.log("\nDry run: nothing was posted.");
  process.exit(0);
}
// TMDB can pick the wrong show (same names, remakes): check before posting.
if (pending.length && fromTmdb && !options.yes && !(await confirm(`\nPost these as "${options.title}" (${options.category})?`))) {
  console.log('Nothing was posted. Run again with --title "Name (Year)" (and --category) to set them yourself.');
  process.exit(0);
}

await postAll(pending, state, stateFile);

let complete = false;
if (options.sync) {
  await runSync(options.appUrl);
  const posted = plan.filter((item) => state[item.name]?.messageId);
  complete = await confirmInApp(async () => {
    const episodes = await appEpisodes(options);
    const problems = [];
    for (const item of posted) {
      const episode = episodes.get(item.key);
      if (!episode) problems.push(`${item.key}: not in the app`);
      else {
        if ((episode.subtitles?.length ?? 0) < item.subtitles.length) problems.push(`${item.key}: subtitles missing`);
        problems.push(...(await checkParts(options.appUrl, item, episode.streamUrl, item.key)));
      }
    }
    return problems;
  }, `all ${posted.length} episode(s) are in the app, with their subtitles`);
}
cleanUp(readyDir, folder, options, complete);
process.exit(0);
