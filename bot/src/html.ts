const SUPPORTED_TAGS = new Set(["b", "i", "code", "pre", "blockquote", "u", "s", "a"]);

export function escapeTelegramHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function assertCallbackData(data: string): string {
  if (Buffer.byteLength(data, "utf8") > 64) {
    throw new RangeError(`callback_data exceeds 64 UTF-8 bytes: ${Buffer.byteLength(data, "utf8")}`);
  }
  return data;
}

export function safeCallbackData(data: string): string | null {
  return Buffer.byteLength(data, "utf8") > 64 ? null : data;
}

interface OpenTag {
  name: string;
  openTag: string;
}

function closingSuffix(openTags: readonly OpenTag[]): string {
  let out = "";
  for (let i = openTags.length - 1; i >= 0; i--) {
    out += `</${openTags[i].name}>`;
  }
  return out;
}

function reopenPrefix(openTags: readonly OpenTag[]): string {
  return openTags.map((t) => t.openTag).join("");
}

function tokenizeHtml(html: string): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < html.length) {
    const ch = html[i];

    if (ch === "<") {
      const closeIdx = html.indexOf(">", i + 1);
      if (closeIdx !== -1) {
        tokens.push(html.slice(i, closeIdx + 1));
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === "&") {
      const slice = html.slice(i, i + 16);
      const match = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/.exec(slice);
      if (match) {
        tokens.push(match[0]);
        i += match[0].length;
        continue;
      }
    }

    const code = html.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < html.length) {
      const next = html.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        tokens.push(html.slice(i, i + 2));
        i += 2;
        continue;
      }
    }

    tokens.push(ch);
    i += 1;
  }

  return tokens;
}

export function chunkTelegramHtml(html: string, maxLen = 4096): string[] {
  if (html.length <= maxLen) {
    return [html];
  }

  const tokens = tokenizeHtml(html);
  const chunks: string[] = [];
  const openTags: OpenTag[] = [];
  let current = "";

  for (const token of tokens) {
    const closeMatch = /^<\/([a-zA-Z]+)>$/.exec(token);
    if (closeMatch) {
      const tagName = closeMatch[1].toLowerCase();
      if (SUPPORTED_TAGS.has(tagName)) {
        const suffixLen = closingSuffix(openTags).length;
        const prefixOnly = reopenPrefix(openTags);
        const topMatches = openTags.length > 0 && openTags[openTags.length - 1].name === tagName;
        const neededLen = topMatches
          ? current.length + suffixLen
          : current.length + token.length + suffixLen;
        if (neededLen > maxLen && current.length > prefixOnly.length) {
          chunks.push(current + closingSuffix(openTags));
          current = prefixOnly;
        }
        current += token;
        for (let idx = openTags.length - 1; idx >= 0; idx--) {
          if (openTags[idx].name === tagName) {
            openTags.splice(idx, 1);
            break;
          }
        }
        continue;
      }
    }

    const openMatch = /^<([a-zA-Z]+)(?:\s[^>]*)?>$/.exec(token);
    const openTagName = openMatch ? openMatch[1].toLowerCase() : null;
    const isSupportedOpen =
      openTagName !== null && SUPPORTED_TAGS.has(openTagName) && !token.endsWith("/>");

    const nextOpenTags = isSupportedOpen
      ? [...openTags, { name: openTagName, openTag: token }]
      : openTags;
    const nextSuffixLen = closingSuffix(nextOpenTags).length;

    if (current.length + token.length + nextSuffixLen > maxLen) {
      const prefixOnly = reopenPrefix(openTags);
      if (current.length > prefixOnly.length) {
        chunks.push(current + closingSuffix(openTags));
        current = prefixOnly;
      }
    }

    current += token;
    if (isSupportedOpen) {
      openTags.push({ name: openTagName, openTag: token });
    }
  }

  if (current.length > 0) {
    chunks.push(current + closingSuffix(openTags));
  }

  return chunks;
}
