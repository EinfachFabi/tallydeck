/**
 * State-machine HTML tokenizer & entity decoder.
 * Avoids brittle regex HTML parsing for feed summaries, image extraction,
 * meta tags, and <link rel="alternate"> feed autodiscovery.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  deg: '°',
  times: '×',
  divide: '÷',
  laquo: '«',
  raquo: '»',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
};

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,15});/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return '';
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return '';
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

export type HtmlToken =
  | { kind: 'text'; text: string }
  | { kind: 'tag'; name: string; closing: boolean; selfClosing: boolean; attrs: Record<string, string> };

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 95 || // _
    code === 58 || // :
    code === 46 // .
  );
}

/** Tokenizes an HTML string into tags and text nodes, safely skipping comments, script, and style bodies. */
export function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (i < len) tokens.push({ kind: 'text', text: html.slice(i) });
      break;
    }
    if (lt > i) {
      tokens.push({ kind: 'text', text: html.slice(i, lt) });
    }

    // Comment <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      const text = end === -1 ? html.slice(lt + 9) : html.slice(lt + 9, end);
      if (text) tokens.push({ kind: 'text', text });
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Processing instruction or DOCTYPE
    const nextChar = html.charCodeAt(lt + 1);
    if (nextChar === 33 || nextChar === 63) {
      const gt = html.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    let pos = lt + 1;
    let closing = false;
    if (pos < len && html.charCodeAt(pos) === 47) {
      closing = true;
      pos += 1;
    }

    const nameStart = pos;
    while (pos < len && isNameChar(html.charCodeAt(pos))) pos += 1;
    if (pos === nameStart) {
      // Bare '<' in text
      tokens.push({ kind: 'text', text: '<' });
      i = lt + 1;
      continue;
    }

    const name = html.slice(nameStart, pos).toLowerCase();
    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && isWhitespace(html.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;
      const ch = html.charCodeAt(pos);
      if (ch === 62) {
        pos += 1;
        break;
      }
      if (ch === 47) {
        selfClosing = true;
        pos += 1;
        if (pos < len && html.charCodeAt(pos) === 62) {
          pos += 1;
          break;
        }
        continue;
      }

      const attrStart = pos;
      while (
        pos < len &&
        !isWhitespace(html.charCodeAt(pos)) &&
        html.charCodeAt(pos) !== 61 &&
        html.charCodeAt(pos) !== 62 &&
        html.charCodeAt(pos) !== 47
      ) {
        pos += 1;
      }
      if (pos === attrStart) {
        pos += 1;
        continue;
      }
      const attrName = html.slice(attrStart, pos).toLowerCase();
      while (pos < len && isWhitespace(html.charCodeAt(pos))) pos += 1;

      let attrValue = '';
      if (pos < len && html.charCodeAt(pos) === 61) {
        pos += 1;
        while (pos < len && isWhitespace(html.charCodeAt(pos))) pos += 1;
        if (pos < len && (html.charCodeAt(pos) === 34 || html.charCodeAt(pos) === 39)) {
          const quote = html.charCodeAt(pos);
          pos += 1;
          const valStart = pos;
          while (pos < len && html.charCodeAt(pos) !== quote) pos += 1;
          attrValue = html.slice(valStart, pos);
          if (pos < len) pos += 1;
        } else {
          const valStart = pos;
          while (pos < len && !isWhitespace(html.charCodeAt(pos)) && html.charCodeAt(pos) !== 62) pos += 1;
          attrValue = html.slice(valStart, pos);
        }
      }
      if (!(attrName in attrs)) {
        attrs[attrName] = decodeHtmlEntities(attrValue);
      }
    }

    tokens.push({ kind: 'tag', name, closing, selfClosing, attrs });
    i = pos;

    // Skip raw text inside <script> or <style> elements
    if (!closing && !selfClosing && (name === 'script' || name === 'style')) {
      const closeTag = `</${name}`;
      const lowerRest = html.slice(i).toLowerCase();
      const closeIdx = lowerRest.indexOf(closeTag);
      if (closeIdx === -1) {
        i = len;
      } else {
        const gt = html.indexOf('>', i + closeIdx + closeTag.length);
        i = gt === -1 ? len : gt + 1;
      }
    }
  }

  return tokens;
}

const BLOCK_TAGS = new Set(['p', 'div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr']);

/** Extracts clean plain text from HTML using the tokenizer (no HTML regexes). */
export function stripHtmlToText(html: string, preserveParagraphs = false): string {
  if (!html) return '';
  const parts: string[] = [];
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind === 'text') {
      parts.push(decodeHtmlEntities(tok.text));
    } else if (tok.name === 'br') {
      parts.push(preserveParagraphs ? '\n' : ' ');
    } else if (tok.closing && BLOCK_TAGS.has(tok.name)) {
      parts.push(preserveParagraphs ? '\n\n' : ' ');
    }
  }
  const joined = parts.join('');
  if (preserveParagraphs) {
    return joined
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return joined.replace(/\s+/g, ' ').trim();
}

/** Finds the first real image URL in an HTML snippet (skipping 1x1 tracking pixels). */
export function extractFirstImageUrl(html: string): string | null {
  if (!html || !html.includes('<')) return null;
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind !== 'tag' || tok.closing || tok.name !== 'img') continue;
    const w = Number(tok.attrs.width);
    const h = Number(tok.attrs.height);
    if ((Number.isFinite(w) && w > 0 && w <= 2) || (Number.isFinite(h) && h > 0 && h <= 2)) continue;
    const src = (tok.attrs.src || tok.attrs['data-src'] || '').trim();
    if (src && !src.startsWith('data:')) return src;
  }
  return null;
}

/** Extracts the `content` attribute of a matching <meta> tag (by property, name, or itemprop). */
export function extractMetaContent(html: string, key: string): string | null {
  const target = key.toLowerCase();
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind !== 'tag' || tok.closing || tok.name !== 'meta') continue;
    const prop = (tok.attrs.property || tok.attrs.name || tok.attrs.itemprop || '').toLowerCase();
    if (prop === target && tok.attrs.content?.trim()) {
      return tok.attrs.content.trim();
    }
  }
  return null;
}

const FEED_MIME_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/json',
  'application/rdf+xml',
  'text/xml',
  'application/xml',
]);

/** Discovers <link rel="alternate" type="...rss|atom|feed+json..."> URLs in an HTML document. */
export function extractAlternateFeedLinks(html: string, baseUrl: string): string[] {
  const links: string[] = [];
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind !== 'tag' || tok.closing || tok.name !== 'link') continue;
    const rels = (tok.attrs.rel ?? '').toLowerCase().split(/\s+/);
    if (!rels.includes('alternate')) continue;
    const type = (tok.attrs.type ?? '').toLowerCase().split(';')[0].trim();
    if (!FEED_MIME_TYPES.has(type)) continue;
    const href = tok.attrs.href?.trim();
    if (!href) continue;
    try {
      links.push(new URL(href, baseUrl).toString());
    } catch {
      /* ignore malformed href */
    }
  }
  return [...new Set(links)];
}
