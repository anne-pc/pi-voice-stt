import { open, type FileHandle } from "node:fs/promises";

/**
 * Model-based trailing-silence watcher.
 *
 * Polls the growing PCM16 WAV, and every `chunkSeconds` of new audio sends the
 * *trailing* chunk to a VAD HTTP endpoint (e.g. a local Silero-VAD server:
 * POST /vad with the wav file, returns {"speech": [[s,e],...]}). If the
 * trailing `seconds + trailingPadSeconds` contain no speech, the watcher
 * fires.
 *
 * This replaces the amplitude-threshold heuristic with a real speech model,
 * so it is robust to background noise, mic gain and non-speech sounds.
 */

export type VadWatcher = {
  waitForSilence(): Promise<boolean>;
  stop(): void;
};

export type VadWatcherOptions = {
  outputPath: string;
  sampleRate: number;
  channels: number;
  /** Endpoint that accepts POST /vad with a wav file and returns speech segments. */
  vadEndpoint: string;
  /** Seconds of trailing non-speech that trigger the stop. */
  seconds: number;
  /** Extra trailing non-speech seconds before firing (Esc/resume window). */
  trailingPadSeconds?: number;
  /** Seconds of audio per VAD request. */
  chunkSeconds: number;
  /** Speech probability threshold forwarded as ?threshold= to the endpoint. */
  vadThreshold?: number;
  /** Seconds after start before silence counts. */
  startGraceSeconds: number;
  pollMs?: number;
  /**
   * When set, silence never counts while this returns true (e.g. TTS is
   * playing), and the trailing-silence measurement restarts when it flips
   * back to false so speech played before the reset is not counted.
   */
  isSpeaking?: (() => boolean) | undefined;
  onProgress?: (trailingSilenceSeconds: number, speechRatio: number) => void;
  fetchFn?: typeof fetch;
};

const findDataOffset = async (handle: FileHandle, fileSize: number): Promise<number> => {
  if (fileSize < 44) return -1;
  // ffmpeg writes the RIFF size as 0xffffffff while streaming (unknown total),
  // so chunk sizes must be trusted individually. Scan until `data` is found.
  let offset = 12;
  const header = Buffer.alloc(64);
  while (offset + 8 <= fileSize) {
    const toRead = Math.min(64, fileSize - offset);
    await handle.read(header, 0, toRead, offset);
    const chunkId = header.toString("ascii", 0, 4);
    const chunkSize = header.readUInt32LE(4);
    if (chunkId === "data") return offset + 8;
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return -1;
};

const wavHeader = (dataBytes: number, sampleRate: number, channels: number): Buffer => {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
};

export const createVadWatcher = (options: VadWatcherOptions): VadWatcher => {
  const frameBytes = 2 * options.channels;
  const pollMs = options.pollMs ?? 500;
  const startedAt = Date.now();
  const requiredSilenceSeconds = options.seconds + (options.trailingPadSeconds ?? 0);
  const chunkBytes = Math.floor(options.sampleRate * frameBytes * options.chunkSeconds);
  const fetchImpl = options.fetchFn ?? fetch;

  let stopped = false;
  let handle: FileHandle | undefined;
  let dataOffset = -1;
  let lastAnalyzedBytes = 0;
  // When TTS was playing, forget speech seen before it ended so the
  // trailing-silence measurement restarts from speak:idle.
  let wasSpeaking = false;
  // Speech intervals in data-relative byte offsets (relative to dataOffset).
  let speechIntervals: Array<[number, number]> = [];
  let analyzedWindowStart = 0; // data-relative byte offset of the last analyzed window

  const analyzeNewAudio = async (): Promise<void> => {
    if (!handle) return;
    if (dataOffset < 0) {
      const stat = await handle.stat();
      dataOffset = await findDataOffset(handle, stat.size);
      if (dataOffset < 0) return;
    }
    const stat = await handle.stat();
    const dataBytes = stat.size - dataOffset;
    if (dataBytes < chunkBytes) return; // wait for a full chunk of new audio
    const newBytes = dataBytes - lastAnalyzedBytes;
    // Analyze as soon as we have at least one chunk beyond what we last saw,
    // even if the file is still small (tests write whole files at once).
    if (dataBytes < chunkBytes) return;
    if (lastAnalyzedBytes > 0 && newBytes < Math.floor(chunkBytes / 2)) return;

    // Send a trailing window to the VAD: at least `chunkSeconds` of audio, and
    // always at least `requiredSilenceSeconds + 1s` long so the endpoint sees
    // speech just before the silence run and can report the true trailing gap.
    const windowBytes = Math.min(
      Math.max(Math.floor(options.sampleRate * frameBytes * (requiredSilenceSeconds + 1)), chunkBytes),
      dataBytes,
    );
    const start = dataOffset + dataBytes - windowBytes;
    const alignedStart = dataOffset + Math.floor((start - dataOffset) / frameBytes) * frameBytes;
    analyzedWindowStart = alignedStart - dataOffset; // data-relative
    const len = stat.size - alignedStart;
    const pcm = Buffer.alloc(len - (len % frameBytes));
    await handle.read(pcm, 0, pcm.length, alignedStart);

    const wav = Buffer.concat([wavHeader(pcm.length, options.sampleRate, options.channels), pcm]);
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), "chunk.wav");
    const url = `${options.vadEndpoint.replace(/\/$/, "")}/vad?threshold=${options.vadThreshold ?? 0.5}`;
    const res = await fetchImpl(url, { method: "POST", body: form });
    if (!res.ok) throw new Error(`VAD endpoint ${url} returned ${res.status}`);
    const json = (await res.json()) as { speech?: Array<[number, number]>; duration?: number; speechRatio?: number };
    // map speech intervals (seconds within the sent window) to absolute byte offsets
    // The endpoint reports speech intervals in seconds relative to the *sent
    // window*. Convert to data-relative byte offsets (window start + offset).
    speechIntervals = (json.speech ?? []).map(([s, e]) => {
      const b0 = analyzedWindowStart + Math.floor(s * options.sampleRate * frameBytes);
      const b1 = analyzedWindowStart + Math.floor(e * options.sampleRate * frameBytes);
      return [b0, b1] as [number, number];
    });
    lastAnalyzedBytes = dataBytes;

    const trailingSilenceSeconds = await trailingSilenceSecondsNow();
    options.onProgress?.(trailingSilenceSeconds, json.speechRatio ?? 0);
  };

  const trailingSilenceSecondsNow = async (): Promise<number> => {
    if (!handle) return 0;
    const stat = await handle.stat();
    if (dataOffset < 0 || stat.size <= dataOffset) return 0;
    const dataBytes = stat.size - dataOffset;
    // speechIntervals are already data-relative byte offsets.
    const lastSpeechEnd = speechIntervals.length > 0 ? Math.max(...speechIntervals.map(([, e]) => e)) : 0;
    return Math.max(0, (dataBytes - lastSpeechEnd) / (options.sampleRate * frameBytes));
  };

  // While TTS is playing, silence must not accumulate: skip analysis and, on
  // speak:idle, drop speech intervals recorded during playback so the trailing
  // gap is measured from the end of playback.
  const speakingNow = (): boolean => {
    const speaking = options.isSpeaking?.() ?? false;
    if (!speaking && wasSpeaking) speechIntervals = [];
    wasSpeaking = speaking;
    return speaking;
  };

  let resolveWait: ((detected: boolean) => void) | undefined;

  const waitForSilence = (): Promise<boolean> =>
    new Promise((resolve) => {
      resolveWait = resolve;
      let fired = false;
      const tick = async () => {
        if (stopped || fired) return resolve(false);
        try {
          const elapsed = (Date.now() - startedAt) / 1000;
          if (elapsed < options.startGraceSeconds) return schedule();
          if (speakingNow()) return schedule();
          await analyzeNewAudio();
          const trailing = await trailingSilenceSecondsNow();
          if (trailing >= requiredSilenceSeconds) {
            fired = true;
            return resolve(true);
          }
          schedule();
        } catch {
          schedule(); // VAD endpoint hiccup or file not ready: keep waiting
        }
      };
      const schedule = () => {
        if (stopped) return;
        setTimeout(() => void tick(), pollMs);
      };
      const openLoop = async () => {
        if (stopped) return;
        handle = await open(options.outputPath, "r").catch(() => undefined);
        if (!handle) {
          // ffmpeg has not created the file yet — retry until it exists.
          setTimeout(() => void openLoop(), pollMs);
          return;
        }
        schedule();
      };
      void openLoop();
    });

  return {
    waitForSilence,
    stop() {
      stopped = true;
      resolveWait?.(false);
      void handle?.close().catch(() => {});
    },
  };
};
