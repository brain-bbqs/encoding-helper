// File loading orchestration: drag/drop, file picker, remote URL. Parses the file with both
// mp4box.js (box tree + sample table) and mediabunny (metadata), then hands off to the per-tab
// renderers.
//
// The demos page (ui/demosPage.ts) is a fourth way in and has no controls of its own here: it hands
// a demo's URL to the FileLoader this module returns, which is the same path the URL box takes.

import { errorMessage, fmtBytes } from "@brain-bbqs/utils";
import { readSrcFromUrl, writeSrcToUrl } from "../lib/appUrl";
import { resetIcon } from "@brain-bbqs/ui";
import { ChunkedSource } from "../lib/chunkedSource";
import { carriesFiles, refuseStrayFileDrops } from "../lib/fileDrags";
import { cutContainerFor, mp4HoldsAudio } from "../lib/coreCodecs";
import { ensureMediabunny } from "../lib/mediabunny";
import { loadMediabunnyMetadata } from "../lib/mediabunnyMeta";
import {
  canCutStretches,
  chooseVideoTrack,
  defaultAudioTrackId,
  detectFaststart,
  extractBoxTree,
  extractDeclaredBitrate,
  extractSampleAnalysis,
  framesDecodedFrom,
  nalLayout,
  parseWithMp4Box,
  sampleEntryCodec,
  trackNumber,
  withoutKeyframes,
} from "../lib/mp4boxParser";
import type { NalLayout } from "../lib/nalUnits";
import { isPickerDismissed } from "../lib/save";
import { resetState, state, stateGeneration } from "../lib/state";
import { patchedBlob, patchingFetch, type StssPatch, zeroBasedStssPatch } from "../lib/stssRepair";
import type { MediabunnyMetadata, SampleAnalysis, SampleInfo } from "../lib/types";
import { BROWSER_CANNOT_START, ffmpegDecodeStart, packetReader, readPacketFindings } from "../lib/videoPackets";
import type { Input, Source } from "mediabunny";
import type { AppElements } from "./elements";

interface FileLoadingCallbacks {
  onLoaded: () => void;
}

/** The two ways in, for anything outside this module that has a file or a URL to open. */
interface FileLoader {
  loadFile(file: File): Promise<void>;
  /** `name` is what the file is called in the app, for a URL whose last segment is not a file name. */
  loadUrl(url: string, name?: string): Promise<void>;
}

function showError(els: AppElements, msg: string): void {
  els.errorMsg.textContent = msg;
  els.errorMsg.style.display = "block";
}

function hideError(els: AppElements): void {
  els.errorMsg.style.display = "none";
}

function setLoadingUi(els: AppElements, text: string): void {
  els.dropZone.classList.add("collapsed");
  els.miniName.textContent = text;
}

function showMiniLoaded(els: AppElements, name: string, size: number): void {
  els.dropZone.classList.add("collapsed");
  els.miniName.textContent = name;
  els.miniSize.textContent = size ? `(${fmtBytes(size)})` : "";
}

/** The sample table's frames over the `seconds` the whole file runs for, or null without either. */
function estimateFpsFromSamples(seconds: number | null): number | null {
  if (!state.samples.length || seconds == null || seconds <= 0) return null;
  return state.samples.length / seconds;
}

/**
 * Whether a file whose frames stop being readable at `unreadableFromSec` has none to show before that:
 * every frame is shown from there on, as when ffmpeg writes no frame into the moov's own table and
 * every fragment points at the wrong bytes (see SampleAnalysis), or the readable ones are all shown
 * before zero, where every tab starts. Ended there, such a file would last no time, or less than none.
 */
function nothingReadable(samples: SampleInfo[], unreadableFromSec: number): boolean {
  return unreadableFromSec <= 0 || !samples.some((s) => s.ctsSec < unreadableFromSec);
}

/**
 * Why this browser cannot decode the file's video (see AppState.originalUndecodable), or null.
 *
 * The video track says whether the browser has a decoder for it: a Chromium without HEVC, for one,
 * says no to an iPhone's video, which ffmpeg.wasm still encodes from. A check that cannot answer, by
 * throwing or having no such method, counts as a yes: the panes then try and fail as they would with
 * no check at all, rather than hiding an original that may well decode.
 */
async function undecodableReason(meta: MediabunnyMetadata): Promise<string | null> {
  if (!meta.videoTrack) return null;
  let decodable: boolean;
  try {
    decodable = await meta.videoTrack.canDecode();
  } catch {
    decodable = true;
  }
  if (decodable) return null;
  const vt = meta.tracks.find((t) => t.kind === "video");
  const name = vt?.codecInfo?.family ?? (vt && vt.codec !== "unknown" ? vt.codec : null);
  return `this browser cannot decode ${name ?? "this video's codec"}`;
}

/**
 * What mediabunny reads the file through: the File, or the URL, with a sync sample table numbered
 * from 0 repaired on the way where `patch` says so (see lib/stssRepair). The app's own parse and
 * ffmpeg read the file as it is, and both read such a table right.
 */
function mediabunnySource(
  mb: typeof import("mediabunny"),
  media: { file: File } | { url: string },
  patch: StssPatch | null,
): Source {
  if ("file" in media) return new mb.BlobSource(patch ? patchedBlob(media.file, patch) : media.file);
  return patch ? new mb.UrlSource(media.url, { fetchFn: patchingFetch(patch) }) : new mb.UrlSource(media.url);
}

/**
 * The parse's analysis as the video's own packets correct it (see lib/videoPackets), why this browser
 * cannot show its frames, if it cannot, and whether a decoder cannot start on the keyframes. A table that
 * calls every frame a keyframe in a stream whose frames say otherwise is emptied, as is one whose
 * keyframes a decoder cannot start on, so its stretches are trimmed rather than cut at frames that cannot
 * be decoded on their own. The keyframe checks look no further into the file than `readableSeconds`,
 * where it stops being readable.
 *
 * The frames a trim counts start where ffmpeg's decoder does, which is looked for only on a file that
 * is trimmed: on a recording begun part-way into a long GOP that is hundreds of packets, tens of
 * megabytes over a URL, for a count a file cut at its keyframes never uses. Such a file keeps the
 * parse's count, from its first frame.
 */
async function readVideo(
  mb: typeof import("mediabunny"),
  meta: MediabunnyMetadata,
  analysis: SampleAnalysis,
  layout: NalLayout | null,
  readableSeconds: number,
): Promise<{ analysis: SampleAnalysis; undecodable: string | null; keyframesUnstartable: boolean }> {
  const codecReason = await undecodableReason(meta);
  if (!meta.videoTrack) return { analysis, undecodable: codecReason, keyframesUnstartable: false };
  const reader = packetReader(mb, meta.videoTrack);
  const findings = await readPacketFindings(reader, {
    samples: analysis.samples,
    keyframeTimesSec: analysis.keyframeTimestampsSec,
    layout,
    readableSeconds,
    browserDecodes: codecReason == null,
  });
  const { keyframesUnstartable } = findings;
  const read = findings.keyframesMislabelled || keyframesUnstartable ? withoutKeyframes(analysis) : analysis;
  // The codec first: no frame decodes at all, wherever it would start.
  const undecodable = codecReason ?? (findings.browserCannotStart ? BROWSER_CANNOT_START : null);
  if (canCutStretches(read)) return { analysis: read, undecodable, keyframesUnstartable };
  const start = await ffmpegDecodeStart(reader, layout);
  const frameTimesSec = framesDecodedFrom(read.samples, start);
  return { analysis: { ...read, frameTimesSec }, undecodable, keyframesUnstartable };
}

/** What a load was asked to open: a File the reader picked or dropped, or a URL to fetch. */
type LoadRequest = { kind: "file"; file: File } | { kind: "url"; url: string; name?: string };

/** Ends a load that a later load or a Reset has replaced. */
class LoadSuperseded extends Error {}

async function loadSource(els: AppElements, callbacks: FileLoadingCallbacks, req: LoadRequest): Promise<void> {
  hideError(els);
  resetState();
  // Taken after this load's own reset: a later load or a Reset resets again, and from then on the
  // page and the state are theirs, so this load leaves both alone, failure message included.
  const generation = stateGeneration();
  const superseded = (): boolean => stateGeneration() !== generation;
  const stillWanted = (): void => {
    if (superseded()) throw new LoadSuperseded();
  };
  // The Input this load opened, until the state takes it over: until then nothing else would ever
  // release it.
  let unclaimed: Input | null = null;
  setLoadingUi(els, "Reading file…");
  try {
    let source: ChunkedSource;
    // What mediabunny reads: the File whenever there is one (picked locally, or a URL that resolved
    // to one), else the URL itself.
    let media: { file: File } | { url: string };
    if (req.kind === "file") {
      source = ChunkedSource.fromFile(req.file);
      media = { file: req.file };
    } else {
      source = await ChunkedSource.fromUrl(req.url, req.name);
      stillWanted();
      media = source.kind === "file" && source.file instanceof File ? { file: source.file } : { url: req.url };
    }
    showMiniLoaded(els, source.name, source.size);

    setLoadingUi(els, "Parsing MP4 structure (mp4box.js)…");
    const { mp4boxFile, info } = await parseWithMp4Box(source, (p) => {
      if (!superseded()) setLoadingUi(els, `Parsing MP4 structure… ${(p * 100).toFixed(0)}%`);
    });
    stillWanted();
    const boxes = extractBoxTree(mp4boxFile);

    const video = chooseVideoTrack(mp4boxFile, info);
    if (!video) {
      throw new Error("No video track found in this file.");
    }
    const videoTrackId = video.id;
    const parsed = extractSampleAnalysis(mp4boxFile, videoTrackId, video.timescale);
    const unreadableFrom = parsed.unreadableFromSec;
    if (unreadableFrom != null && nothingReadable(parsed.samples, unreadableFrom)) {
      throw new Error(
        "No frame of this file can be read: every fragment points at the wrong bytes, as ffmpeg writes " +
          "them when global_sidx is among its -movflags but neither default_base_moof nor omit_tfhd_offset is.",
      );
    }
    const declaredVideoBitrate = extractDeclaredBitrate(mp4boxFile, videoTrackId);
    const audioTrackId = defaultAudioTrackId(mp4boxFile);
    const audioFitsMp4 = audioTrackId == null || mp4HoldsAudio(sampleEntryCodec(mp4boxFile, audioTrackId));

    setLoadingUi(els, "Reading metadata (mediabunny)…");
    const mb = await ensureMediabunny();
    stillWanted();
    const mbSource = mediabunnySource(mb, media, zeroBasedStssPatch(mp4boxFile, videoTrackId));
    unclaimed = new mb.Input({ source: mbSource, formats: mb.ALL_FORMATS });
    const videoEntry = sampleEntryCodec(mp4boxFile, videoTrackId);
    const meta = await loadMediabunnyMetadata(
      unclaimed,
      { number: video.number, sampleEntry: videoEntry },
      audioTrackId == null ? null : trackNumber(mp4boxFile, audioTrackId),
    );
    // Cut short where the frames stop being readable, so no tab samples, seeks or encodes past it:
    // mediabunny counts the frames after it, which no reader decodes. It is past zero and has a frame
    // shown before it (see nothingReadable), so what is left is more than no time.
    const cut = unreadableFrom != null && unreadableFrom < meta.duration;
    const duration = cut ? unreadableFrom : meta.duration;
    const read = await readVideo(mb, meta, parsed, nalLayout(mp4boxFile, videoTrackId), duration);
    const analysis = read.analysis;
    stillWanted();

    // All in one go, after the last await: the state names a file only once that file has loaded,
    // which is what the demos page reads to decide whether there are tabs to show.
    state.source = source;
    state.file = "file" in media ? media.file : null;
    state.input = unclaimed;
    unclaimed = null;
    state.boxes = boxes;
    state.faststart = detectFaststart(boxes);
    state.samples = analysis.samples;
    state.gopLengths = analysis.gopLengths;
    state.hasBFrames = analysis.hasBFrames;
    state.keyframeTimestampsSec = analysis.keyframeTimestampsSec;
    state.keyframeSeekTimesSec = analysis.keyframeSeekTimesSec;
    state.keyframesUnstartable = read.keyframesUnstartable;
    state.decodeLagSec = analysis.decodeLagSec;
    state.unreadableFromSec = analysis.unreadableFromSec;
    state.frameTimesSec = analysis.frameTimesSec;
    state.rawShiftSec = analysis.rawShiftSec;
    state.videoTrackId = videoTrackId;
    state.audioTrackId = audioTrackId;
    state.audioFitsMp4 = audioFitsMp4;
    state.cutContainer = cutContainerFor({ listed: video.listed, entry: videoEntry }, audioFitsMp4);
    state.declaredVideoBitrate = declaredVideoBitrate;
    state.videoTrack = meta.videoTrack;
    state.originalUndecodable = read.undecodable;
    state.format = meta.format;
    state.mimeType = meta.mimeType;
    state.duration = duration;
    state.wholeDuration = cut ? meta.duration : null;
    state.tags = meta.tags;
    state.tracks = meta.tracks;
    state.fps = meta.fps || estimateFpsFromSamples(meta.duration);

    // Hidden again, not only at the start: the previous file's tabs stay up while this one loads,
    // and a seeking run started there fails into this slot once it finds the state emptied.
    hideError(els);
    els.app.style.display = "block";
    // Only a remote URL can be handed to someone else; a local file leaves the address bar clean.
    writeSrcToUrl(req.kind === "url" ? req.url : null);
    callbacks.onLoaded();
    showMiniLoaded(els, source.name, source.size);
  } catch (err) {
    unclaimed?.dispose();
    if (superseded()) return;
    console.error("[encoding-helper] load failed:", err);
    // The file before this one went at the reset above, and whatever this one got as far as goes
    // here, so the tabs come down too rather than showing either under the error. The address bar
    // drops the file before this one; a URL that failed keeps its own link, since a reload may well
    // open it (a dropped connection, a host that was down), where a local file has nothing to reload.
    resetState();
    els.app.style.display = "none";
    writeSrcToUrl(req.kind === "url" ? req.url : null);
    showError(els, errorMessage(err));
    els.dropZone.classList.remove("collapsed");
  }
}

/**
 * Puts the page back to where it was before a file was loaded.
 *
 * The whole dropzone comes back rather than the file picker alone, so the demo browser and the URL
 * box are reachable again: this is the way back out of a loaded file, not a shortcut to loading
 * another one. The parsed file goes with it: what the tabs were showing is about a file that is no
 * longer open, and the mediabunny inputs behind it hold decoders worth releasing. So does a load
 * still under way, which the reset supersedes: left to finish, it would open a file the reader has
 * just backed out of.
 */
function resetToDropZone(els: AppElements): void {
  hideError(els);
  resetState();
  els.app.style.display = "none";
  els.dropZone.classList.remove("collapsed");
  els.miniName.textContent = "";
  els.miniSize.textContent = "";
  els.urlInput.value = "";
  els.urlRow.style.display = "none";
  // Nothing is loaded, so the address bar should not offer a file to whoever the link is sent to.
  writeSrcToUrl(null);
}

async function pickFile(els: AppElements): Promise<File | null> {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: "Video files", accept: { "video/*": [".mp4", ".m4v", ".mov"] } }],
        multiple: false,
      });
      return await handle.getFile();
    } catch (e) {
      if (isPickerDismissed(e)) return null;
      console.warn("[encoding-helper] File System Access API failed, falling back:", e);
    }
  }
  return new Promise((resolve) => {
    els.fileInput.onchange = () => resolve(els.fileInput.files?.[0] || null);
    // Emptied first: browsers fire no change event for a pick that matches what the input already
    // holds, so the file opened before a Reset could not be picked again.
    els.fileInput.value = "";
    els.fileInput.click();
  });
}

export function initFileLoadingUi(els: AppElements, callbacks: FileLoadingCallbacks): FileLoader {
  // The two ways in this hands back, which the page's own controls below open files through too.
  const loadFile = (file: File): Promise<void> => loadSource(els, callbacks, { kind: "file", file });
  const loadUrl = (url: string, name?: string): Promise<void> => loadSource(els, callbacks, { kind: "url", url, name });

  // Drawn rather than written: the button is the width of its mark in the loaded file's bar, and
  // the mark is the one bbqs-uploader uses for the same "start again" gesture.
  els.resetBtn.append(resetIcon(15));

  els.pickFileBtn.addEventListener("click", () => {
    void pickFile(els).then((file) => {
      if (file) void loadFile(file);
    });
  });
  els.resetBtn.addEventListener("click", () => resetToDropZone(els));
  els.showUrlBtn.addEventListener("click", () => {
    els.urlRow.style.display = els.urlRow.style.display === "none" ? "flex" : "none";
    if (els.urlRow.style.display === "flex") els.urlInput.focus();
  });
  els.loadUrlBtn.addEventListener("click", () => {
    const url = els.urlInput.value.trim();
    if (url) void loadUrl(url);
  });
  els.urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") els.loadUrlBtn.click();
  });

  // Only a drag carrying files is the zone's to take. A link or text dragged onto the URL box inside
  // it is left to the browser, which puts it in the box. Anywhere else on the zone it has nowhere to
  // go, and the browser would open it instead, so it is refused: with no drop effect, there is no drop.
  els.dropZone.addEventListener("dragover", (e) => {
    if (!carriesFiles(e)) {
      if (e.target !== els.urlInput && e.dataTransfer) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
      }
      return;
    }
    e.preventDefault();
    els.dropZone.classList.add("dragover");
  });
  els.dropZone.addEventListener("dragleave", () => els.dropZone.classList.remove("dragover"));
  els.dropZone.addEventListener("drop", (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    els.dropZone.classList.remove("dragover");
    const file = e.dataTransfer?.files[0];
    if (file) void loadFile(file);
  });
  refuseStrayFileDrops(window);

  // A shared link carries ?src=…, so open it the same way the URL box would have.
  const sharedSrc = readSrcFromUrl();
  if (sharedSrc) {
    els.urlRow.style.display = "flex";
    els.urlInput.value = sharedSrc;
    void loadUrl(sharedSrc);
  }

  return { loadFile, loadUrl };
}
