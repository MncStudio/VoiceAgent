const sampleIntervalMs = 500;
const durationMs = 25000;

function delta(current, previous, key) {
  if (!current?.id || current.id !== previous?.id) return;
  if (Number.isFinite(current[key]) && Number.isFinite(previous[key]))
    return current[key] - previous[key];
}

function formatSample(sample, previous) {
  const { at, state, stats } = sample;
  const emitted = delta(stats, previous?.stats, 'jitterBufferEmittedCount');
  const delay = delta(stats, previous?.stats, 'jitterBufferDelay');
  const bufferMs = emitted > 0 && delay >= 0 ? Math.round((delay * 1000) / emitted) : undefined;
  const concealed = delta(stats, previous?.stats, 'concealedSamples');
  const received = delta(stats, previous?.stats, 'totalSamplesReceived');
  const concealPct = concealed >= 0 && received > 0 ? ((concealed * 100) / received).toFixed(2) : undefined;
  return [
    Math.round(at),
    previous && Math.round(at - previous.at),
    state,
    stats?.playback ?? 'unavailable',
    delta(stats, previous?.stats, 'packetsReceived'),
    delta(stats, previous?.stats, 'packetsLost'),
    Number.isFinite(stats?.jitter) ? Math.round(stats.jitter * 1000) : undefined,
    bufferMs,
    concealed,
    concealPct,
  ].map(value => value ?? '-').join('\t');
}

export function installPlaybackDiagnostics(desktop, agent) {
  let recording;

  async function sample(current) {
    if (current.sampling) return;
    current.sampling = true;
    const at = performance.now() - current.started;
    const state = agent.state;
    try {
      current.samples.push({ at, state, stats: await agent.samplePlayback() });
    } catch {
      current.samples.push({ at, state });
    } finally {
      current.sampling = false;
    }
  }

  function finish(send = true) {
    if (!recording) return;
    const { id, timer, deadline, samples, markers, created, started } = recording;
    recording = undefined;
    clearInterval(timer);
    clearTimeout(deadline);
    if (!send) return;
    const rows = samples.map((item, index) => formatSample(item, samples[index - 1]));
    desktop.finishPlaybackDiagnostic(id, [
      '陕投数字人 · 麒麟播放诊断',
      created,
      `时长 ${Math.round((performance.now() - started) / 1000)} 秒，采样 ${samples.length} 次`,
      '事件（毫秒） ' + (markers.join(', ') || '无唤醒应答或回答事件'),
      '时间ms\t采样间隔ms\t状态\t播放\t新增收包\t新增丢包\t抖动ms\t缓冲ms\t补偿样本\t补偿%',
      ...rows,
    ].join('\n'));
  }

  agent.on('event', ({ type }) => {
    if (recording && recording.markers.length < 30 && ['ack', 'utterance', 'interrupted'].includes(type))
      recording.markers.push(`${Math.round(performance.now() - recording.started)} ${type}`);
  });
  const detach = desktop.onPlaybackDiagnostic((command, id) => {
    if (command === 'stop' && recording?.id === id) finish();
    if (command !== 'start') return;
    finish(false);
    const current = {
      id,
      started: performance.now(),
      created: new Date().toISOString(),
      samples: [],
      markers: [],
      sampling: false,
    };
    recording = current;
    current.timer = setInterval(() => void sample(current), sampleIntervalMs);
    current.deadline = setTimeout(finish, durationMs);
    void sample(current);
  });
  addEventListener('pagehide', () => {
    finish();
    detach();
  }, { once: true });
}
