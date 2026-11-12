export type MicTestResult = {
  id: string;
  startedAt: number;
  endedAt: number;
  browserStartedAt: number;
  browserEndedAt: number;
  sampleRate: 16000;
  streams: {
    kind: 'raw' | 'processed' | 'server';
    pcm: string;
    durationMs: number;
    text: string;
    error?: string;
  }[];
};
