export type AvatarState = 'OFFLINE' | 'CONNECTING' | 'IDLE' | 'CANDIDATE' | 'LISTENING' | 'THINKING' | 'SPEAKING' | 'INTERRUPT' | 'ERROR';
export type BonePose = { x: number; y: number; angle: number; sx: number; sy: number };
export const AVATAR_STATES: AvatarState[];
export function poseAt(state: string, seconds: number, output?: number, input?: number, reduced?: boolean): Record<string, BonePose>;
export function mountAudioInlays(robot: HTMLElement, buttons: { microphone: HTMLButtonElement; speaker: HTMLButtonElement; connection?: HTMLButtonElement }): void;
export class RobotRig {
  constructor(host: HTMLElement);
  ready: Promise<void>;
  state: AvatarState;
  setState(state: string): void;
  setOutputLevel(level: number): void;
  setInputLevel(level: number): void;
  destroy(): void;
}
