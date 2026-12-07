export type CaptionPosition = { turnId: string; start: number; end: number };

type Segment = { receivedAt: number; duration: number; sentences: CaptionPosition[]; offset: number };

/** Align caption ranges to the receiver's audio clock without changing audio playback. */
export class CaptionPlayback {
  private turnId?: string;
  private pending: Segment[] = [];
  private active?: Segment;
  private startedAt = 0;
  private sentence = -1;
  private segmenter = new Intl.Segmenter('zh', { granularity: 'sentence' });

  constructor(private report: (position: CaptionPosition | null) => void) {}

  enqueue(turnId: string, offset: number, text: string, duration: number, receivedAt: number) {
    if (turnId !== this.turnId) {
      this.reset();
      this.turnId = turnId;
    }
    const sentences = Array.from(this.segmenter.segment(text), ({ index, segment }) => ({
      turnId, start: offset + index, end: offset + index + segment.length,
    }));
    if (sentences.length && duration > 0) this.pending.push({ receivedAt, duration, sentences, offset });
  }

  align(turnId: string, offset: number, duration: number) {
    if (turnId !== this.turnId || !(duration > 0)) return;
    const segment = this.active?.offset === offset ? this.active : this.pending.find(item => item.offset === offset);
    if (segment) segment.duration = duration;
  }

  tick(now: number, hasSound: boolean) {
    const next = this.pending[0];
    const previousEnd = this.active ? this.startedAt + this.active.duration : 0;
    if (next && hasSound && now >= next.receivedAt && now >= previousEnd) {
      this.active = this.pending.shift();
      // A 100 ms sampler can observe a continuous boundary slightly late. Do not
      // accumulate that delay on every segment, but anchor again after a real gap.
      this.startedAt = this.sentence >= 0 && now - previousEnd <= 120 ? previousEnd : now;
      this.sentence = -1;
    }
    const segment = this.active;
    if (!segment || !hasSound) return;
    const last = segment.sentences.at(-1)!;
    const position = segment.offset + (last.end - segment.offset) * (now - this.startedAt) / segment.duration;
    let index = this.sentence;
    while (segment.sentences[index + 1]?.start <= position) index++;
    // Correcting the estimate must not scroll back to a sentence already read.
    if (index <= this.sentence) return;
    this.sentence = index;
    this.report(segment.sentences[index]);
  }

  reset() {
    if (this.sentence >= 0) this.report(null);
    this.turnId = undefined;
    this.pending = [];
    this.active = undefined;
    this.sentence = -1;
  }
}
