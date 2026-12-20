// Codec knowledge base: infers codec family from mediabunny's short codec id (the same identifiers
// it accepts in Conversion's `codec:` option) and parses profile/level/tier out of the RFC 6381 codec
// parameter string (e.g. "avc1.640028") when the format is known. A codec mediabunny names none of is
// known by the sample entry it is stored under instead (see describeSampleEntry). What each codec *is*
// reads out of CODEC_DESCRIPTIONS in lib/explainers, with the rest of the app's copy.

import { CODEC_DESCRIPTIONS, PCM_DESCRIPTION } from "./explainers";
import type { CodecDetail, CodecInfo } from "./types";

interface CodecKbEntry {
  family: string;
  fullName: string;
  year: number | null;
  description: string;
  parse?: (codecString: string | null) => CodecDetail[];
}

const AVC_PROFILES: Record<number, string> = {
  66: "Baseline",
  77: "Main",
  88: "Extended",
  100: "High",
  110: "High 10",
  122: "High 4:2:2",
  244: "High 4:4:4 Predictive",
};

const HEVC_PROFILES: Record<number, string> = {
  1: "Main",
  2: "Main 10",
  3: "Main Still Picture",
  4: "Range Extensions",
};

const AAC_OBJECT_TYPES: Record<number, string> = {
  2: "AAC-LC (Low Complexity)",
  5: "HE-AAC (SBR)",
  29: "HE-AAC v2 (SBR + PS)",
  4: "AAC LTP",
  42: "xHE-AAC",
};

// AV1's level field is an index into a fixed table, not level×10 like VP9: levels 2.0-2.3, 3.0-3.3,
// ... 7.0-7.3 map to consecutive indices 0-23.
const AV1_LEVELS = Array.from({ length: 24 }, (_, i) => `${2 + Math.floor(i / 4)}.${i % 4}`);

const AV1_PROFILES = ["Main", "High", "Professional"];

const CODEC_KB: Partial<Record<string, CodecKbEntry>> = {
  avc: {
    family: "H.264 / AVC",
    fullName: "Advanced Video Coding",
    year: 2003,
    description: CODEC_DESCRIPTIONS.avc,
    parse: (cs) => {
      const m = /^avc[13]\.([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(cs || "");
      if (!m) return [];
      const profileIdc = parseInt(m[1], 16);
      const levelIdc = parseInt(m[3], 16);
      return [
        { label: "Profile", value: AVC_PROFILES[profileIdc] || `0x${m[1]}` },
        { label: "Level", value: (levelIdc / 10).toFixed(1) },
      ];
    },
  },
  hevc: {
    family: "H.265 / HEVC",
    fullName: "High Efficiency Video Coding",
    year: 2013,
    description: CODEC_DESCRIPTIONS.hevc,
    parse: (cs) => {
      const m = /^(?:hev1|hvc1)\.[ABC]?(\d+)\.[0-9A-Fa-f]+\.([LH])(\d+)/.exec(cs || "");
      if (!m) return [];
      return [
        { label: "Profile", value: HEVC_PROFILES[parseInt(m[1], 10)] || `Profile ${m[1]}` },
        { label: "Tier", value: m[2] === "H" ? "High" : "Main" },
        { label: "Level", value: (parseInt(m[3], 10) / 30).toFixed(1) },
      ];
    },
  },
  vp9: {
    family: "VP9",
    fullName: "VP9",
    year: 2013,
    description: CODEC_DESCRIPTIONS.vp9,
    parse: (cs) => {
      const m = /^vp0?9\.(\d{2})\.(\d{2})\.(\d{2})/.exec(cs || "");
      if (!m) return [];
      return [
        { label: "Profile", value: parseInt(m[1], 10) },
        { label: "Level", value: (parseInt(m[2], 10) / 10).toFixed(1) },
        { label: "Bit depth", value: parseInt(m[3], 10) + "-bit" },
      ];
    },
  },
  av1: {
    family: "AV1",
    fullName: "AOMedia Video 1",
    year: 2018,
    description: CODEC_DESCRIPTIONS.av1,
    parse: (cs) => {
      const m = /^av01\.(\d)\.(\d{2})([MH])\.(\d{2})/.exec(cs || "");
      if (!m) return [];
      return [
        { label: "Profile", value: AV1_PROFILES[parseInt(m[1], 10)] || m[1] },
        { label: "Level", value: AV1_LEVELS[parseInt(m[2], 10)] || m[2] },
        { label: "Tier", value: m[3] === "M" ? "Main" : "High" },
        { label: "Bit depth", value: parseInt(m[4], 10) + "-bit" },
      ];
    },
  },
  vp8: {
    family: "VP8",
    fullName: "VP8",
    year: 2008,
    description: CODEC_DESCRIPTIONS.vp8,
  },
  prores: {
    family: "Apple ProRes",
    fullName: "ProRes",
    year: 2007,
    description: CODEC_DESCRIPTIONS.prores,
  },
  aac: {
    family: "AAC",
    fullName: "Advanced Audio Coding",
    year: 1997,
    description: CODEC_DESCRIPTIONS.aac,
    parse: (cs) => {
      const m = /^mp4a\.40\.(\d+)/.exec(cs || "");
      if (!m) return [];
      return [{ label: "Profile", value: AAC_OBJECT_TYPES[parseInt(m[1], 10)] || `Object type ${m[1]}` }];
    },
  },
  opus: {
    family: "Opus",
    fullName: "Opus",
    year: 2012,
    description: CODEC_DESCRIPTIONS.opus,
  },
  mp3: {
    family: "MP3",
    fullName: "MPEG-1/2 Audio Layer III",
    year: 1993,
    description: CODEC_DESCRIPTIONS.mp3,
  },
  vorbis: {
    family: "Vorbis",
    fullName: "Ogg Vorbis",
    year: 2000,
    description: CODEC_DESCRIPTIONS.vorbis,
  },
  flac: {
    family: "FLAC",
    fullName: "Free Lossless Audio Codec",
    year: 2001,
    description: CODEC_DESCRIPTIONS.flac,
  },
  ac3: {
    family: "Dolby Digital (AC-3)",
    fullName: "Dolby Digital",
    year: 1991,
    description: CODEC_DESCRIPTIONS.ac3,
  },
  eac3: {
    family: "Dolby Digital Plus (E-AC-3)",
    fullName: "Enhanced AC-3",
    year: 2005,
    description: CODEC_DESCRIPTIONS.eac3,
  },
  ulaw: {
    family: "G.711 μ-law",
    fullName: "μ-law companded PCM",
    year: 1972,
    description: CODEC_DESCRIPTIONS.ulaw,
  },
  alaw: {
    family: "G.711 A-law",
    fullName: "A-law companded PCM",
    year: 1972,
    description: CODEC_DESCRIPTIONS.alaw,
  },
  // Video codecs mediabunny names none of, under the knowledge base's own ids (see
  // SAMPLE_ENTRIES). Motion JPEG has no one standard to date it by.
  mjpeg: {
    family: "Motion JPEG",
    fullName: "Motion JPEG",
    year: null,
    description: CODEC_DESCRIPTIONS.mjpeg,
  },
  mpeg4: {
    family: "MPEG-4 Part 2",
    fullName: "MPEG-4 Visual",
    year: 1999,
    description: CODEC_DESCRIPTIONS.mpeg4,
  },
  mpeg2: {
    family: "MPEG-2 Video",
    fullName: "MPEG-2 Part 2 (H.262)",
    year: 1995,
    description: CODEC_DESCRIPTIONS.mpeg2,
  },
  mpeg1: {
    family: "MPEG-1 Video",
    fullName: "MPEG-1 Part 2",
    year: 1993,
    description: CODEC_DESCRIPTIONS.mpeg1,
  },
  h263: {
    family: "H.263",
    fullName: "H.263",
    year: 1996,
    description: CODEC_DESCRIPTIONS.h263,
  },
  dnxhd: {
    family: "Avid DNxHD / DNxHR",
    fullName: "Avid DNxHD / DNxHR",
    year: 2004,
    description: CODEC_DESCRIPTIONS.dnxhd,
  },
  png: {
    family: "PNG",
    fullName: "Portable Network Graphics",
    year: 1996,
    description: CODEC_DESCRIPTIONS.png,
  },
  qtrle: {
    family: "QuickTime Animation",
    fullName: "QuickTime Animation (RLE)",
    year: 1991,
    description: CODEC_DESCRIPTIONS.qtrle,
  },
  theora: {
    family: "Theora",
    fullName: "Theora",
    year: 2004,
    description: CODEC_DESCRIPTIONS.theora,
  },
  jpeg2000: {
    family: "JPEG 2000",
    fullName: "JPEG 2000",
    year: 2000,
    description: CODEC_DESCRIPTIONS.jpeg2000,
  },
};

/** `prefix` followed by each of `suffixes`: the codes QuickTime gives one family's variants. */
const family = (prefix: string, suffixes: string): string[] => [...suffixes].map((c) => prefix + c);

/**
 * The sample entries (see sampleEntryCodec) each codec mediabunny names none of is stored under, by
 * the knowledge base's id: QuickTime's four-character codes as ffmpeg reads them (isom.c), and an MP4's
 * `mp4v` with the objectTypeIndication its esds gives (ISO/IEC 14496-1's table, as RFC 6381 writes it).
 * ProRes needs none: mediabunny names it.
 */
const SAMPLE_ENTRIES: Record<string, string[]> = {
  mjpeg: ["jpeg", "mjpa", "mjpb", "AVDJ", "dmb1", "mp4v.6c"],
  mpeg4: ["mp4v.20"],
  mpeg2: [
    "m2v1",
    "mp2v",
    "AVmp",
    ...family("hdv", "123456789a"),
    ...family("xd5", "123456789abcdef"),
    ...family("xdv", "123456789abcdef"),
    "xdhd",
    "xdh2",
    ...["mx3n", "mx3p", "mx4n", "mx4p", "mx5n", "mx5p"],
    ...family("mp4v.6", "012345"),
  ],
  mpeg1: ["m1v1", "m1v ", "mp4v.6a"],
  h263: ["s263", "h263", "H263"],
  dnxhd: ["AVdh", "AVdn"],
  png: ["png ", "mp4v.6d"],
  qtrle: ["rle "],
  theora: ["theo"],
  jpeg2000: ["mjp2", "mp4v.6e"],
};

/** The codec stored under each sample entry in SAMPLE_ENTRIES, looked up the other way. */
const SAMPLE_ENTRY_CODECS = new Map(
  Object.entries(SAMPLE_ENTRIES).flatMap(([codec, entries]) => entries.map((entry) => [entry, codec] as const)),
);

export function describeCodec(shortCodec: string | null | undefined, codecString: string | null): CodecInfo | null {
  if (!shortCodec) return null;
  if (shortCodec.startsWith("pcm-")) {
    return {
      family: "PCM (uncompressed)",
      fullName: "Pulse-Code Modulation",
      year: null,
      description: PCM_DESCRIPTION,
      details: [],
    };
  }
  // Own entries only, so a name every object inherits (constructor, __proto__, ...) is not taken
  // for a codec.
  const info = Object.hasOwn(CODEC_KB, shortCodec) ? CODEC_KB[shortCodec] : undefined;
  if (!info) return null;
  return {
    family: info.family,
    fullName: info.fullName,
    year: info.year,
    description: info.description,
    details: info.parse?.(codecString) ?? [],
  };
}

/**
 * What the codec stored under the sample entry `entry` (see sampleEntryCodec) is, for a track
 * mediabunny names no codec for: null for an entry the knowledge base has nothing on.
 */
export function describeSampleEntry(entry: string | null): CodecInfo | null {
  return describeCodec(entry == null ? null : SAMPLE_ENTRY_CODECS.get(entry), entry);
}
