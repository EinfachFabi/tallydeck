import { decodeHtmlEntities } from './htmlTokenizer.ts';
import { AppError } from './errors.ts';

/**
 * Lightweight, namespace-aware, DoS-hardened XML parser for RSS 2.0, Atom 1.0, RDF 1.0, and OPML.
 *
 * Security & robustness properties:
 * - Rejects DOCTYPE internal-subset entity declarations (Billion Laughs / XXE defense).
 * - Enforces maximum nesting depth and element count caps.
 * - Preserves raw attributes, namespaces (e.g. yt:videoId, media:thumbnail, dc:creator, xml:base),
 *   and CDATA content without dropping sibling elements or attributes.
 * - Tolerates common real-world feed quirks (unescaped '&', stray whitespace, BOMs).
 */

export interface XmlElement {
  /** Exact tag name as written (e.g. "media:thumbnail", "entry"). */
  name: string;
  /** Lowercased tag name for case-insensitive matching. */
  lowerName: string;
  /** Lowercased local name without namespace prefix (e.g. "thumbnail"). */
  localName: string;
  /** Attributes with lowercased keys and entity-decoded values. */
  attrs: Record<string, string>;
  /** Direct child elements in document order. */
  children: XmlElement[];
  /** Concatenated text & CDATA content of this node (including nested inline text when requested). */
  text: string;
  /** Effective xml:base inherited from ancestors + self (if present). */
  xmlBase: string | null;
}

const MAX_DEPTH = 64;
const MAX_ELEMENTS = 100_000;

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isTagChar(code: number): boolean {
  return (
    !isWs(code) &&
    code !== 62 && // >
    code !== 47 && // /
    code !== 60 && // <
    code !== 61 // =
  );
}

function resolveXmlBase(parentBase: string | null, attrBase: string | undefined): string | null {
  if (!attrBase) return parentBase;
  const trimmed = attrBase.trim();
  if (!trimmed) return parentBase;
  try {
    return new URL(trimmed, parentBase ?? undefined).toString();
  } catch {
    return trimmed;
  }
}

export function parseXml(input: string, documentBaseUrl?: string | null): XmlElement {
  const xml = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  // Reject <!ENTITY ...> declarations to prevent Billion Laughs / XXE expansion attacks.
  if (/<!\s*ENTITY\b/i.test(xml.slice(0, 65_536))) {
    throw new AppError('not_a_feed', 422, 'XML entity declarations are not permitted.');
  }

  const len = xml.length;
  let i = 0;
  let elementCount = 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (stack.length > 0 && i < len) {
        stack[stack.length - 1].text += decodeHtmlEntities(xml.slice(i));
      }
      break;
    }

    if (lt > i && stack.length > 0) {
      stack[stack.length - 1].text += decodeHtmlEntities(xml.slice(i, lt));
    }

    // Comment <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end === -1) throw new AppError('not_a_feed', 422, 'Unterminated XML comment.');
      i = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) throw new AppError('not_a_feed', 422, 'Unterminated CDATA section.');
      if (stack.length > 0) {
        stack[stack.length - 1].text += xml.slice(lt + 9, end);
      }
      i = end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) throw new AppError('not_a_feed', 422, 'Unterminated XML processing instruction.');
      i = end + 2;
      continue;
    }

    // DOCTYPE <!DOCTYPE ...>
    if (xml.startsWith('<!', lt)) {
      // Handle optional internal subset [...]
      let pos = lt + 2;
      let bracketDepth = 0;
      while (pos < len) {
        const c = xml.charCodeAt(pos);
        if (c === 91) bracketDepth += 1; // [
        else if (c === 93 && bracketDepth > 0) bracketDepth -= 1; // ]
        else if (c === 62 && bracketDepth === 0) {
          pos += 1;
          break;
        }
        pos += 1;
      }
      i = pos;
      continue;
    }

    // Closing tag </name>
    if (xml.charCodeAt(lt + 1) === 47) {
      let pos = lt + 2;
      while (pos < len && isWs(xml.charCodeAt(pos))) pos += 1;
      const nameStart = pos;
      while (pos < len && isTagChar(xml.charCodeAt(pos))) pos += 1;
      const closeName = xml.slice(nameStart, pos).toLowerCase();
      const gt = xml.indexOf('>', pos);
      if (gt === -1) throw new AppError('not_a_feed', 422, `Unterminated closing tag </${closeName}>.`);
      i = gt + 1;

      // Pop matching element (tolerant of stray mismatched inner tags in broken feeds)
      let matchIdx = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].lowerName === closeName) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx !== -1) {
        stack.length = matchIdx;
      }
      continue;
    }

    // Opening tag <name attr="val" ...>
    let pos = lt + 1;
    const nameStart = pos;
    while (pos < len && isTagChar(xml.charCodeAt(pos))) pos += 1;
    if (pos === nameStart) {
      // Stray '<' inside text (common in sloppy RSS descriptions)
      if (stack.length > 0) stack[stack.length - 1].text += '<';
      i = lt + 1;
      continue;
    }

    const name = xml.slice(nameStart, pos);
    const lowerName = name.toLowerCase();
    const colon = lowerName.indexOf(':');
    const localName = colon === -1 ? lowerName : lowerName.slice(colon + 1);
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    let foundGt = false;

    while (pos < len) {
      while (pos < len && isWs(xml.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;
      const ch = xml.charCodeAt(pos);
      if (ch === 62) {
        pos += 1;
        foundGt = true;
        break;
      }
      if (ch === 47) {
        selfClosing = true;
        pos += 1;
        while (pos < len && isWs(xml.charCodeAt(pos))) pos += 1;
        if (pos < len && xml.charCodeAt(pos) === 62) {
          pos += 1;
          foundGt = true;
          break;
        }
        continue;
      }

      const attrStart = pos;
      while (pos < len && isTagChar(xml.charCodeAt(pos))) pos += 1;
      if (pos === attrStart) {
        pos += 1;
        continue;
      }
      const attrName = xml.slice(attrStart, pos).toLowerCase();
      while (pos < len && isWs(xml.charCodeAt(pos))) pos += 1;

      let attrValue = '';
      if (pos < len && xml.charCodeAt(pos) === 61) {
        pos += 1;
        while (pos < len && isWs(xml.charCodeAt(pos))) pos += 1;
        if (pos < len && (xml.charCodeAt(pos) === 34 || xml.charCodeAt(pos) === 39)) {
          const quote = xml.charCodeAt(pos);
          pos += 1;
          const valStart = pos;
          while (pos < len && xml.charCodeAt(pos) !== quote) pos += 1;
          attrValue = xml.slice(valStart, pos);
          if (pos < len) pos += 1;
        } else {
          const valStart = pos;
          while (pos < len && !isWs(xml.charCodeAt(pos)) && xml.charCodeAt(pos) !== 62) pos += 1;
          attrValue = xml.slice(valStart, pos);
        }
      }
      if (!(attrName in attrs)) {
        attrs[attrName] = decodeHtmlEntities(attrValue);
      }
    }

    if (!foundGt) {
      throw new AppError('not_a_feed', 422, `Unterminated XML tag <${name}>.`);
    }

    elementCount += 1;
    if (elementCount > MAX_ELEMENTS) {
      throw new AppError('not_a_feed', 422, 'XML document exceeds maximum element limit.');
    }

    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const parentBase = parent ? parent.xmlBase : (documentBaseUrl ?? null);
    const el: XmlElement = {
      name,
      lowerName,
      localName,
      attrs,
      children: [],
      text: '',
      xmlBase: resolveXmlBase(parentBase, attrs['xml:base']),
    };

    if (parent) {
      parent.children.push(el);
    } else if (!root) {
      root = el;
    }

    if (!selfClosing) {
      if (stack.length >= MAX_DEPTH) {
        throw new AppError('not_a_feed', 422, 'XML document exceeds maximum nesting depth.');
      }
      stack.push(el);
    }

    i = pos;
  }

  if (!root) {
    throw new AppError('not_a_feed', 422, 'Empty or invalid XML document.');
  }
  return root;
}

/** Helper: first child matching exact lowerName OR localName. */
export function findChild(parent: XmlElement | null | undefined, ...names: string[]): XmlElement | null {
  if (!parent) return null;
  for (const name of names) {
    const target = name.toLowerCase();
    const match = parent.children.find((c) => c.lowerName === target || (!target.includes(':') && c.localName === target));
    if (match) return match;
  }
  return null;
}

/** Helper: all children matching any of the given names. */
export function findChildren(parent: XmlElement | null | undefined, ...names: string[]): XmlElement[] {
  if (!parent) return [];
  const targets = new Set(names.map((n) => n.toLowerCase()));
  return parent.children.filter((c) => targets.has(c.lowerName) || targets.has(c.localName));
}

/** Helper: recursively collects text inside an XML element (useful for XHTML Atom summaries/titles). */
export function collectText(el: XmlElement | null | undefined): string {
  if (!el) return '';
  if (el.children.length === 0) return el.text;
  const parts: string[] = [];
  if (el.text) parts.push(el.text);
  for (const child of el.children) {
    const t = collectText(child);
    if (t) parts.push(t);
  }
  return parts.join(' ');
}
