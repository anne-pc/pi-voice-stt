export type FfmpegCaptureConfig = {
  type: "ffmpeg";
  ffmpegPath: string;
  inputFormat: string;
  input: string;
  sampleRate: number;
  channels: number;
  maxSeconds: number;
  minBytes: number;
  silenceStop: SilenceStopConfig;
};

export type SilenceStopConfig = {
  enabled: boolean;
  /** Seconds of continuous silence (below threshold) before auto-stop. */
  seconds: number;
  /** Amplitude threshold, 0..1 of full PCM16 scale. 0.01 ≈ -40 dBFS. */
  threshold: number;
  /** Leading silence grace period in seconds before detection starts. */
  startGraceSeconds: number;
  /**
   * Extra seconds of trailing silence kept after detection before the
   * recording stops. Gives the user a window to resume speaking or hit
   * Esc before the transcript is submitted.
   */
  trailingPadSeconds: number;
  /**
   * Dynamic noise-adaptive mode: silence = trailing-window RMS within this
   * many dB of the noise floor estimated from the recording itself.
   * Default 12. Set to 0 to disable and use the absolute `threshold` only.
   */
  thresholdDbAboveFloor: number;
  /** Seconds of audio used to calibrate the noise floor at recording start. Default 2. */
  calibrationSeconds: number;
  /**
   * Model-based VAD: when set, trailing chunks of the recording are sent to
   * this HTTP endpoint (e.g. a local Silero-VAD server) which returns speech
   * segments; trailing non-speech longer than `seconds` triggers the stop.
   * Empty string disables (default). Loopback HTTP allowed.
   */
  vadEndpoint: string;
  /** VAD speech probability threshold forwarded to the endpoint. Default 0.5. */
  vadThreshold: number;
  /** Chunk size in seconds sent to the VAD endpoint. Default 2. */
  vadChunkSeconds: number;
  /**
   * When true (default), the trailing-silence auto-stop (and the
   * capture.maxSeconds timeout) never fires while TTS (pi-speak) is playing,
   * so dictation is not cut off mid-answer. Requires the host to report
   * speak:playing / speak:idle events.
   */
  ignoreWhileSpeaking: boolean;
};

export type BridgeCaptureConfig = {
  type: "bridge";
  endpoint: string;
  token: string;
  tokenEnv: string;
  tokenFile: string;
  requestTimeoutSeconds: number;
  maxSeconds: number;
  minBytes: number;
};

export type CaptureConfig = FfmpegCaptureConfig | BridgeCaptureConfig;

export type SecretConfig = {
  apiKey: string;
  apiKeyEnv: string;
  apiKeyFile: string;
  keychainService: string;
  keychainAccount: string;
};

export type MistralProviderConfig = SecretConfig & {
  type: "mistral";
  endpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
};

export type OpenAiCompatibleProviderConfig = SecretConfig & {
  type: "openai-compatible";
  endpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
  responseFormat: "json";
};

export type DeepgramProviderConfig = SecretConfig & {
  type: "deepgram";
  endpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
  smartFormat: boolean;
};

export type ElevenLabsProviderConfig = SecretConfig & {
  type: "elevenlabs";
  endpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
};

export type GladiaProviderConfig = SecretConfig & {
  type: "gladia";
  uploadEndpoint: string;
  transcriptionEndpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
  pollIntervalMs: number;
};

export type AssemblyAiProviderConfig = SecretConfig & {
  type: "assemblyai";
  uploadEndpoint: string;
  transcriptEndpoint: string;
  model: string;
  language: string;
  timeoutSeconds: number;
  pollIntervalMs: number;
  /** Max speakers to label (diarization). 0 = off. Top-level `speakers` key. */
  speakers: number;
};

export type SonioxProviderConfig = SecretConfig & {
  type: "soniox";
  baseUrl: string;
  model: string;
  language: string;
  timeoutSeconds: number;
  pollIntervalMs: number;
};

export type ProviderConfig =
  | MistralProviderConfig
  | OpenAiCompatibleProviderConfig
  | DeepgramProviderConfig
  | ElevenLabsProviderConfig
  | GladiaProviderConfig
  | AssemblyAiProviderConfig
  | SonioxProviderConfig;

export type OutputConfig = {
  appendTrailingSpace: boolean;
  /**
   * When true, stopping a recording with the toggle shortcut (Ctrl+R) also
   * sends the transcript straight to chat instead of only inserting it into
   * the prompt. Mirrors the Enter-while-recording behavior.
   */
  submitOnStop: boolean;
  /**
   * Literal dictionary applied to the raw transcript (before cleanup), e.g.
   * { "super base": "Supabase" }. Case-insensitive, word-boundary aware.
   */
  replacements: Record<string, string>;
};

/**
 * Optional AI cleanup pass applied to the raw transcript before it is inserted
 * into the prompt. Disabled by default. Because Pi exposes no one-shot
 * inference API, cleanup calls its own configurable OpenAI-compatible chat
 * endpoint, reusing the same secret-resolution infrastructure as the STT
 * providers.
 */
export type CleanupConfig = SecretConfig & {
  enabled: boolean;
  endpoint: string;
  model: string;
  /** Target language for the cleaned text: "auto" keeps the spoken language. */
  language: string;
  /** Base system prompt; language, glossary and repo context are appended. */
  prompt: string;
  /** Glossary of project-specific terms the model should spell correctly. */
  projectTerms: string[];
  /** When true, include light git context (current branch) in the prompt. */
  useRepoContext: boolean;
  maxTokens: number;
  timeoutSeconds: number;
};

/**
 * Live streaming capture: raw PCM on ffmpeg's stdout instead of a wav file.
 * Fields default to the `capture` block so the microphone is configured in one
 * place; set `realtime.capture` to override per field. `realtimeInput` adds
 * ffmpeg's `-re` flag, which reads a file input at wall-clock speed (used to
 * test the streaming path without a live microphone).
 */
export type RealtimeCaptureConfig = {
  ffmpegPath: string;
  inputFormat: string;
  input: string;
  sampleRate: number;
  /** Audio frame size sent to the streaming API. The API accepts 50-1000ms. */
  chunkMs: number;
  realtimeInput: boolean;
};

/**
 * Realtime (streaming) dictation over AssemblyAI's v3 websocket. The provider
 * is fixed because streaming protocols, auth and message shapes differ per
 * vendor, and only AssemblyAI is implemented here. `commitOnTurnEnd` controls
 * whether finalized turns are written into the editor as they arrive or
 * buffered until the session stops. `language: "auto"` omits the language
 * parameter and lets the model decide; any other value is sent as
 * `language_codes`.
 */
export type RealtimeConfig = SecretConfig & {
  enabled: boolean;
  keybind: string;
  endpoint: string;
  model: string;
  mode: string;
  formatTurns: boolean;
  language: string;
  keyterms: string[];
  /** Seconds of inactivity before the server closes the session. 0 disables. */
  inactivitySeconds: number;
  commitOnTurnEnd: boolean;
  /** Max speakers to label (diarization). 0 = off. Top-level `speakers` key. */
  speakers: number;
  insertionPosition: "cursor" | "end";
  capture: RealtimeCaptureConfig;
};

export type PluginConfig = {
  capture: CaptureConfig;
  provider: ProviderConfig;
  output: OutputConfig;
  cleanup: CleanupConfig;
  commands: VoiceCommandsConfig;
  realtime: RealtimeConfig;
};

/**
 * Spoken keywords detected at the end of a transcript. Disabled by default.
 * Keys map a command to the list of phrases that trigger it.
 */
export type VoiceCommandsConfig = {
  enabled: boolean;
  send: string[];
  clear: string[];
  newline: string[];
  /** Barge-in: kill TTS playback immediately (emits voice:stop on pi.events). */
  stop: string[];
  /** Re-speak the last agent message (emits voice:repeat on pi.events). */
  repeat: string[];
  /** End of dictation: submit the transcript (treated like send for segments). */
  end: string[];
};

/**
 * Named profiles: partial configs deep-merged over the base config, selected
 * by the top-level `profile` key, the PI_STT_PROFILE env var, or the persisted
 * last-selection state file. Profiles are the persistent counterpart of
 * runtime modes: switching a profile changes provider/capture/output and the
 * last selection is reused as the default for every session.
 */
export type ProfilesConfig = {
  profiles: Record<string, Record<string, unknown>>;
  profile: string;
};

/** Persisted last-selection state, stored as <configPath>.profile.json. */
export type ProfileState = {
  profile: string;
};
