export function readKey(value) {
  const text = value.trim().replace(/^(?:(?:手动唤醒|打断)\s+)?HEX\s*[:：]?\s*/iu, '');
  const hex = text.replace(/\s+/gu, '');
  const decoded = /^[a-f0-9]{70}$/iu.test(hex)
    ? String.fromCharCode(...hex.match(/../gu).map((byte) => Number.parseInt(byte, 16)))
    : text;
  return decoded.replace(/^\d{2}\s+/u, '');
}
