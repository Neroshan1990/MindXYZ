/** Apply the key bar's sticky Ctrl/Alt to one typed key. Pure, so it is unit-tested. */
export function applyModifiers(data: string, ctrl: boolean, alt: boolean): string {
  let out = data;
  if (ctrl && out.length === 1) {
    const ch = out.toUpperCase();
    const code = ch.charCodeAt(0);
    if (code >= 64 && code <= 95)
      out = String.fromCharCode(code - 64); // @A-Z[\]^_
    else if (ch === ' ') out = '\x00';
    else if (ch === '?') out = '\x7f';
  }
  if (alt) out = '\x1b' + out;
  return out;
}
