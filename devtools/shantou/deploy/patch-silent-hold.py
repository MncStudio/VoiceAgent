"""对已部署静默切屏产物做最小补丁；保留现场接口、热词和点位改动。"""
from pathlib import Path
import sys
source, target = map(Path, sys.argv[1:])
s = source.read_text()
pairs = [
 ('if (this.silentGate && !["interrupt", "reset", "clear-context"].includes(event.type)) return;', 'if (this.silentGate) {\n      if (event.type === "wake" && event.source === "button") this.releaseSilentSwitch();\n      else return;\n    }'),
 ('clearTimeout(this.silentTimer);\n    this.cancel();', 'this.closeProbe();\n    this.cancel();'),
 ('seconds: EXHIBIT_SILENT_SECONDS', 'resume: "manual-wake"'),
 ('console.info("[exhibit-silent] 静默切屏", this.silentGate.point, "已打断播报并暂停收音", EXHIBIT_SILENT_SECONDS, "秒");\n    this.silentTimer = setTimeout(() => this.releaseSilentSwitch(), EXHIBIT_SILENT_SECONDS * 1000);', 'console.info("[exhibit-silent] 静默切屏", this.silentGate.point, "持续暂停收音，等待手动唤醒");'),
 ('    clearTimeout(this.silentTimer);\n    const gate = this.silentGate;', '    const gate = this.silentGate;'),
 ('console.info("[exhibit-silent] 静默点位", [...exhibitSilentPointSet].join(",") || "(无)", "暂停收音", EXHIBIT_SILENT_SECONDS, "秒");', 'console.info("[exhibit-silent] 静默点位", [...exhibitSilentPointSet].join(",") || "(无)", "持续暂停收音，等待手动唤醒");'),
 ('var EXHIBIT_SILENT_SECONDS = Math.max(1, Math.min(30, Number(process.env.EXHIBIT_SILENT_SECONDS) || 6));\n', ''),
 ('临时隐藏字幕，到点自动恢复。', '临时隐藏字幕，手动唤醒恢复。'),
]
for old, new in pairs:
    assert s.count(old) == 1, (old, s.count(old))
    s = s.replace(old, new)
# Pending wake-ack drain must not reopen recording while held.
assert 'active: !!this.silentGate' in s
assert 'if (this.silentGate) return;' in s
assert 'silentTimer' not in s
# Existing playback gate may still be draining when a manual wake arrives.
a = s.index('  releaseSilentSwitch() {'); b = s.index('  async wake(', a)
section=s[a:b].replace('type: "input-gate", active: false','type: "input-gate", active: !!this.inputGate')
s=s[:a]+section+s[b:]
target.write_text(s)
