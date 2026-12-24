// mp4box (https://github.com/gpac/mp4box.js) as this app uses it: the file object it parses into, set to
// parse no more than the app needs, and what the app reads of that parse (box tree + sample table).
//
// The package's own types describe a whole, well-formed file, where the app opens whatever it is
// handed, so it reads the parse through the types below, in which anything may be missing. They pick
// their fields off the package's: a version of it that renames one fails the type check here.

import {
  type AllRegisteredBoxes,
  type Box,
  BoxParser,
  createFile,
  type ISOFile as PackageFile,
  type Sample,
  type VisualSampleEntry,
} from "mp4box";

type Moov = PackageFile["moov"];
type Trak = Moov["traks"][number];
type Mdia = Trak["mdia"];
type Stbl = Mdia["minf"]["stbl"];
type Elst = NonNullable<NonNullable<Trak["edts"]>["elst"]>;

/** The fields `K` of `T`, any of which a file may lack. */
type Some<T, K extends keyof T> = Partial<Pick<T, K>>;

/** `offset` is where in the file the sample's bytes start, and `moof_number` which moof it was read
 * from, on samples read from a fragment; absent otherwise. */
export type MP4BoxSample = Pick<Sample, "size" | "cts" | "dts" | "is_sync" | "offset" | "moof_number">;

/** The video tracks whose sample entry mp4box parses (see PICTURE_ENTRIES), each with its own ticks per
 * second, in the moov's order. */
export interface MP4BoxInfo {
  videoTracks: { id: number; timescale: number }[];
}

/** A raw parsed box; only the fields this app reads. `hdr_size` is the header's length: 8 bytes, or 16
 * for a box whose size needs 64 bits. */
export type MP4BoxBox = Some<Box, "type" | "start" | "size" | "hdr_size" | "boxes"> & {
  /** What a `tref` holds in place of `boxes`. */
  references?: MP4BoxBox[];
};

/**
 * One `stsd` entry: the codec-specific sample entry (`avc1`, `hvc1`, `mp4a`, …). mp4box hangs a
 * container's children off it by name as well as collecting them in `boxes`, so the optional
 * child boxes this app reads are named fields here.
 */
export type MP4BoxSampleEntry = Some<VisualSampleEntry, "width" | "height"> & {
  type?: Stbl["stsd"]["entries"][number]["type"];
  /** The entry's bytes after its box header and the eight every sample entry starts with (six
   * reserved, then its data reference index), which mp4box keeps for an entry it does not parse
   * (`jpeg`, `mp4v`, `sowt`, ...): a picture's or a sound's fields, then the boxes after them. A
   * picture's width and height are 16 bytes in, and fields of their own on an entry it parses. */
  data?: Box["data"];
  /** The `btrt` BitRateBox, which declares a track's own rates in bits per second. */
  btrt?: Some<AllRegisteredBoxes["btrt"], "maxBitrate" | "avgBitrate">;
  /** The H.264 decoder configuration, and how many bytes (less one) give each NAL unit's length. */
  avcC?: Some<NonNullable<VisualSampleEntry["avcC"]>, "lengthSizeMinusOne">;
  /** The HEVC one, likewise. */
  hvcC?: Some<NonNullable<VisualSampleEntry["hvcC"]>, "lengthSizeMinusOne">;
};

/**
 * One entry of a track's `elst` edit list: `segment_duration` of the presentation, in the movie's
 * timescale (the `mvhd`'s), played from `media_time` into the track's media, in the track's own
 * timescale, or nothing (an empty edit) where `media_time` is -1. The rate is a 16.16 fixed-point
 * number read as two signed halves, so half speed comes out as 0 and -32768.
 */
export type MP4BoxEditListEntry = Pick<
  Elst["entries"][number],
  "segment_duration" | "media_time" | "media_rate_integer" | "media_rate_fraction"
>;

/**
 * A `trak` and the chains down to its sample entries and its edit list, named the way mp4box
 * stores them. Every level is optional because a truncated or malformed file can leave any of them
 * unparsed, and a track may carry no edit list at all.
 *
 * `samples` is the sample list mp4box builds off the tables as it reads the moov (see
 * buildTrakSampleLists), with the totals it keeps beside it.
 */
export type MP4BoxTrak = Some<Trak, "samples" | "samples_duration" | "samples_size"> & {
  /** `flags` & 1 is "enabled", which ffmpeg reads as the track to play by default. */
  tkhd?: Some<Trak["tkhd"], "track_id" | "flags">;
  /** The tracks this one refers to, a box of ids per kind of reference: `chap` names the tracks a
   * QuickTime movie's chapters are in. */
  tref?: { references?: Some<Trak["tref"]["references"][number], "type" | "track_ids">[] };
  edts?: { elst?: { entries?: MP4BoxEditListEntry[] } };
  mdia?: {
    /** The track's own ticks per second. */
    mdhd?: Some<Mdia["mdhd"], "timescale">;
    /** What the track holds: "vide", "soun", and so on. */
    hdlr?: Some<Mdia["hdlr"], "handler">;
    minf?: {
      stbl?: {
        stsd?: { entries?: MP4BoxSampleEntry[] };
        /** The sync sample table: where the box starts, its header's length with the version and
         * flags, and its entries as written, which count samples from 1 (from 0 in some files). */
        stss?: Some<Stbl["stss"], "start" | "hdr_size" | "sample_numbers">;
        /** A partial sync sample table, which mp4box does not parse and keeps as its bytes: the
         * version and flags, the count, then the entries, counting samples from 1. */
        stps?: Some<Box, "data">;
        /** The moov's own time-to-sample table, by runs of samples: empty in a fragmented file whose
         * samples are all in its fragments. */
        stts?: Some<Stbl["stts"], "sample_counts">;
      };
    };
  };
};

/** The file object mp4box parses into (see createMp4BoxFile). */
export interface ISOFile {
  boxes: MP4BoxBox[];
  /** Set once the `moov` has been parsed. `mvhd.timescale` is the movie's own ticks per second, which
   * the edit lists' durations are counted in. */
  moov?: { mvhd?: Some<Moov["mvhd"], "timescale">; traks?: MP4BoxTrak[] };
  appendBuffer(data: ArrayBuffer & { fileStart: number }): number | undefined;
  flush(): void;
  getTrackSamplesInfo(trackId: number): MP4BoxSample[];
  /** Builds `trak`'s sample list off its tables, once for every track when the moov has been read;
   * an own property set on the file is called in its place. */
  buildTrakSampleLists(trak: MP4BoxTrak): void;
}

const words = (list: string): Set<string> => new Set(list.split(" "));

/** The boxes mp4box parses here: those this app reads, those mp4box makes its sample lists from, and
 * those that only hold others, which the atom map shows. */
export const PARSED_BOXES: ReadonlySet<string> = words(
  "ftyp mdat mvhd tkhd tref elst mdhd hdlr stsd btrt avcC hvcC " +
    "stts ctts stsc stsz stz2 stco co64 stss sdtp stdp subs sbgp trex tfhd tfdt trun " +
    "moov trak edts mdia minf dinf stbl mvex moof traf mfra udta meta " +
    "trgr tapt strk strd hnti hinf iprp ipco grpl meco sinf schi rinf vttc j2kH etyp",
);

/**
 * The sample entries it parses, all of them a picture's: H.264, HEVC, VVC, VP8 and VP9, AV1, JPEG 2000
 * (`mjp2`) and a few more, every codec a browser decodes among them. A track under one of these is
 * read as video and cut into an MP4 (see chooseVideoTrack and cutContainerFor). `mp4v` is not one, as
 * its codec is told off the entry's bytes (see sampleEntryCodec), which mp4box keeps only unparsed.
 */
export const PICTURE_ENTRIES: ReadonlySet<string> = words(
  "avc1 avc2 avc3 avc4 hvc1 hev1 hvt1 lhe1 dvh1 dvhe vvc1 vvi1 vvs1 vvcN vp08 vp09 av01 dav1 avs3 mjp2 j2ki mjpg uncv encv",
);

/** Takes the parsers of all but `types` out of `registry`. */
function keepOnly(registry: object, types: ReadonlySet<string>): void {
  for (const type of Object.keys(registry)) if (!types.has(type)) Reflect.deleteProperty(registry, type);
}

/**
 * A file for mp4box to parse into. mp4box has parsers for some 200 kinds of box, and one that meets
 * contents it does not expect throws out of appendBuffer: a tag of an unusual length would end the
 * load of a video that reads fine. So it is left those the app has a use for, and keeps any other box
 * as its bytes, with its place and size, which is all the atom map shows.
 */
export function createMp4BoxFile(): ISOFile {
  keepOnly(BoxParser.box, PARSED_BOXES);
  keepOnly(BoxParser.uuid, PARSED_BOXES);
  keepOnly(BoxParser.sampleEntry, PICTURE_ENTRIES);
  // Without the option, mp4box stops at a box whose type is not four printable ASCII characters, as
  // some tags' are not (`©xyz`), nor the zeros some files end in.
  const file = createFile(false, undefined, { allowInvalidBoxTypes: true });
  // Else it would throw listing the still pictures a file can hold beside its tracks, whose boxes it
  // now keeps as bytes.
  file.itemListBuilt = true;
  return file;
}
