#!/usr/bin/env bash
# Makes video files browser-friendly before uploading them to Telegram,
# without re-encoding the picture whenever possible (no quality loss).
#
#   bash scripts/prepare-videos.sh ~/Downloads/Brickleberry          every video in a folder
#   bash scripts/prepare-videos.sh ~/Downloads/Vacation/Vacation.mkv  just one file
#
# Writes fixed copies to <folder>/ready/ (originals are never touched):
#   - HEVC video gets the "hvc1" tag Safari/iPhone need (H.264 is left as is)
#   - audio browsers can't play (AC-3, E-AC-3, DTS, …) is converted to AAC
#     (192k stereo, 384k for 5.1)
#   - the file index moves to the front so playback starts quickly
#   - MKV/MOV/AVI become MP4
#   - text subtitles inside the file in the wanted languages become
#     <name>.<lang>.vtt next to it (SDH ones <name>.<lang>-sdh.vtt; "forced"
#     tracks are skipped), all in one pass over the file. Subtitle files beside
#     the original (<name>.srt, <name>.en.srt…) are copied over. Post each one as
#     a reply to its video in the channel.
#     (Picture-based subtitles — PGS/VobSub from Blu-ray/DVD — can't be converted.)
#   - SUB_LANGS picks the languages: language codes, comma-separated, or "all".
#     Default: English only (SUB_LANGS=en,eng). Untagged tracks are always kept.
#   - an interrupted conversion is redone next time (never left half-written)
# Requires ffmpeg: brew install ffmpeg

set -eo pipefail

target="${1:-.}"
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || {
  echo "ffmpeg is not installed. Run: brew install ffmpeg"
  exit 1
}
shopt -s nullglob nocaseglob
if [ -f "$target" ]; then
  dir=$(dirname "$target")
  files=("$target")
elif [ -d "$target" ]; then
  dir="$target"
  files=("$dir"/*.mp4 "$dir"/*.mkv "$dir"/*.mov "$dir"/*.m4v "$dir"/*.avi "$dir"/*.webm)
else
  echo "Not found: $target"
  exit 1
fi
[ ${#files[@]} -gt 0 ] || { echo "No video files in $dir"; exit 1; }
out="$dir/ready"
mkdir -p "$out"

probe() { ffprobe -v error -select_streams "$1" -show_entries stream="$2" -of csv=p=0 "$3" | head -1; }

SUB_LANGS="${SUB_LANGS:-en,eng}"
wanted_language() { # $1 = a track's language tag (may be empty)
  [ "$SUB_LANGS" = all ] || [ -z "$1" ] || [ "$1" = und ] || [[ ",$SUB_LANGS," == *",$1,"* ]]
}

for f in "${files[@]}"; do
  name=$(basename "${f%.*}")
  target="$out/$name.mp4"
  if [ -e "$target" ]; then echo "• $name — already done, skipping"; continue; fi
  # Written under a hidden name and renamed when complete, so an interrupted
  # run never leaves a half-written MP4 that looks finished.
  partial="$out/.$name.converting.mp4"
  rm -f "$partial"

  video=$(probe v:0 codec_name "$f")
  audio=$(probe a:0 codec_name "$f")
  args=(-map 0:v:0)
  case "$video" in
    hevc) args+=(-c:v copy -tag:v hvc1); vnote="HEVC kept (tagged hvc1)" ;;
    h264) args+=(-c:v copy); vnote="H.264 kept" ;;
    *) args+=(-c:v libx264 -crf 20 -preset medium); vnote="$video re-encoded to H.264 (slow)" ;;
  esac
  if [ -n "$audio" ]; then
    args+=(-map 0:a:0)
    if [ "$audio" = aac ]; then
      args+=(-c:a copy); anote="AAC kept"
    else
      channels=$(probe a:0 channels "$f")
      bitrate=192k
      [ "${channels:-2}" -gt 2 ] 2>/dev/null && bitrate=384k # 5.1 needs more than stereo
      args+=(-c:a aac -b:a "$bitrate"); anote="$audio → AAC $bitrate"
    fi
  else
    anote="no audio"
  fi

  echo "• $name — $vnote, $anote"
  # No chapters: MP4 stores them as an extra track whose (bogus) length some
  # players take as the movie's, e.g. "23 hours" for a 1.5 hour film.
  ffmpeg -nostdin -hide_banner -loglevel error -i "$f" "${args[@]}" -map_chapters -1 -movflags +faststart "$partial"

  # Embedded text subtitles in the wanted languages → WebVTT, all in one pass
  # over the file. Each line: stream|index=2|codec_name=subrip|disposition:forced=0|tag:language=eng|tag:title=SDH
  sub_args=()
  planned=()
  skipped=0
  shopt -s nocasematch
  while IFS= read -r line; do
    [[ $line =~ \|index=([0-9]+) ]] || continue
    index=${BASH_REMATCH[1]}
    codec="" lang="" title=""
    [[ $line =~ \|codec_name=([^|]*) ]] && codec=${BASH_REMATCH[1]}
    [[ $line =~ \|tag:language=([^|]*) ]] && lang=${BASH_REMATCH[1]}
    [[ $line =~ \|tag:title=([^|]*) ]] && title=${BASH_REMATCH[1]}
    if ! wanted_language "$lang"; then skipped=$((skipped + 1)); continue; fi
    # "Forced" tracks only translate signs and foreign lines: not useful on their own.
    if [[ $line =~ \|disposition:forced=1 ]] || [[ $title =~ forced ]]; then
      echo "    subtitle track $index (${lang:-und}, forced) — skipped"; continue
    fi
    case "$codec" in
      subrip|ass|ssa|webvtt|mov_text|text) ;;
      *) echo "    subtitle track $index ($codec) is picture-based — skipped"; continue ;;
    esac
    kind=""
    [[ $title =~ (sdh|hearing|deaf|^cc$) ]] && kind="-sdh"
    base="$out/$name.${lang:-und}$kind"
    sub="$base.vtt"
    n=2
    while [ -e "$sub" ] || [[ " ${planned[*]-} " == *" $sub "* ]]; do sub="$base-$n.vtt"; n=$((n + 1)); done
    planned+=("$sub")
    sub_args+=(-map "0:$index" -c:s webvtt "$sub")
  done < <(ffprobe -v error -select_streams s -show_entries stream=index,codec_name:stream_disposition=forced:stream_tags=language,title -of compact "$f")
  shopt -u nocasematch
  if [ ${#sub_args[@]} -gt 0 ]; then
    if ffmpeg -nostdin -hide_banner -loglevel error -i "$f" "${sub_args[@]}"; then
      for sub in "${planned[@]}"; do echo "    subtitles: $(basename "$sub")"; done
    else
      for sub in "${planned[@]}"; do rm -f "$sub"; done
      echo "    subtitles couldn't be converted — skipped"
    fi
  fi
  [ "$skipped" -gt 0 ] && echo "    $skipped subtitle track(s) in other languages — skipped (SUB_LANGS=$SUB_LANGS)"

  mv "$partial" "$target"

  # Subtitle files sitting next to the original.
  for s in "$dir/$name".srt "$dir/$name".*.srt "$dir/$name".vtt "$dir/$name".*.vtt; do
    [ -e "$s" ] || continue # the non-wildcard names stay literal when missing
    cp "$s" "$out/" && echo "    subtitles: $(basename "$s")"
  done
done

echo "Done. Upload the files in: $out"
[ -n "$FROM_UPLOAD_SCRIPT" ] || echo "Post each .vtt/.srt as a reply to its video post (caption: the language, e.g. English)."
