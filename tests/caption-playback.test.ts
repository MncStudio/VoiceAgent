import { describe, expect, it, vi } from 'vitest';
import { CaptionPlayback } from '../web/src/caption-playback';

describe('跟读字幕播放进度', () => {
  it('控制事件提前到达时等本机起声，校准后的时长用于切句', () => {
    const report = vi.fn();
    const playback = new CaptionPlayback(report);
    playback.enqueue('answer', 0, '第一句。', 300, 100);
    playback.enqueue('answer', 4, '第二句。', 500, 200);
    playback.align('answer', 0, 800);
    playback.tick(350, false);
    expect(report).not.toHaveBeenCalled();
    playback.tick(400, true);
    expect(report).toHaveBeenLastCalledWith({ turnId: 'answer', start: 0, end: 4 });
    playback.tick(1199, true);
    playback.tick(1300, false);
    expect(report).toHaveBeenCalledTimes(1);
    playback.tick(1400, true);
    expect(report).toHaveBeenLastCalledWith({ turnId: 'answer', start: 4, end: 8 });
  });

  it('一段合成包含多句时逐句推进，校准更长时不退回已播过的句子', () => {
    const report = vi.fn();
    const playback = new CaptionPlayback(report);
    playback.enqueue('answer', 10, '第一句。第二句。', 1000, 20);
    playback.tick(200, true);
    playback.tick(710, true);
    expect(report.mock.calls).toEqual([
      [{ turnId: 'answer', start: 10, end: 14 }],
      [{ turnId: 'answer', start: 14, end: 18 }],
    ]);
    playback.align('answer', 10, 1600);
    playback.tick(780, true);
    expect(report).toHaveBeenCalledTimes(2);
    playback.reset();
    expect(report).toHaveBeenLastCalledWith(null);
    playback.tick(3000, true);
    expect(report).toHaveBeenCalledTimes(3);
  });
});
