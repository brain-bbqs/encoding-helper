// Author-authored explainer copy: every word of teaching material the app shows, in one file.
//
// Nothing here is written by a tab. A renderer that wants to teach something imports the copy from
// here, so the whole of what the app says can be read, edited and kept consistent in one place
// rather than being hunted for across the tab that happens to show it. The knowledge bases' records
// live here too, the prose of them; what stays in lib/codecKb, lib/containerKb and lib/metadataTagKb
// is the lookup and the parsing that reads these tables.
//
// Order follows the app, not the code: tab by tab left to right (Inspect, Reencode with FFmpeg,
// Compare Quality, Full Analysis) and, within a tab, card by card down the page (except the GOP
// and seeking block, which follows Bitrate and Audio although the page draws it before both), so an
// entry is found by remembering where it is read. Copy shown on two tabs sits where it first
// appears. What stays with its renderer is the text that is not teaching: button labels, status and
// error lines.
//
// Every string here is trusted markup rendered through innerHTML (teachBox, info popovers), so
// nothing read out of a media file may be interpolated into one without going through escapeHtml
// first: the builders below that take file-derived numbers do exactly that.
import type { BitrateTimeline } from "./bitrateTimeline";
import { escapeHtml } from "@brain-bbqs/ui";
import { fmtBits } from "./format";
import type { ChromaFormat } from "./chromaFormat";
import type { CodecInfo, ContainerInfo } from "./types";

// --- The page itself, above the file picker ---

/**
 * What the app is for, and what it is pointed at: the first thing on the page, above the picker,
 * and the one piece of teaching material a reader meets before loading anything.
 */
export const APP_INTRO =
  "The <b>BBQS Encoding Helper</b> is a web app that deconstructs a video file layout into its internal " +
  "structures and evaluates operational characteristics to be optimized by our suggested encoding strategies." +
  '<p>For the <a href="https://emberarchive.org" target="_blank" rel="noopener">EMBER Archive</a> and for ' +
  "behavioral annotation in general, we recommend the use of <b>H.264 in MP4</b>, written with a <b>fixed, " +
  "short GOP</b> and <b>no B-frames</b>. This allows for efficient web streaming and fast random seekability, " +
  "both of which are of the utmost importance for processing data through our platform.</p>";

// --- Inspect · Video Container Overview, the first card on the first tab ---

/** The container-vs-codec distinction, shown above every container explainer. */
export const CONTAINER_PREAMBLE =
  "A <b>video container</b> is the wrapper around the media content: the compressed video bitstream, one or " +
  "more compressed audio tracks, subtitles, chapter markers, and metadata such as timestamps or sync " +
  "information. The <b>codec</b> is what actually compresses the frames. The most widespread codec (H.264) can " +
  "be found in an MP4, a MOV (.mov), or a Matroska (.mkv) file. Containers differ in which other codecs they " +
  "allow; not every codec belongs in every container.";

/**
 * What this particular container is, and which codecs it can carry.
 *
 * `atomMapHref` turns the <b>Atom Map</b> a record mentions into a link to wherever the page doing
 * the rendering draws the map (on the Inspect tab, the anchor of its atom card), which that page
 * knows and this file does not.
 */
export function containerExplainer(info: ContainerInfo, atomMapHref: string): string {
  const description = info.description.replace("<b>Atom Map</b>", `<a href="${atomMapHref}"><b>Atom Map</b></a>`);
  return (
    `<b>${info.name}</b> (${info.fullName}; ${info.extensions}). ${description}` +
    `<p><b>Video codecs it can carry:</b> ${info.video}<br>` +
    `<b>Audio codecs:</b> ${info.audio}<br>` +
    `<b>Playback:</b> ${info.support}</p>`
  );
}

/** One record per container the app recognizes, shown by containerExplainer above. */
const CONTAINER_RECORDS: ContainerInfo[] = [
  {
    name: "MP4",
    fullName: "MPEG-4 Part 14, an ISO Base Media File Format layout",
    extensions: ".mp4, .m4v, .m4a",
    description:
      "The default delivery container for the web. A tree of boxes (atoms) where <code>moov</code> holds the " +
      "sample index and <code>mdat</code> holds the frame bytes. See the <b>Atom Map</b> for this file's layout.",
    video:
      "H.264/AVC (near universal), plus H.265/HEVC, AV1, VP9 and ProRes, which the format accepts but far " +
      "fewer players handle.",
    audio: "AAC (the usual pairing), MP3, AC-3/E-AC-3, plus Opus and FLAC in newer players.",
    support:
      "Plays in every browser and hardware decoder when the payload is H.264 + AAC, which is why it is the safe default.",
  },
  {
    name: "QuickTime File Format",
    fullName: "QTFF, Apple's original format and the ancestor of MP4",
    extensions: ".mov, .qt",
    description:
      "Structurally the same box tree as MP4 (MP4 was standardized from it), so tools read both the same way. " +
      "It is looser about what may go inside, which is why editing and camera workflows prefer it.",
    video: "H.264, H.265, ProRes and other intra-only mezzanine codecs, plus uncompressed and animation formats.",
    audio: "AAC, uncompressed PCM, and multi-channel layouts used in production.",
    support:
      "Native on Apple platforms and in most editors. Browsers only play it when the payload happens to be a " +
      "codec they support, so .mov files are usually rewrapped to MP4 for the web.",
  },
  {
    name: "Matroska",
    fullName: "Matroska Multimedia Container",
    extensions: ".mkv, .mka",
    description:
      "An open, extensible container that deliberately puts almost no restriction on its payload, including " +
      "many tracks, chapters, attachments and subtitle formats in one file.",
    video: "Essentially anything: H.264, H.265, AV1, VP9, VP8, ProRes, FFV1 and more.",
    audio: "AAC, Opus, Vorbis, FLAC, MP3, AC-3, PCM and others.",
    support:
      "Great for archival and playback in VLC/mpv, but browsers do not play .mkv directly; only its WebM " +
      "subset is supported.",
  },
  {
    name: "WebM",
    fullName: "WebM, a deliberately restricted profile of Matroska",
    extensions: ".webm",
    description:
      "Matroska trimmed down to royalty-free codecs so browsers can guarantee playback. The file structure is " +
      "Matroska; the restriction is on which codecs may appear.",
    video: "VP8, VP9 and AV1 only.",
    audio: "Vorbis and Opus only.",
    support: "Plays in Chrome, Firefox and Edge; Safari support depends on the codec and the device.",
  },
  {
    name: "MP3",
    fullName: "MPEG-1/2 Audio Layer III elementary stream",
    extensions: ".mp3",
    description:
      "Barely a container at all: a bare sequence of audio frames, with tags bolted on at the front or back as " +
      "ID3 blocks. There is no index, so players estimate seek positions from the bitrate.",
    video: "None, this is an audio-only format.",
    audio: "MP3 only.",
    support: "Universal.",
  },
  {
    name: "WAVE",
    fullName: "Waveform Audio File Format, a RIFF layout",
    extensions: ".wav",
    description:
      "A simple RIFF chunk list, almost always holding uncompressed samples. Metadata lives in an optional " +
      "<code>INFO</code> chunk.",
    video: "None, this is an audio-only format.",
    audio: "Uncompressed PCM in the common case; a few compressed payloads are accepted but rare.",
    support: "Universal, at the cost of very large files.",
  },
  {
    name: "Ogg",
    fullName: "Ogg bitstream container",
    extensions: ".ogg, .oga, .ogv",
    description:
      "An open container built around interleaved pages, with tags stored as Vorbis-style comments in each " +
      "stream's header rather than in one global block.",
    video: "Theora, and VP8 in some encoders.",
    audio: "Vorbis, Opus and FLAC.",
    support: "Supported by Chrome and Firefox; the Opus-in-Ogg pairing is the common modern use.",
  },
  {
    name: "FLAC",
    fullName: "Free Lossless Audio Codec, native stream layout",
    extensions: ".flac",
    description:
      "The FLAC codec in its own minimal container: a stream of metadata blocks followed by audio frames, with " +
      "tags in a Vorbis comment block.",
    video: "none, this is an audio-only format",
    audio: "FLAC only",
    support: "Widely supported for lossless audio; also carryable inside MP4, Matroska and Ogg.",
  },
  {
    name: "ADTS",
    fullName: "Audio Data Transport Stream",
    extensions: ".aac, .adts",
    description:
      "Raw AAC framing meant for streaming rather than storage: every frame repeats its own header, so a " +
      "decoder can join mid-stream. No index and no real metadata beyond optional ID3 tags.",
    video: "none, this is an audio-only format",
    audio: "AAC only",
    support: "Used inside HLS and broadcast pipelines; usually rewrapped into MP4 for playback.",
  },
  {
    name: "MPEG Transport Stream",
    fullName: "MPEG-TS, ISO/IEC 13818-1",
    extensions: ".ts, .m2ts, .mts",
    description:
      "A broadcast container built from fixed 188-byte packets so a receiver can recover from data loss and " +
      "start decoding at any point. Robust on a lossy link, wasteful on disk.",
    video: "H.264, H.265, MPEG-2",
    audio: "AAC, AC-3/E-AC-3, MP2",
    support: "The segment format of older HLS streams and of camera/broadcast recordings, not of browsers directly.",
  },
  {
    name: "HTTP Live Streaming (HLS)",
    fullName: "HLS playlist, not a single media file",
    extensions: ".m3u8",
    description:
      "A text playlist pointing at a sequence of media segments (MPEG-TS or fragmented MP4), often at several " +
      "bitrates. The codecs are whatever the segments hold.",
    video: "H.264 and H.265 in practice",
    audio: "AAC, plus AC-3/E-AC-3",
    support: "Native in Safari and on iOS; other browsers play it through a JavaScript player.",
  },
];

/** The records above keyed by name, which is how the parser names a container. */
export const CONTAINER_KB: Partial<Record<string, ContainerInfo>> = Object.fromEntries(
  CONTAINER_RECORDS.map((record) => [record.name, record]),
);

/** The Overview's whole-file bitrate, which is not the same as any one track's bitrate. */
export const OVERALL_BITRATE_INFO =
  "<b>Overall bitrate</b> is the file size in bytes &times; 8 &divide; duration, where duration is in seconds, " +
  "averaged across the entire file. It counts the video, audio, and the container's own overhead, " +
  "so it always exceeds the sum of the individual stream bitrates.";

/** Why the overview's duration is only part of a file whose later fragments point at the wrong bytes. */
export const UNREADABLE_DURATION_INFO =
  "The file runs on past this, but every fragment after it points at the wrong bytes, as ffmpeg writes " +
  "them when <code>global_sidx</code> is among its <code>-movflags</code> but neither " +
  "<code>default_base_moof</code> nor <code>omit_tfhd_offset</code> is. Neither ffmpeg nor the browser " +
  "can decode those frames, so seeking, sampling and encoding stop here, while the frame counts and " +
  "bitrates on this tab cover the whole file.";

/** What the MIME type is, from the ⓘ beside the readout in the overview. */
export const MIME_TYPE_INFO =
  "The MIME type (formally the media type, registered with IANA) is the standardized machine-readable " +
  "<code>type/subtype</code> identifier a file uses to declare itself over a network.";

export const METADATA_TAGS_TEACH =
  "<b>Metadata tags</b> are descriptive labels stored beside the media data. They never affect playback or " +
  "quality, and most are written automatically by whatever tool produced the file. The names below are the " +
  "container's own, which is why some look cryptic: MP4 and QuickTime use four-character atom names where a " +
  "leading <code>©</code> (byte <code>0xA9</code>) marks a text atom, so <code>©too</code> is the encoding " +
  "<i>tool</i> and <code>©nam</code> is the title. MP3 uses ID3v2 frame ids such as <code>TIT2</code>, WAVE " +
  "uses RIFF <code>INFO</code> chunk ids such as <code>ISFT</code>, and Ogg, FLAC and Matroska use plain " +
  "words such as <code>ENCODER</code>.";

/** Only true where the tags are rendered with their ⓘ affordances, so the document leaves it off. */
export const METADATA_TAGS_HOVER_HINT = "Hover the ⓘ on any tag for what it means.";

type TagSeed = [key: string, label: string, description: string];

/** One family of tag names: where the names come from, and the names themselves. */
interface TagGroup {
  origin: string;
  seeds: TagSeed[];
}

/**
 * Every tag name lib/metadataTagKb knows, family by family. The order matters there: its
 * case-insensitive fallback keeps the first match, so the container-native spellings come before
 * mediabunny's normalized field names, and a stray "Title" resolves to the Vorbis-style entry
 * rather than to the normalized one.
 */
export const TAG_GROUPS: TagGroup[] = [
  {
    // MP4/QuickTime `ilst` atoms. Four characters each, case-sensitive. The leading `©` on many
    // of them is byte 0xA9, QuickTime's text-atom marker, explained once in METADATA_TAGS_TEACH
    // rather than repeated on every entry below.
    origin: "MP4 / QuickTime atom",
    seeds: [
      // Work and release
      ["©nam", "Title", "The title of the work."],
      ["©alb", "Album", "The album or collection this file belongs to."],
      ["©day", "Date", "Release, recording or creation date, often just a year."],
      ["©gen", "Genre", "Genre as free text (the <code>gnre</code> atom stores it as a numeric id instead)."],
      ["gnre", "Genre (numeric)", "Genre stored as an ID3v1 genre number rather than as text."],
      ["trkn", "Track number", "Track position within its album, stored as a packed number/total pair."],
      ["disk", "Disc number", "Disc position within a multi-disc release, stored as a packed number/total pair."],
      ["cpil", "Compilation", "Flag marking the album as a various-artists compilation."],
      ["tmpo", "Tempo (BPM)", "Beats per minute."],

      // Credits
      ["©ART", "Artist", "The credited artist or creator."],
      ["aART", "Album artist", "The main artist for the album or collection as a whole."],
      ["©wrt", "Composer", "The writer or composer of the work."],
      ["©dir", "Director", "The credited director."],

      // Description and text
      ["©des", "Description", "A short description of the content."],
      ["desc", "Description", "A short description, as written by iTunes-style taggers."],
      ["ldes", "Long description", "A longer synopsis, used by Apple media apps."],
      ["©cmt", "Comment", "Freeform notes about the file."],
      ["©inf", "Information", "Freeform information about the file."],
      ["keyw", "Keywords", "Searchable keywords."],
      ["©lyr", "Lyrics", "Full lyrics or a transcript."],

      // Rights
      [
        "©cpy",
        "Copyright (QuickTime)",
        "QuickTime's copyright notice. Unlike the other <code>©</code> atoms, this one really is about rights.",
      ],
      ["cprt", "Copyright", "The copyright notice for the work, as MP4 standardized it."],

      // How the file was made
      [
        "©too",
        "Encoding tool",
        "The software that wrote this file, stamped in by the muxer. <code>too</code> is short for " +
          '"tool", so this is the encoder signature, not a truncated word.',
      ],
      ["©swr", "Software", "The application that created the file, as distinct from the muxing library."],
      ["©enc", "Encoded by", "The person or organization credited with encoding the file."],

      // Playback and presentation
      ["covr", "Cover art", "Embedded artwork bytes (JPEG or PNG)."],
      ["stik", "Media kind", "Numeric hint at the content type, e.g. movie, TV show, music video or audiobook."],
      ["rtng", "Content rating", "Numeric advisory rating, e.g. clean or explicit."],
      ["pgap", "Gapless playback", "Flag telling players not to insert silence between tracks."],
      ["purl", "Podcast URL", "Feed URL for podcast episodes."],

      // Capture
      ["©xyz", "Location", "GPS coordinates in ISO 6709 form, written by phones and action cameras."],
    ],
  },
  {
    // QuickTime metadata keys, written by Apple devices through the `mdta` handler: a `keys` atom
    // declares reverse-DNS names and the parallel `ilst` holds their values. Not four-character
    // atoms, and not interchangeable with the group above.
    origin: "QuickTime metadata key (mdta)",
    seeds: [
      ["com.apple.quicktime.make", "Camera make", "Manufacturer of the recording device."],
      ["com.apple.quicktime.model", "Camera model", "Model of the recording device."],
      ["com.apple.quicktime.software", "Device software", "OS or app version on the recording device."],
      ["com.apple.quicktime.creationdate", "Capture date", "When the recording was made, including the time zone."],
      [
        "com.apple.quicktime.location.ISO6709",
        "Capture location",
        "GPS coordinates of the recording, in ISO 6709 form.",
      ],
    ],
  },
  {
    // ID3v2 frames, used by MP3 and ADTS files.
    origin: "ID3v2 frame (MP3, ADTS)",
    seeds: [
      ["TIT2", "Title", "ID3v2's title frame."],
      ["TPE1", "Artist", "Lead performer or artist."],
      ["TPE2", "Album artist", "Band, orchestra or album-level artist."],
      ["TALB", "Album", "Album or collection name."],
      ["TCON", "Genre", "Genre, either as text or as a legacy numeric code in parentheses."],
      ["TRCK", "Track number", 'Track position, often written as "5/12".'],
      ["TPOS", "Disc number", 'Disc position in a set, often written as "1/2".'],
      ["TYER", "Year", "Four-digit year (ID3v2.3; superseded by <code>TDRC</code>)."],
      ["TDRC", "Recording date", "Full recording timestamp (ID3v2.4)."],
      ["TLEN", "Length", "Declared duration in milliseconds."],
      ["TCOM", "Composer", "Composer of the work."],
      [
        "TSSE",
        "Encoding settings",
        "The software and settings used to encode the file, the ID3 equivalent of MP4's <code>©too</code>.",
      ],
      ["TENC", "Encoded by", "The person or tool credited with encoding."],
      ["TBPM", "Tempo (BPM)", "Beats per minute."],
      ["COMM", "Comment", "Freeform comment, with a language code and a short description attached."],
      ["APIC", "Attached picture", "Embedded artwork such as cover art."],
      ["TXXX", "User-defined text", "Custom key/value pairs that do not fit any standard frame."],
      ["WXXX", "User-defined URL", "A custom URL, e.g. the artist or purchase page."],
      ["TAG", "ID3v1 block", "The legacy 128-byte tag at the end of an MP3, kept for old players."],
    ],
  },
  {
    // Vorbis comments (Ogg, FLAC) and Matroska SimpleTags. Conventionally uppercase.
    origin: "Vorbis comment / Matroska tag (Ogg, FLAC, MKV)",
    seeds: [
      ["TITLE", "Title", "The title of the work."],
      ["ARTIST", "Artist", "The credited artist or creator."],
      ["ALBUMARTIST", "Album artist", "The artist credited for the album as a whole."],
      ["ALBUM", "Album", "Album or collection name."],
      ["DATE", "Date", "Release or recording date."],
      ["DATE_RELEASED", "Release date", "Matroska's release-date tag."],
      ["GENRE", "Genre", "Genre as free text."],
      ["TRACKNUMBER", "Track number", "Track position within the album."],
      ["DISCNUMBER", "Disc number", "Disc position within the release."],
      ["COMMENT", "Comment", "Freeform comment."],
      ["DESCRIPTION", "Description", "A short description of the content."],
      [
        "ENCODER",
        "Encoding tool",
        "The software that wrote the file, the Vorbis/Matroska equivalent of MP4's <code>©too</code>.",
      ],
      ["ENCODED_BY", "Encoded by", "The person or organization credited with encoding."],
      ["vendor", "Vendor string", "The encoder's own identification string from the comment header."],
    ],
  },
  {
    // RIFF INFO chunks, used by WAVE files. Values are ISO 8859-1 text.
    origin: "RIFF INFO chunk (WAVE)",
    seeds: [
      ["INAM", "Title", "The name of the work."],
      ["IART", "Artist", "The credited artist."],
      ["IPRD", "Product / album", "The product or album the file belongs to."],
      ["ICMT", "Comment", "Freeform comment."],
      ["ICRD", "Creation date", "When the file was created."],
      ["ISFT", "Software", "The software that wrote the file."],
      ["IGNR", "Genre", "Genre as free text."],
      ["ICOP", "Copyright", "The copyright notice."],
      ["IENG", "Engineer", "The engineer credited with the recording."],
    ],
  },
  {
    // mediabunny's own normalized field names, which appear alongside the raw ones.
    origin: "Normalized by mediabunny",
    seeds: [
      ["title", "Title", "Normalized from whichever title tag the container uses."],
      ["description", "Description", "Normalized short description or subtitle."],
      ["artist", "Artist", "Normalized primary artist or creator."],
      ["album", "Album", "Normalized album or collection name."],
      ["albumArtist", "Album artist", "Normalized album-level artist."],
      ["trackNumber", "Track number", "Normalized 1-based track position."],
      ["tracksTotal", "Total tracks", "Normalized count of tracks in the album."],
      ["discNumber", "Disc number", "Normalized 1-based disc position."],
      ["discsTotal", "Total discs", "Normalized count of discs in the release."],
      ["genre", "Genre", "Normalized genre."],
      ["lyrics", "Lyrics", "Normalized lyrics or transcript."],
      ["comment", "Comment", "Normalized freeform comment."],
    ],
  },
];

// Encoder signatures common enough to be worth decoding on sight. Each pattern captures only a
// version number, so nothing from the file itself is ever interpolated into the returned markup
// beyond digits and dots.
export const VALUE_HINTS: { pattern: RegExp; describe: (version: string) => string }[] = [
  {
    pattern: /\bLavf([\d.]+)/,
    describe: (v) =>
      `<code>Lavf${v}</code> is <b>libavformat ${v}</b>, the muxing library from FFmpeg, so this file was ` +
      "written by FFmpeg or by a tool built on it.",
  },
  {
    pattern: /\bLavc([\d.]+)/,
    describe: (v) => `<code>Lavc${v}</code> is <b>libavcodec ${v}</b>, FFmpeg's encoding library.`,
  },
  {
    pattern: /\bHandBrake\s*([\d.]*)/i,
    describe: (v) => `Written by <b>HandBrake</b>${v ? " " + v : ""}, a GUI front end over FFmpeg's libraries.`,
  },
  {
    // Every version group is written so it always participates in the match, even when the value
    // carries no version at all: that keeps the capture a string rather than undefined.
    pattern: /\bx264(?:\s+core)?\s*([\d.]*)/i,
    describe: (v) =>
      `Encoded with <b>x264</b>${v ? " core " + v : ""}, the open source H.264 encoder; the rest of the string is ` +
      "its full parameter list.",
  },
  {
    pattern: /\bx265\s*([\d.]*)/i,
    describe: (v) => `Encoded with <b>x265</b>${v ? " " + v : ""}, the open source H.265/HEVC encoder.`,
  },
  {
    pattern: /\bmediabunny\s*([\d.]*)/i,
    describe: (v) =>
      `Written by <b>mediabunny</b>${v ? " " + v : ""}, the in-browser media library this app uses, so the file ` +
      "was probably produced by a WebCodecs tool.",
  },
];

// --- Inspect · Video Track ---

/**
 * What a codec is, shown under the track it belongs to. Null for a codec the knowledge base does
 * not recognize, where there is nothing to say.
 */
export function codecExplainer(codecInfo: CodecInfo | null): string | null {
  if (!codecInfo) return null;
  const year = codecInfo.year ? ` (${codecInfo.year})` : "";
  const name = codecInfo.fullName && codecInfo.fullName !== codecInfo.family ? `, ${codecInfo.fullName}` : "";
  // The parsed profile and level are not repeated here: the card lists them as figures of their own.
  return `<b>${codecInfo.family}</b>${year}${name}. ${codecInfo.description}`;
}

/**
 * What each codec is, keyed by mediabunny's short codec id (or, for a codec mediabunny names none of,
 * the knowledge base's own: see lib/codecKb's SAMPLE_ENTRIES), shown under the track that uses
 * it. The profile/level parsing that goes beside it stays in lib/codecKb, which reads these. Its keys
 * are exactly the ones written here, so an entry there naming a key this lacks does not compile.
 */
export const CODEC_DESCRIPTIONS = {
  avc: "The most widely supported video codec in existence; nearly every browser, phone, and hardware decoder handles it natively. It works by splitting each frame into blocks, predicting them from earlier frames, and smoothing the block edges before the result is reused as a reference.",
  hevc: "Roughly 2&times; more efficient than H.264 at equal visual quality, using larger coding-tree blocks and richer intra/inter prediction, at the cost of much slower encoding and patchier hardware decode support (older devices and some browsers can't play it back at all, which is a poor fit for a shared QC/annotation pipeline).",
  vp9: "An open, royalty-free codec from Google built as a free alternative to H.265, with broadly similar compression efficiency. Well supported in Chrome/Firefox and common in WebM, but not universal on iOS/Safari or older hardware decoders.",
  av1: "The newest royalty-free, open codec, developed by the Alliance for Open Media (Google, Netflix, Amazon, Mozilla, and others). Roughly 30% more efficient than HEVC/VP9 at equal quality and historically very slow to encode, with hardware decode support still spreading, so it is increasingly used for high-volume streaming where the bitrate savings outweigh the encoding cost.",
  vp8: "An earlier royalty-free codec from On2/Google, roughly comparable in efficiency to H.264. Mostly superseded by VP9 today, but still seen in WebRTC and some legacy WebM files.",
  prores:
    "A high-bitrate, intraframe-only professional mezzanine codec in which every frame is a keyframe, so it's trivially and instantly seekable, at the cost of much larger files. Meant for editing workflows, not final delivery.",
  aac: "The default audio codec paired with H.264/MP4 video; a more efficient successor to MP3 at the same bitrate, with near-universal hardware and browser support.",
  opus: "A modern, royalty-free, low-latency codec tuned for both speech and music; it is the default for WebRTC and increasingly used for general-purpose streaming audio.",
  mp3: "The classic lossy audio format. Universally compatible, but less efficient than AAC or Opus at the same bitrate.",
  vorbis: "A royalty-free codec and the predecessor to Opus, commonly paired with VP8/VP9 in WebM and OGG containers.",
  flac: "Lossless compression, meaning bit-exact reconstruction of the original samples, at roughly 50&ndash;60% the size of raw PCM. Not used for lossy delivery, but common for archival audio.",
  ac3: "A perceptual multichannel (up to 5.1) audio codec common in broadcast, DVD, and streaming.",
  eac3: "An extension of AC-3 with higher efficiency and up to 7.1 channels; common in modern streaming and broadcast.",
  ulaw: "The telephone audio standard of North America and Japan. Each sample is stored in 8 bits on a logarithmic (companding) scale that keeps quiet sounds fine-grained and loud ones coarse. That rounding is lossy, trading some fidelity for half the size of 16-bit PCM.",
  alaw: "The telephone audio standard of Europe and most of the world outside North America. Like &mu;-law it stores each sample in 8 bits on a logarithmic (companding) scale, with a slightly different curve; the rounding is lossy, trading some fidelity for half the size of 16-bit PCM.",
  mjpeg:
    "Every frame compressed on its own as a JPEG still image, with nothing predicted from any other frame. Every frame is a keyframe, so any frame decodes by itself and a cut can start anywhere, but the file runs many times the size of an H.264 encode of the same picture. Common in scientific and machine-vision cameras, which can write it with very little processing.",
  mpeg4:
    "The MPEG-4 video codec of the DivX and Xvid era, which predicts each frame from earlier ones (and, with B-frames, later ones) in blocks of 8&times;8 pixels. More efficient than MPEG-2 and long superseded by H.264, which MPEG-4 standardised later as its Part 10.",
  mpeg2:
    "The codec of DVDs and digital broadcast television, which established the I-, P- and B-frame structure H.264 still uses. Roughly half as efficient as H.264, it is still written by broadcast and older professional cameras.",
  mpeg1:
    "The first MPEG video codec, made for Video CD at about 1.5 Mb/s, and the start of the block-based, motion-compensated prediction every later codec refines.",
  h263: "A low-bitrate videoconferencing codec and the ancestor of MPEG-4 Part 2, best known from early mobile phone video in 3GP files. It is limited to a few fixed picture sizes and long superseded by H.264.",
  dnxhd:
    "Avid's intraframe-only editing codec: every frame a keyframe at a high, fixed bitrate, like ProRes, so the files are large and every frame cuts cleanly. DNxHR is its extension to resolutions beyond HD. Meant for editing workflows, not delivery.",
  png: "Every frame stored as a lossless PNG image: every pixel kept exactly and every frame independent, at a size far beyond even a lossless H.264 encode. Seen in screen recordings and exported animation.",
  qtrle:
    "Apple's lossless run-length codec from the first QuickTime, which stores only the pixels that changed since the frame before. Compact for flat synthetic graphics, and very large for camera footage.",
  theora:
    "Xiph.Org's royalty-free codec built on On2's VP3, the open web codec of its day and the original video of Ogg files. Superseded by VP8 and VP9.",
  jpeg2000:
    "Wavelet-based still-image compression applied to each frame on its own, lossless or lossy, with no prediction between frames. Used for digital cinema packages and archival masters.",
} satisfies Record<string, string>;

/** Shown for uncompressed audio, which has no knowledge-base entry of its own. */
export const PCM_DESCRIPTION =
  "Raw, uncompressed audio samples, with no encoding at all. Simple and lossless, but large; mostly seen in short clips or intermediate/editing files rather than delivery formats.";

/**
 * What chroma subsampling is, and what this file's own format asks of its dimensions. The format is
 * not named here (the card lists it as a figure) except where the file states none at all, which
 * is the one case worth saying out loud. `chroma` is read out of the container's codec
 * configuration (see lib/chromaFormat), and is null for a file that states nothing.
 */
export function chromaSubsamplingExplainer(width: number, height: number, chroma: ChromaFormat | null): string {
  const evenW = width % 2 === 0;
  const evenH = height % 2 === 0;
  const oddIn = `<b>odd</b> in ${!evenW ? "width" : ""}${!evenW && !evenH ? " and " : ""}${!evenH ? "height" : ""} (${width}×${height})`;
  const intro =
    `<b>Chroma subsampling</b> stores the color channels at a lower resolution than the brightness, ` +
    `which the eye barely registers: <b>4:2:0</b> (<code>yuv420p</code>) halves both dimensions of the ` +
    `color and so cuts the data roughly in half, <b>4:2:2</b> halves only the horizontal, and <b>4:4:4</b> ` +
    `subsamples nothing.`;
  // 4:2:0's even-dimension requirement is worth stating wherever it is the format in play, read off
  // the file or merely the likely one. The format itself is not: the card lists it as a figure above.
  const even420 =
    `<p>4:2:0 needs <b>even</b> width and height so every 2&times;2 block of brightness maps to one ` +
    `color sample, and this file is ${evenW && evenH ? "already even in both" : `${oddIn}, which an encoder must pad or crop before it can write yuv420p`}.</p>`;
  if (chroma === null) {
    return (
      `${intro} <p>This file does not state which it uses (the codec configuration carries no chroma ` +
      `field, and its profile allows more than one), but 4:2:0 is what nearly every delivery file is, ` +
      `and what this app's own encodes write.</p>${even420}`
    );
  }
  if (chroma === "monochrome") {
    return `${intro} <p>Monochrome carries brightness only: there are no color channels to subsample.</p>`;
  }
  if (chroma === "4:2:0") return `${intro}${even420}`;
  if (chroma === "4:2:2") {
    return `${intro} <p>4:2:2 needs an <b>even width</b>, which this file ${evenW ? "has" : `does not (${width}px)`}.</p>`;
  }
  return intro;
}

// --- Inspect · Atom Map ---

/** Why the order of two boxes decides whether the file streams, read against the map that draws them. */
export const FASTSTART_EXPLAINER =
  "<b>Faststart</b> means the <code>moov</code> atom (the index describing every sample) sits before " +
  "<code>mdat</code> (the actual frame bytes). A video player can then begin playback immediately after downloading " +
  "only the first few kilobytes, instead of the entire file. " +
  "This is especially important when handling very long videos or when streaming over the web.";

/** Under the atom map in the Full Analysis document, which has no hover or zoom to explain. */
export const ATOM_MAP_DOC_CAPTION =
  "The box tree on its side: left to right across the file, each row one level further in. Width is how many " +
  "boxes a subtree holds, not how many bytes it takes.";

/** Hover and click, in the readout under the map, until one of them says something else. */
export const ATOM_MAP_READOUT_HINT = "Hover a block for its offset and size; click one to zoom into it.";

// --- Inspect · Video Bitrate Over Time ---

/** Explains why the plot is absent: the container says the rate is constant, and it turned out to be. */
export function constantBitrateNote(avgBitrate: number): string {
  return (
    `The container declares this track <b>constant bitrate</b>: its <code>btrt</code> box gives the same ` +
    `number, ${escapeHtml(fmtBits(avgBitrate))}, as both the track's average and its maximum rate. Its sample ` +
    `sizes bear that out, every window of playback carrying the same bits as every other, so there is no ` +
    `variation over time for a plot to show. ` +
    `<p>That is the trade a constant bitrate makes: the rate is predictable, which is what fixed-bandwidth ` +
    `delivery and older broadcast pipelines need, but quality is not. A hard scene gets no more bits than ` +
    `its share and visibly degrades, while an easy one cannot give its unused share back. A ` +
    `<b>variable bitrate</b> encode (any CRF encode, including the Reencode with FFmpeg tab's) inverts that: it holds ` +
    `quality steady and lets the rate move, which is what this card plots for such a file.</p>`
  );
}

export const TOO_FEW_FRAMES_NOTE =
  "There are too few frames here to divide the track into windows of playback, so there is no shape to " +
  "plot. The average is the whole of what the sample table can say about this file's rate.";

export const UNKNOWN_DURATION_NOTE =
  "This file does not state its duration, so there is no span to divide its frames into windows of " +
  "playback and no shape to plot. The average is the whole of what can be said about this file's rate.";

export const BITRATE_TIMELINE_TEACH =
  "<b>Bitrate</b> is how many bits it takes to store one second of playback, so it is a major factor determining " +
  "both file size and video quality. " +
  "<p>A <b>variable bitrate</b> encoder (which is what a CRF encode is, and what x264 does by default) " +
  "targets a constant <i>quality</i> and lets the rate adapt. It spends bits on keyframes, " +
  "scene cuts, and fast motion, but saves them on still shots. " +
  "<p>The peak is an important metric to track since a stream is only smooth to play over a network if it can " +
  "handle the densest portions, which is why streaming encoders are usually given a ceiling " +
  "(<code>maxrate</code>) as well as a target.</p>";

/**
 * Shown when the container declares a constant rate but the sample sizes disagree. Worth saying
 * rather than quietly ignoring, because the declaration is wrong here for a reason worth knowing.
 */
export function contradictedDeclarationNote(avgBitrate: number, timeline: BitrateTimeline): string {
  return (
    `<b>Note:</b> this file's <code>btrt</code> box gives ${escapeHtml(fmtBits(avgBitrate))} as both the ` +
    `track's average and its maximum rate, which read literally would mean a constant bitrate. The sample ` +
    `sizes say otherwise: the windows below run from ${escapeHtml(fmtBits(timeline.minBitrate))} to ` +
    `${escapeHtml(fmtBits(timeline.peakBitrate))}. Muxers commonly write the computed average into both ` +
    `fields whatever the encoder was doing (ffmpeg does), so that declaration is not evidence of a constant ` +
    `rate on its own, and the sample table is the measurement that settles it.`
  );
}

export const VIDEO_AVERAGE_INFO =
  "<b>Average bitrate</b> of the video track alone: its packets &times; 8 &divide; duration. Lowering this (a " +
  "higher CRF) is what shrinks the file, at the cost of degraded quality.";

export const PEAK_RATIO_INFO =
  "The busiest window's bitrate divided by the track average. The further it is above <b>1&times;</b>, the burstier " +
  "the encode and the more bandwidth headroom a smooth playback requires.";

// --- Inspect · Audio Track ---

export const AUDIO_BITRATE_INFO =
  "Average bitrate of the audio track alone. Speech stays clean at low rates, while music needs more; for " +
  "AAC, roughly 128 kbps stereo is transparent for most listeners.";

// --- Inspect · GOP / Keyframe Structure, and the seeking test under it ---

export const GOP_TEACH =
  `The <b>GOP (Group of Pictures)</b> is the span between keyframes (an IDR frame, which also bars later frames ` +
  `from referencing across it). Shorter GOPs lead to more keyframes, which means faster seeking but ` +
  `worse compression.` +
  `<ul>` +
  `<li><b>I-frames</b> self-contain everything needed to draw the picture within the frame itself.</li>` +
  `<li><b>IDR-frames</b> are a stronger form of an I-frame, which also bars every later frame from referencing ` +
  `anything before it so that a player can start decoding from that point.</li>` +
  `<li><b>P-frames</b> reference earlier frames, storing only what changed since then.</li>` +
  `<li><b>B-frames</b> reference both earlier <i>and later</i> frames, which compresses better but makes ` +
  `decode order ≠ presentation order, complicating random access.</li>` +
  `</ul>` +
  `<p>For behavioral annotations (ethograms, pose estimation, etc.) we encourage the use of a <b>fixed GOP</b> and <b>disabling B-frames</b> entirely ` +
  `to make random-access seeking fast and predictable.</p>`;

/**
 * Under the GOP histogram in the Full Analysis document, with gopRunNote added once a bar covers a
 * run of GOPs. The page draws no caption of its own: the bars sit under a heading that already
 * names them, and hovering one reports its frame count, or for a run, its GOPs and their lengths.
 */
export const GOP_HISTOGRAM_CAPTION = "GOP length per keyframe interval";

/**
 * What a bar of the GOP histogram stands for once each covers a run of GOPs rather than one: added to
 * the document's caption, and under the bars on the page, which has no caption to add it to. "Up to"
 * when the last run is shorter than the rest.
 */
export function gopRunNote(gopsPerBar: number, lastRunShorter: boolean): string {
  return `Each bar covers ${lastRunShorter ? "up to " : ""}${gopsPerBar.toLocaleString()} consecutive GOPs and shows the longest.`;
}

/** In the GOP card in place of the histogram, for a file with no keyframe table: none marked, or the
 * one that called every frame a keyframe emptied at load (see keyframesMislabelled). On the page only,
 * as UNKNOWN_DURATION_NOTE is; the document's GOP rows say it with their dashes. The decode times are
 * pointed to only where the seeking test can run, which it cannot on a video this browser cannot
 * decode (see AppState.originalUndecodable). */
export function keyframesUnmarkedNote(seekTestRuns: boolean): string {
  const note =
    "This file does not mark its keyframes correctly, so there are no GOPs to measure and no keyframe " +
    "distances for the seeking test to report.";
  return withDecodeTimes(note, seekTestRuns);
}

/** The same (see keyframesUnmarkedNote) for a file whose table was emptied because a decoder cannot
 * start on the frames it marks (see keyframesUnstartable). */
export function keyframesUnstartableNote(seekTestRuns: boolean): string {
  const note =
    "This file marks keyframes that a decoder cannot start on: the picture there is rebuilt over the next " +
    "frames (intra refresh) or depends on earlier ones. So its GOPs are not measured, and the seeking test " +
    "reports no keyframe distances.";
  return withDecodeTimes(note, seekTestRuns);
}

/** What the seeking test still measures on a file with no keyframe table, after `note`, where it runs. */
function withDecodeTimes(note: string, seekTestRuns: boolean): string {
  return seekTestRuns ? `${note} Its decode times still show what a seek costs.` : note;
}

/** What the seeking test measures, above its controls on the page. */
export const SEEK_TEST_INTRO =
  "Samples N evenly-spaced timestamps across the video and measures how far back the nearest keyframe is, " +
  "plus how long it takes to decode that frame.";

/**
 * Under the seeking test's scatter in the Full Analysis document. The page draws no caption of its
 * own: the plot's own axes name both quantities, and hovering a point reports its timestamp.
 */
export const SEEK_SCATTER_CAPTION = "Keyframe distance vs. decode time";

// --- Reencode with FFmpeg · the command builder, whose settings Compare Quality sweeps ---

/** What reencoding is, and why the command is the thing this tab produces. Heads the Reencode tab. */
export const REENCODE_INTRO =
  `<b>Reencoding</b> means decoding a video back to raw frames and compressing them again. That is what ` +
  `lets you change quality, resolution, frame rate or keyframe spacing, and it is lossy: each pass throws ` +
  `away detail the previous pass kept, so start from the original whenever you can.` +
  `<p><b>Transcoding</b> is the same operation into a <i>different</i> codec (H.264 to H.265, for instance); the ` +
  `terms are often used interchangeably, but transcoding implies the codec itself changes. Neither is ` +
  `<b>remuxing</b>, which lifts the already-compressed frames into a ` +
  `different container untouched, and so is lossless and nearly instant.</p>` +
  `<p>The command below runs <a href="https://ffmpeg.org/download.html" target="_blank" rel="noopener">` +
  `<b>ffmpeg</b></a> on your own machine, which is the way to do this for real work.</p>`;

/** What the preset actually trades, shown from the ⓘ beside the field in both tabs that offer it. */
export const X264_PRESET_INFO =
  "<b>Preset</b> sets how hard x264 works to compress, not how good the picture looks: that is CRF's job. At " +
  "the same CRF a slower preset reaches the same quality in a smaller file, and takes far longer to do it." +
  "<p>The returns fall off sharply, and the in-browser encoder is single-threaded, so the slowest presets can " +
  "take minutes over a few seconds of video.</p>";

/** Why resolution is its own knob rather than something CRF already covers, from the ⓘ beside the
 * field in both tabs that offer it. */
export const RESOLUTION_INFO =
  "<b>Resolution</b> is the biggest lever on file size, and not one CRF pulls: however hard CRF quantizes, it " +
  "still pays for every block in the frame, and halving each dimension deletes three quarters of them. Below " +
  "some bitrate, half resolution at a moderate CRF beats full resolution at a punishing one." +
  "<p><b>It is not the same kind of loss as CRF.</b> A keypoint stays localizable to sub-pixel precision " +
  "through a brutal CRF; resolution puts a hard floor under that precision, and nothing downstream recovers " +
  "it. Judge it against what the tracking needs, not only by how the A/B window looks.</p>";

/** What the two offered kernels trade, from the ⓘ beside the field that picks between them. */
export const SCALER_INFO =
  "<b>Scaler</b> is the kernel used for downsampling below 100% resolution. <code>lanczos</code> tends to be " +
  "sharper and maintains fine details such as whiskers, tail tips, or grid lines. <code>bicubic</code> is " +
  "softer and less prone to the faint ringing lanczos can leave along hard edges.";

/** How else to zoom and pan a video view, in the tooltips of the zoom row under each: the wheel zooms only
 * with a modifier held, which nothing on screen gives away. */
export const ZOOM_GESTURE_HINT = "Ctrl or Cmd + scroll over the video also zooms. Drag to pan.";

// --- The A/B window, under both encoding tabs ---

/** Why the A/B window offers two ways of drawing a downscaled encode back up. */
export const UPSCALE_VIEW_INFO =
  "A downscaled encode is drawn back at the source's size so both panes share one coordinate system. " +
  "<b>Blocks</b> repeats each encoded pixel, so you see exactly what survived the downscale, which is the " +
  "better view for judging what a tracking pipeline has left to work with. <b>Smooth</b> interpolates " +
  "between them, closer to what a player would put up. Neither changes the encode or its size.";

// --- Compare Quality · the run, the sweep and the command under its grid ---

/** What the frame-rate axis trades, from the ⓘ beside the tick list. */
export const FRAME_RATE_INFO =
  "<b>Frame rate</b> is a lever on size that no CRF reaches: half the rate is half the frames to store. " +
  "It is also the one setting here that throws away moments rather than detail, so a pipeline that tracks " +
  "or scores frame by frame loses samples, not sharpness.";

// --- Full Analysis ---

/** What the Full Analysis tab gathers, what the buttons under it write, and what its two views show. */
export const ANALYSIS_PANEL_INTRO =
  "Everything on the other tabs, gathered into one document: the container and track metadata, the bitrate " +
  "plot, the atom map, the GOP structure, and the <code>ffmpeg</code> command these settings produce. It holds " +
  "results and plots only, with the teaching explainers left out. Runs that have to be started by hand (the " +
  "seeking test, Compare Quality, an in-browser reencode) are added to it once you have run them, so run those " +
  "first if you want them in the document. " +
  "<p>Below is the document itself, not a preview of one: <b>Download HTML</b> writes exactly this, in a " +
  "single self-contained file with no external assets, and <b>Save as PDF</b> hands the same thing to the " +
  "browser's print dialog. The <b>Markdown</b> tab over it shows, in its place, the text " +
  "<b>Download Markdown</b> writes and <b>Copy Markdown</b> copies.</p>";
