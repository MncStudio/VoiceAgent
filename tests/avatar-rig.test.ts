import { afterEach, describe, expect, it, vi } from 'vitest';
import { AVATAR_STATES, poseAt, RobotRig } from '../devtools/shantou/ai-avatar/robot-rig.js';
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function controller() {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('document', { removeEventListener: vi.fn() });
  class StaticRig extends RobotRig {
    async mount() {}
  }
  return new StaticRig({
    dataset: {},
    setAttribute() {},
    style: { setProperty() {} },
  } as unknown as HTMLElement);
}
describe('原图数字人分层动画', () => {
  it('同一帧的打断与待机事件也能显示收势，随后恢复实际状态', async () => {
    const rig = controller();
    rig.setState('INTERRUPT');
    rig.setState('IDLE');
    expect(rig.state).toBe('INTERRUPT');
    await vi.advanceTimersByTimeAsync(649);
    expect(rig.state).toBe('INTERRUPT');
    await vi.advanceTimersByTimeAsync(1);
    expect(rig.state).toBe('IDLE');
    rig.destroy();
  });
  it('断线或新回答立即覆盖打断收势，已销毁的动画不再接受状态更新', async () => {
    const rig = controller();
    rig.setState('INTERRUPT');
    rig.setState('LISTENING');
    rig.setState('ERROR');
    expect(rig.state).toBe('ERROR');
    await vi.advanceTimersByTimeAsync(700);
    expect(rig.state).toBe('ERROR');
    rig.setState('INTERRUPT');
    rig.setState('SPEAKING');
    expect(rig.state).toBe('SPEAKING');
    rig.destroy();
    rig.setState('IDLE');
    expect(rig.state).toBe('SPEAKING');
  });
  it('面屏声波随实际播报音量变化，静音时收束，不固定循环', () => {
    const silent = poseAt('SPEAKING', 1, 0);
    const speaking = poseAt('SPEAKING', 1, 0.8);
    expect(silent.mouth.sy).toBeLessThan(0.15);
    expect(speaking.mouth.sy).toBeGreaterThan(0.9);
    expect(poseAt('SPEAKING', 1, Infinity).mouth.sy).toBe(silent.mouth.sy);
  });
  it('保留原图部件，聆听与思考姿态不同，声音驱动耳罩', () => {
    expect(poseAt('LISTENING', 1).head.angle).toBeGreaterThan(0);
    expect(poseAt('THINKING', 1).head.angle).toBeLessThan(-5);
    expect(poseAt('INTERRUPT', 1).head.angle).toBeLessThan(0);
    expect(poseAt('IDLE', 1)).not.toHaveProperty('leftArm');
    expect(poseAt('LISTENING', 1, 0, 0.9).rightEar.x).toBeGreaterThan(
      poseAt('LISTENING', 1).rightEar.x,
    );
  });
  it('减少动态效果时停止待机循环，并保留播报声波与清晰的状态姿态', () => {
    expect(poseAt('IDLE', 1, 0, 0, true)).toEqual(poseAt('IDLE', 8, 0, 0, true));
    expect(poseAt('SPEAKING', 8, 0.8, 0, true).mouth.sy).toBeGreaterThan(0.9);
    for (const state of AVATAR_STATES)
      for (const pose of Object.values(poseAt(state, 2)))
        expect(Object.values(pose).every(Number.isFinite)).toBe(true);
  });
});
