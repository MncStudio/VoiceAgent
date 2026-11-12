import type { MicTestResult } from '../../shared/mic-test';
import { wavUrl } from './recording';
import type { AudioStatus } from './audio';
import type { AppConfig } from './client';
import type { ServerEvent } from '../../shared/protocol';

export type HeardEntry = Extract<ServerEvent, { type: 'heard' }> & {
  at: number;
  updatedAt?: number;
};
const sourceNames = {
  standby: '未唤醒收音',
  conversation: '对话识别',
  'wake-check': '唤醒复核',
  manual: '强制识别',
  playback: '播报隔离',
};
export function MicDiagnostics({
  audio,
  config,
  voice,
  devices,
  deviceId,
  onDevice,
  gain,
  onGain,
  entries,
  onClear,
  onRefresh,
  onConnect,
  busy,
  onSample,
  onRecord,
  recordingBusy,
  canRecord,
  recording,
}: {
  audio?: AudioStatus;
  config?: AppConfig;
  voice: boolean;
  devices: MediaDeviceInfo[];
  deviceId: string;
  onDevice: (id: string) => void;
  gain: number;
  onGain: (value: number) => void;
  entries: HeardEntry[];
  onClear: () => void;
  onRefresh: () => void;
  onConnect: () => void;
  busy: boolean;
  onSample: () => void;
  onRecord: () => void;
  recordingBusy: boolean;
  canRecord: boolean;
  recording?: MicTestResult;
}) {
  const meter = (label: string, db = -96) => (
    <div className="mic-meter">
      <span>{label}</span>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={-96}
        aria-valuemax={0}
        aria-valuenow={Math.round(db)}
      >
        <i style={{ width: `${Math.max(0, Math.min(100, ((db + 72) / 72) * 100))}%` }} />
      </div>
      <b>{voice ? `${db.toFixed(1)} dBFS` : '未连接'}</b>
    </div>
  );
  const exportLog = () => {
    const url = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              audio,
              microphone: config?.microphone,
              kws: config?.kws,
              speakerFocus: config?.speakerFocus,
              speakerFocusMode: config?.speakerFocusMode,
              audioTest: recording
                ? { ...recording, streams: recording.streams.map(({ pcm: _pcm, ...s }) => s) }
                : undefined,
              wake: {
                word: config?.wakeWord,
                aliases: config?.wakeAliases,
                listenMs: config?.wakeListenMs,
              },
              playback: {
                isolated: config?.playbackInputGuard,
                tailMs: config?.playbackInputTailMs,
                wakeInterrupt: config?.playbackWakeInterrupt,
              },
              entries,
            },
            null,
            2,
          ),
        ],
        { type: 'application/json' },
      ),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `mic-diagnostics-${Date.now()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section className="mic-diagnostics" aria-label="收音排查">
      <div className="mic-heading">
        <h2>
          收音排查 <small>{voice ? audio?.device || '正在加载麦克风' : '请先连接麦克风'}</small>
        </h2>
        <div>
          <button
            onClick={onSample}
            disabled={
              !voice ||
              busy ||
              audio?.inputBlocked ||
              entries.some((e) => e.source === 'manual' && !e.final)
            }
          >
            强制识别最近3秒
          </button>
          <button onClick={onRecord} disabled={!voice || busy || recordingBusy || !canRecord}>
            {recordingBusy ? '录音对比中…' : '录音8秒并对比三路识别'}
          </button>
          <button onClick={onConnect} disabled={busy || config?.provider === 'demo'}>
            {busy ? '连接中…' : voice ? '断开麦克风' : '连接麦克风'}
          </button>
          <button onClick={exportLog}>导出记录</button>
          <button onClick={onClear}>清空</button>
        </div>
      </div>
      <div className="mic-controls">
        <label>
          录音设备
          <select
            aria-label="录音设备"
            value={deviceId}
            onChange={(e) => onDevice(e.target.value)}
            disabled={voice}
          >
            <option value="">系统默认麦克风</option>
            {devices
              .filter((d) => d.deviceId !== 'default')
              .map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `麦克风 ${i + 1}`}
                </option>
              ))}
          </select>
        </label>
        <button onClick={onRefresh}>刷新设备</button>
        <label className="mic-gain">
          输入增益{' '}
          <input
            aria-label="输入增益"
            type="range"
            min="0.5"
            max="6"
            step="0.5"
            value={gain}
            onChange={(e) => onGain(Number(e.target.value))}
          />
          <b>{gain.toFixed(1)}×</b>
        </label>
      </div>
      <div className="mic-levels">
        {meter('采集音量', audio?.inputDb)}
        {meter('处理后音量', audio?.processedDb)}
        <strong className={audio?.clipping ? 'mic-warning' : ''}>
          {!voice
            ? '麦克风未连接'
            : audio?.inputBlocked
              ? audio.wakeDetectionOnly
                ? '播报隔离中，可说唤醒词打断'
                : '播报隔离中，播完后恢复收音'
              : audio?.clipping
                ? '音量削波，请降低增益'
                : audio?.speaking
                  ? '检测到人声'
                  : '等待人声'}{' '}
          <small>人声概率 {Math.round((audio?.speechProbability ?? 0) * 100)}%</small>
        </strong>
      </div>
      <div className="mic-models">
        <span>采集声道：{audio?.captureSettings?.channelCount ?? '未知'} · 处理与上传：单声道</span>
        <span>唤醒：{audio?.kws ?? '未加载'}</span>
        <span>VAD：{audio?.vad ?? '未加载'}</span>
        <span>声纹：{audio?.speaker ?? '未加载'}</span>
        <span>
          优先唤醒者：
          {config?.speakerFocus
            ? config.speakerFocusMode === 'balanced'
              ? '接题优先（仅明确不匹配才过滤）'
              : '严格（不足 1 秒短句优先放行）'
            : '关闭'}
        </span>
        <span>
          人声检测：{config?.microphone?.vadPositive ?? 0.65}/
          {config?.microphone?.vadNegative ?? 0.4}，最短 {config?.microphone?.minSpeechMs ?? 160}
          ms，停顿 {config?.microphone?.redemptionMs ?? 250}ms
        </span>
        <span>降噪：{audio?.noise ?? '未加载'}</span>
        <span>
          浏览器回声消除：
          {audio?.captureSettings?.echoCancellation === undefined
            ? '未报告'
            : audio.captureSettings.echoCancellation
              ? '已开启'
              : '未开启'}
        </span>
        <span>
          浏览器自动增益：
          {audio?.captureSettings?.autoGainControl === undefined
            ? config?.microphone?.autoGainControl === false
              ? '配置关闭'
              : '未报告'
            : audio.captureSettings.autoGainControl
              ? '开启'
              : '关闭'}
        </span>
        <span>
          播报收音隔离：
          {config?.playbackInputGuard
            ? `开启（尾音 ${config.playbackInputTailMs ?? 1000}ms）`
            : '关闭'}
        </span>
        <span>
          播报中唤醒打断：
          {config?.playbackInputGuard && config.playbackWakeInterrupt
            ? '开启（ASR 复核）'
            : config?.playbackInputGuard
              ? '关闭'
              : '常规复核'}
        </span>
        <span>兼容写法：{config?.wakeAliases?.join('、') || '无'}</span>
        <span>ASR 唤醒兜底：{config?.wakeAsrFallback ? '开启' : '关闭'}</span>
        <span>
          唤醒后等待提问：{Math.round((config?.wakeListenMs ?? 6000) / 1000)} 秒（从应答结束计时）
        </span>
        <span>
          最近命中：
          {audio?.lastKeyword
            ? `${audio.lastKeyword}（${new Date(audio.lastKeywordAt!).toLocaleTimeString()}）`
            : '暂无'}
        </span>
      </div>
      <p className="mic-help">
        采集音量为浏览器采集后的信号，处理后包含软件增益。增益同时作用于唤醒、语音检测和识别。更换设备请先断开麦克风。
        {config?.wakeAsrFallback
          ? '待机时句首完整的唤醒词或兼容写法可通过 ASR 兜底唤醒；其他文字仅作排查。'
          : '未唤醒文字只用于排查，不会触发回答。'}
        手动采样不会触发问答。
        {config?.playbackInputGuard &&
          (config.playbackWakeInterrupt
            ? '播报期间隔离普通问答收音，仍可说完整唤醒词打断；候选先压低音量复核，确认后停止。'
            : '播报期间只显示采集电平，不进行文字识别；语音打断暂停使用，可点停止按钮。')}
      </p>
      {config?.wakeMissLog === false && !config?.wakeAsrFallback && (
        <p className="mic-warning">服务器未开启未唤醒识别，请启用 WAKE_MISS_LOG。</p>
      )}
      <p className="mic-note">
        手动录音对比期间不触发唤醒或问答。点击后正常说话，8
        秒后自动结束；录音仅在本次页面内存中保留，可试听和下载，刷新即清除。
      </p>
      {recording && (
        <section className="mic-recordings" aria-label="三路录音对比结果">
          <p>
            片段 {recording.id} · {new Date(recording.browserStartedAt).toLocaleTimeString()} —{' '}
            {new Date(recording.browserEndedAt).toLocaleTimeString()}
            。原始采集仍包含设备处理和浏览器回声消除；三路存在处理与传输延迟，并非逐样本对齐。
          </p>
          {recording.streams.map((s) => (
            <article key={s.kind}>
              <b>
                {
                  {
                    raw: '浏览器采集',
                    processed:
                      config?.kws?.denoise === false &&
                      config?.microphone?.noiseSuppression === false
                        ? '浏览器处理后（未加降噪）'
                        : '浏览器降噪后',
                    server: '服务器实际提交 ASR',
                  }[s.kind]
                }
              </b>
              <span> · {(s.durationMs / 1000).toFixed(2)} 秒</span>
              <p>{s.error ? `识别失败：${s.error}` : s.text || '无识别文字'}</p>
              <audio controls preload="none" src={wavUrl(s.pcm)} />
              <a download={`mic-${recording.id}-${s.kind}.wav`} href={wavUrl(s.pcm)}>
                下载 WAV
              </a>
            </article>
          ))}
        </section>
      )}
      <div className="mic-heard" role="log" aria-label="所有收音识别记录">
        {entries.length ? (
          [...entries].reverse().map((e) => (
            <article key={e.id} className={`heard-${e.status}`}>
              <div>
                <time>{new Date(e.at).toLocaleTimeString()}</time>
                <b>{sourceNames[e.source]}</b>
                <span>
                  {e.status === 'suppressed' && e.source !== 'playback'
                    ? '已过滤'
                    : e.status === 'suppressed'
                      ? e.final
                        ? '已恢复收音'
                        : '隔离回录中'
                      : !e.final
                        ? '识别中'
                        : e.status === 'error'
                          ? '识别失败'
                          : e.status === 'empty'
                            ? '无文字'
                            : e.status === 'cancelled'
                              ? '已切换'
                              : '已识别'}
                </span>
              </div>
              <p>
                {e.text ||
                  (e.status === 'error'
                    ? '语音识别服务请求失败'
                    : e.final
                      ? '本段没有识别出文字'
                      : '检测到开口，等待识别结果…')}
              </p>
              {e.detail && <small>{e.detail}</small>}
              {(e.utteranceId || e.decisionReason) && (
                <small>
                  片段 {e.utteranceId ?? '—'} · 有效人声{' '}
                  {e.speechMs === undefined ? '未知' : `${e.speechMs}ms`}
                  {' · '}声纹分数 {e.score === undefined ? '未返回' : e.score.toFixed(3)}
                  {' · '}样本 {e.sampleQuality ?? '未知'} / {e.speakerTrusted ? '可信' : '待确认'}
                  {e.decisionReason ? ` · ${e.decisionReason}` : ''}
                </small>
              )}
              {e.startedAt && (
                <small>
                  开始 {new Date(e.startedAt).toLocaleTimeString()} / 结束{' '}
                  {e.endedAt ? new Date(e.endedAt).toLocaleTimeString() : '进行中'}
                </small>
              )}
            </article>
          ))
        ) : (
          <p className="mic-empty">
            连接麦克风后，所有被检测到的人声识别结果都会显示在这里，包括没有唤醒成功的内容。
          </p>
        )}
      </div>
      <small className="mic-limit">
        仅保留本页最近 200 条；环境噪声通过音量条观察，不一定能识别为文字。
      </small>
    </section>
  );
}
