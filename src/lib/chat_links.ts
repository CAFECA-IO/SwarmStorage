/**
 * Info: (20261130 - Luphia)
 * 聊天訊息超連結偵測：把純文字切成「文字 / 連結」片段，供聊天面板轉成可點擊連結與 QR Code。
 * 只接受 http / https (以及 www. 開頭，自動補 https)，避免 javascript: 等危險協定。
 */

export type TChatSegment = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

// Info: (20261130 - Luphia) 網址遇到空白、引號、角括號或全形標點即結束
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"'`、。，！？；：「」『』（）【】《》]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?'"*~]$/;
const BRACKET_PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

// Info: (20261130 - Luphia) QR Code 容量有限 (version 40)，過長的網址只顯示連結
export const QR_MAX_LENGTH = 1200;

const countChar = (text: string, char: string) => text.split(char).length - 1;

// Info: (20261130 - Luphia) 去掉句尾標點與未成對的右括號，例如 "(見 https://a.com/x)."
const trimUrl = (raw: string) => {
  let url = raw;
  for (;;) {
    const last = url[url.length - 1];
    const opener = BRACKET_PAIRS[last];
    if (TRAILING_PUNCTUATION.test(url)) url = url.slice(0, -1);
    else if (opener && countChar(url, last) > countChar(url, opener)) url = url.slice(0, -1);
    else return url;
  }
};

const toHref = (text: string): string | null => {
  try {
    const url = new URL(/^www\./i.test(text) ? `https://${text}` : text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
};

export const splitChatLinks = (text: string): TChatSegment[] => {
  const segments: TChatSegment[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    if (!value) return;
    const prev = segments[segments.length - 1];
    if (prev?.kind === 'text') prev.text += value;
    else segments.push({ kind: 'text', text: value });
  };
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index;
    const linkText = trimUrl(match[0]);
    const href = toHref(linkText);
    if (!href) continue;
    pushText(text.slice(cursor, start));
    segments.push({ kind: 'link', text: linkText, href });
    cursor = start + linkText.length;
  }
  pushText(text.slice(cursor));
  return segments;
};

// Info: (20261130 - Luphia) 同一則訊息內重複的網址只產生一個 QR Code
export const uniqueLinkHrefs = (segments: TChatSegment[]): string[] => {
  const hrefs = new Set<string>();
  for (const segment of segments) if (segment.kind === 'link') hrefs.add(segment.href);
  return [...hrefs];
};
