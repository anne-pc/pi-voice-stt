import type { CaptureConfig } from "../config/types";
import type { AudioRecorder } from "./types";
import { createBridgeRecorder } from "./bridge-recorder";
import { createFfmpegRecorder, type FfmpegRecorderOptions } from "./ffmpeg-recorder";

export const createRecorder = (
  config: CaptureConfig,
  options: FfmpegRecorderOptions = {},
): AudioRecorder => {
  if (config.type === "bridge") return createBridgeRecorder(config);
  return createFfmpegRecorder(config, options);
};
