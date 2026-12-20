// mp4box (https://github.com/gpac/mp4box.js) ships no TypeScript types at all: its dist bundle is a
// plain UMD/CJS build that just assigns `exports.createFile = MP4Box.createFile`. This declares the
// minimal surface this app actually uses (box tree + sample table), not the whole library.
declare module "mp4box" {
  export interface MP4BoxSample {
    size: number;
    cts: number;
    dts: number;
    is_sync: boolean;
    /** Where in the file the sample's bytes start. */
    offset: number;
    /** Which moof the sample was read from, on samples read from a fragment; absent otherwise. */
    moof_number?: number;
  }

  export interface MP4BoxTrackInfo {
    id: number;
    timescale: number;
  }

  export interface MP4BoxInfo {
    videoTracks: MP4BoxTrackInfo[];
  }

  /** A raw parsed box as produced by mp4box's internal BoxParser; only the fields this app reads. */
  export interface MP4BoxBox {
    type?: string;
    start?: number;
    /** 0 for a box that runs to the end of the file, which only an mdat may. */
    size?: number;
    /** The header's length: 8 bytes, or 16 for a box whose size needs 64 bits. */
    hdr_size?: number;
    boxes?: MP4BoxBox[];
  }

  /** The `btrt` BitRateBox, which declares a track's own rates in bits per second. */
  export interface MP4BoxBitRateBox {
    maxBitrate?: number;
    avgBitrate?: number;
  }

  /**
   * One `stsd` entry: the codec-specific sample entry (`avc1`, `hvc1`, `mp4a`, …). mp4box hangs a
   * container's children off it by name as well as collecting them in `boxes`, so the optional
   * child boxes this app reads are named fields here.
   */
  export interface MP4BoxSampleEntry {
    type?: string;
    /** The entry's bytes after its box header and the eight every sample entry starts with (six
     * reserved, then its data reference index), which mp4box keeps for an entry it does not parse
     * (`jpeg`, `mp4v`, `sowt`, ...): a picture's or a sound's fields, then the boxes after them. A
     * picture's width and height are 16 bytes in. */
    data?: Uint8Array;
    /** The picture's size, which mp4box reads off a visual entry it parses. */
    width?: number;
    height?: number;
    btrt?: MP4BoxBitRateBox;
    /** The H.264 decoder configuration, and how many bytes (less one) give each NAL unit's length. */
    avcC?: { lengthSizeMinusOne?: number };
    /** The HEVC one, likewise. */
    hvcC?: { lengthSizeMinusOne?: number };
  }

  /** A track's `stss` sync sample table: where the box starts, its header's length with the version
   * and flags, and its entries as written, which count samples from 1 (from 0 in some files). */
  export interface MP4BoxSyncSampleBox {
    start?: number;
    hdr_size?: number;
    sample_numbers?: ArrayLike<number>;
  }

  /**
   * One entry of a track's `elst` edit list: `segment_duration` of the presentation, in the movie's
   * timescale (the `mvhd`'s), played from `media_time` into the track's media, in the track's own
   * timescale, or nothing (an empty edit) where `media_time` is -1. The rate is a 16.16 fixed-point
   * number read as two signed halves, so half speed comes out as 0 and -32768.
   */
  export interface MP4BoxEditListEntry {
    segment_duration: number;
    media_time: number;
    media_rate_integer: number;
    media_rate_fraction: number;
  }

  /**
   * A `trak` and the chains down to its sample entries and its edit list, named the way mp4box
   * stores them. Every level is optional because a truncated or malformed file can leave any of them
   * unparsed, and most of a file's tracks carry no edit list at all.
   */
  export interface MP4BoxTrak {
    /** `flags` & 1 is "enabled", which ffmpeg reads as the track to play by default. */
    tkhd?: { track_id?: number; flags?: number };
    /** The tracks this one refers to, a box of ids per kind of reference: `chap` names the tracks a
     * QuickTime movie's chapters are in. */
    tref?: { boxes?: { type?: string; track_ids?: ArrayLike<number> }[] };
    edts?: { elst?: { entries?: MP4BoxEditListEntry[] } };
    mdia?: {
      /** The track's own ticks per second. */
      mdhd?: { timescale?: number };
      /** What the track holds: "vide", "soun", and so on. */
      hdlr?: { handler?: string };
      minf?: {
        stbl?: {
          stsd?: { entries?: MP4BoxSampleEntry[] };
          stss?: MP4BoxSyncSampleBox;
          /** A partial sync sample table, which mp4box does not parse and keeps as its bytes: the
           * version and flags, the count, then the entries, counting samples from 1. */
          stps?: { data?: Uint8Array };
          /** The moov's own time-to-sample table, by runs of samples: empty in a fragmented file whose
           * samples are all in its fragments. */
          stts?: { sample_counts?: ArrayLike<number> };
        };
      };
    };
    /** The sample list mp4box builds off the tables as it reads the moov (see buildTrakSampleLists),
     * and the totals it keeps beside it. */
    samples?: unknown[];
    samples_duration?: number;
    samples_size?: number;
  }

  export interface ISOFile {
    onReady: ((info: MP4BoxInfo) => void) | null;
    onError: ((error: string) => void) | null;
    boxes: MP4BoxBox[];
    /** Set once the `moov` has been parsed, which onReady having fired implies. `mvhd.timescale` is
     * the movie's own ticks per second, which the edit lists' durations are counted in. */
    moov?: { mvhd?: { timescale?: number }; traks?: MP4BoxTrak[] };
    appendBuffer(data: ArrayBuffer & { fileStart: number }): number | undefined;
    flush(): void;
    getTrackSamplesInfo(trackId: number): MP4BoxSample[];
    /** Builds `trak`'s sample list off its tables, once for every track when the moov has been read;
     * an own property set on the file is called in its place. */
    buildTrakSampleLists(trak: MP4BoxTrak): void;
  }

  interface MP4BoxNamespace {
    createFile(): ISOFile;
  }

  const MP4Box: MP4BoxNamespace;
  export default MP4Box;
}
