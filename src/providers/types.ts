export type TranscriptionInput = {
  audioPath: string;
  language?: string;
  signal: AbortSignal;
};

export type TranscriptionResult = {
  text: string;
};

export type SttProvider = {
  id: string;
  transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
  /**
   * Optional live-preview transcription of a partial audio file while the
   * user is still speaking. Providers without streaming support omit this.
   */
  transcribePreview?(
    input: TranscriptionInput & { onPartial?: (text: string) => void },
  ): Promise<TranscriptionResult>;
};
