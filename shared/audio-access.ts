export type MicrophoneAccess = 'unknown' | 'allowed' | 'blocked' | 'unavailable';
export type PlaybackAccess = 'unknown' | 'allowed' | 'blocked';

export type WorkstationAudioStatus =
  | { managed: false }
  | {
      managed: true;
      microphone: 'enabled' | 'muted' | 'partial' | 'unknown';
      speaker: 'enabled' | 'muted' | 'zero' | 'unknown';
      volume?: number;
    };
