export function pcmBase64(chunks: Float32Array[]) {
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0) * 2);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const chunk of chunks)
    for (const value of chunk) {
      const v = Math.max(-1, Math.min(1, value));
      view.setInt16(at, Math.round(v * (v < 0 ? 32768 : 32767)), true);
      at += 2;
    }
  return bytesBase64(bytes);
}
function bytesBase64(bytes: Uint8Array) {
  let s = '';
  for (let at = 0; at < bytes.length; at += 8192)
    s += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(s);
}
export function wavUrl(pcm: string) {
  const binary = atob(pcm),
    bytes = new Uint8Array(44 + binary.length),
    view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + binary.length, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, binary.length, true);
  for (let i = 0; i < binary.length; i++) bytes[44 + i] = binary.charCodeAt(i);
  return 'data:audio/wav;base64,' + bytesBase64(bytes);
}
