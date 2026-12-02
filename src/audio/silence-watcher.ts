import { open, type FileHandle } from "node:fs/promises";

/**
 * Watches a growing PCM16 WAV file and reports when trailing audio stays
 * below a noise-adaptive threshold. ffmpeg writes the file incrementally
 * while recording, so we poll the data chunk and analyze short frames of
 * the most recent audio.
 *
 * Instead of a fixed absolute threshold (which breaks when the mic gain or
 * room noise changes), the watcher estimates the noise floor from the
 * quietest frames seen so far and treats audio as "silence" when its RMS
 * stays within `thresholdDbAboveFloor` dB of that floor. The floor adapts
 * over the first `calibrationSeconds` of the recording (and continuously,
 * slowly, afterwards), so different microphones, gains and background
 * noise levels all work without retuning.
 */

const findDataOffset = async (handle: FileHandle, fileSize: number): Promise<number> => {
  if (fileSize < 44) return -1;
  // Scan chunk headers in small batches; ffmpeg writes a LIST chunk before
  // data, so 64 bytes is not always enough.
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

export type SilenceWatcher = {
  /** Poll for trailing silence; resolves true when the trailing run reached the required length. */
  waitForSilence(): Promise<boolean>;
  stop(): void;
};

export type SilenceWatcherOptions = {
  outputPath: string;
  sampleRate: number;
  channels: number;
  /** Seconds of trailing silence that trigger the stop. */
  seconds: number;
  /**
   * Legacy absolute peak threshold as a fraction of full PCM16 scale.
   * Used only when `thresholdDbAboveFloor` is 0 (dynamic mode disabled).
   */
  threshold: number;
  /** Seconds to wait after start before silence counts (lets the user begin speaking). */
  startGraceSeconds: number;
  /**
   * Extra seconds of trailing silence kept after detection before stopping.
   * Gives the user a window to resume speaking (or hit Esc) before the
   * recording is finalized.
   */
  trailingPadSeconds?: number;
  /**
   * Dynamic mode: silence = trailing-window RMS within this many dB of the
   * estimated noise floor. Default 12 dB. Set to 0 to disable and use the
   * absolute `threshold` instead.
   */
  thresholdDbAboveFloor?: number;
  /** Seconds of audio used to calibrate the noise floor at recording start. Default 2. */
  calibrationSeconds?: number;
  /** Analysis frame size in ms. Default 250. */
  frameMs?: number;
  /** Poll interval in ms. */
  pollMs?: number;
  /**
   * When set, silence never counts while this returns true (e.g. TTS is
   * playing): the watcher keeps polling but does not fire, and the trailing
   * window is measured only from when it flips back to false.
   */
  isSpeaking?: (() => boolean) | undefined;
  onSilenceProgress?: (silenceSeconds: number) => void;
  onNoiseFloor?: (dbfs: number) => void;
};

const rmsDbfsOf = (buffer: Buffer, offset: number, length: number): number => {
  let sumSq = 0;
  let count = 0;
  for (let i = offset; i + 1 < offset + length; i += 2) {
    const sample = buffer.readInt16LE(i);
    sumSq += sample * sample;
    count++;
  }
  if (count === 0) return -120;
  const rms = Math.sqrt(sumSq / count);
  return rms > 0 ? 20 * Math.log10(rms / 32768) : -120;
};

export const createSilenceWatcher = (options: SilenceWatcherOptions): SilenceWatcher => {
  const bytesPerSample = 2; // pcm_s16le
  const frameBytes = bytesPerSample * options.channels;
  const pollMs = options.pollMs ?? 250;
  const frameMs = options.frameMs ?? 250;
  const frameSamples = Math.max(1, Math.floor((options.sampleRate * frameMs) / 1000));
  const frameSizeBytes = frameSamples * frameBytes;
  const dynamic = (options.thresholdDbAboveFloor ?? 12) > 0;
  const thresholdDbAboveFloor = options.thresholdDbAboveFloor ?? 12;
  const calibrationSeconds = options.calibrationSeconds ?? 2;
  const calibrationBytes = Math.floor(options.sampleRate * frameBytes * calibrationSeconds);
  const maxAmplitude = Math.floor(32768 * options.threshold);
  const startedAt = Date.now();
  const requiredSilenceSeconds = options.seconds + (options.trailingPadSeconds ?? 0);
  const windowBytes = Math.max(
    frameSizeBytes,
    Math.floor(options.sampleRate * frameBytes * requiredSilenceSeconds),
  );

  let stopped = false;
  let handle: FileHandle | undefined;
  let dataOffset = -1;
  // While TTS is playing, pretend the recording just restarted: the trailing
  // silence run must be measured from speak:idle, not from before playback.
  let lastSpeakResetAt = Date.now();
  // Running minimum-ish noise floor estimate (dBFS). Starts at -120 (unknown)
  // and is set from the quietest calibration frames once enough audio exists.
  let noiseFloorDbfs = -120;
  let floorLocked = false;
  // EMA of frame RMS for a slowly-adapting floor after calibration.
  let floorEmaDbfs = -120;

  const analyzeLastWindow = async (): Promise<{ trailingSilent: boolean; trailingDbfs: number } | undefined> => {
    if (!handle) return undefined;
    if (dataOffset < 0) {
      const stat = await handle.stat();
      dataOffset = await findDataOffset(handle, stat.size);
      if (dataOffset < 0) return undefined;
    }
    const stat = await handle.stat();
    const available = stat.size - dataOffset;
    if (available < frameSizeBytes) return undefined;
    const readBytes = Math.min(windowBytes, available);
    const start = stat.size - readBytes;
    const alignedStart = dataOffset + Math.floor((start - dataOffset) / frameSizeBytes) * frameSizeBytes;
    const len = stat.size - alignedStart;
    const buffer = Buffer.alloc(len - (len % frameSizeBytes));
    if (buffer.length < frameSizeBytes) return undefined;
    await handle.read(buffer, 0, buffer.length, alignedStart);

    // Split the window into frames, compute RMS per frame.
    const frames: number[] = [];
    for (let off = 0; off + frameSizeBytes <= buffer.length; off += frameSizeBytes) {
      frames.push(rmsDbfsOf(buffer, off, frameSizeBytes));
    }
    if (frames.length === 0) return undefined;

    // Update noise floor estimate.
    if (!floorLocked && available >= calibrationBytes) {
      // Use the quietest calibration portion: all frames in the first calibrationBytes of data.
      const calFrames = frames.slice(0, Math.max(1, Math.floor(calibrationBytes / frameSizeBytes)));
      // Robust floor: 20th percentile of calibration frame RMS.
      const sorted = [...calFrames].sort((a, b) => a - b);
      noiseFloorDbfs = sorted[Math.floor(sorted.length * 0.2)] ?? -120;
      floorEmaDbfs = noiseFloorDbfs;
      floorLocked = true;
      options.onNoiseFloor?.(noiseFloorDbfs);
    } else if (floorLocked) {
      // Slowly adapt floor toward the quiet frames of the trailing window.
      const sorted = [...frames].sort((a, b) => a - b);
      const quiet = sorted[Math.floor(sorted.length * 0.2)] ?? -120;
      floorEmaDbfs = floorEmaDbfs * 0.95 + quiet * 0.05;
      noiseFloorDbfs = Math.min(noiseFloorDbfs, floorEmaDbfs);
    }

    // Trailing silence = the last `requiredSilenceSeconds` worth of frames all below the threshold.
    const trailingFrameCount = Math.max(
      1,
      Math.floor((options.sampleRate * requiredSilenceSeconds) / frameSamples),
    );
    const trailing = frames.slice(-trailingFrameCount);
    const trailingMaxDbfs = Math.max(...trailing);

    let trailingSilent: boolean;
    let trailingDbfs: number;
    if (dynamic && floorLocked) {
      trailingDbfs = trailingMaxDbfs;
      trailingSilent = trailingMaxDbfs <= noiseFloorDbfs + thresholdDbAboveFloor;
    } else if (dynamic && !floorLocked) {
      // Not calibrated yet: fall back to absolute peak check on the window.
      let max = 0;
      for (let i = 0; i + 1 < buffer.length; i += 2) {
        const s = Math.abs(buffer.readInt16LE(i));
        if (s > max) max = s;
      }
      trailingDbfs = max > 0 ? 20 * Math.log10(max / 32768) : -120;
      trailingSilent = max <= maxAmplitude;
    } else {
      let max = 0;
      for (let i = 0; i + 1 < buffer.length; i += 2) {
        const s = Math.abs(buffer.readInt16LE(i));
        if (s > max) max = s;
      }
      trailingDbfs = max > 0 ? 20 * Math.log10(max / 32768) : -120;
      trailingSilent = max <= maxAmplitude;
    }
    return { trailingSilent, trailingDbfs };
  };

  let resolveWait: ((detected: boolean) => void) | undefined;

  const waitForSilence = (): Promise<boolean> =>
    new Promise((resolve) => {
      resolveWait = resolve;
      const tick = async () => {
        if (stopped) return resolve(false);
        try {
          const now = Date.now();
          const speaking = options.isSpeaking?.() ?? false;
          if (speaking) {
            // TTS playing: never count silence; on speak:idle restart the
            // trailing-silence measurement from now.
            lastSpeakResetAt = now;
            schedule();
            return;
          }
          const elapsedSeconds = (now - startedAt) / 1000;
          if (elapsedSeconds < options.startGraceSeconds || (now - lastSpeakResetAt) / 1000 < options.startGraceSeconds) {
            schedule();
            return;
          }
          const result = await analyzeLastWindow();
          if (result?.trailingSilent) {
            options.onSilenceProgress?.(requiredSilenceSeconds);
            return resolve(true);
          }
          schedule();
        } catch {
          // File may not exist yet on the first polls; keep waiting.
          schedule();
        }
      };
      const schedule = () => {
        if (stopped) return;
        setTimeout(() => void tick(), pollMs);
      };
      void (async () => {
        handle = await open(options.outputPath, "r").catch(() => undefined);
        if (!handle) {
          schedule();
          return;
        }
        schedule();
      })();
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
