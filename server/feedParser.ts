import { createHash } from 'node:crypto';
import type { FeedType } from './db.ts';
import type { NormalizedItem } from './repository.ts';
import { AppError } from './errors.ts';
import { extractFirstImageUrl, stripHtmlToText } from './htmlTokenizer.ts';
import { collectText, findChild, findChildren, parseXml, type XmlElement } from './xmlParser.ts';

export interface ParsedFeed {
  title: string | null;
  siteUrl: string | null;
  iconUrl: string | null;
  channelId: string | null;
  /** Optional publisher hint from RSS <ttl> or <sy:updatePeriod>/<sy:updateFrequency> (in minutes). */
  ttlMinutes?: number | null;
  items: NormalizedItem[];
}

const SUMMARY_MAX = 300;

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'yclid',
  'ref_src',
  'ref_url',
  '_hsenc',
  '_hsmi',
  'igshid',
]);

const TZ_OFFSETS: Record<string, string> = {
  UTC: '+0000',
  GMT: '+0000',
  Z: '+0000',
  EST: '-0500',
  EDT: '-0400',
  CST: '-0600',
  CDT: '-0500',
  MST: '-0700',
  MDT: '-0600',
  PST: '-0800',
  PDT: '-0700',
  CET: '+0100',
  CEST: '+0200',
  BST: '+0100',
  WET: '+0000',
  WEST: '+0100',
  EET: '+0200',
  EEST: '+0300',
  JST: '+0900',
  IST: '+0530',
  AEST: '+1000',
  AEDT: '+1100',
};

export function looksLikeJsonFeed(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return false;
  return /"version"\s*:\s*"https?:\/\/jsonfeed\.org\/version\//i.test(trimmed.slice(0, 1024));
}

export function looksLikeFeed(text: string): boolean {
  if (looksLikeJsonFeed(text)) return true;
  const head = text.slice(0, 2048).toLowerCase();
  return head.includes('<rss') || head.includes('<feed') || head.includes('<rdf:rdf');
}

function truncate(text: string | null): string | null {
  if (!text) return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > SUMMARY_MAX ? `${clean.slice(0, SUMMARY_MAX - 1)}…` : clean;
}

/** Resolves a relative URL against base and strips known marketing/tracking query parameters. */
export function canonicalizeUrl(raw: string | null | undefined, base: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, base ?? undefined);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Strip common ad/tracking params without altering meaningful params (like YouTube ?v=).
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function absolutize(url: string | null | undefined, base: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, base ?? undefined);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Parses ISO-8601, RFC 2822, and legacy RFC 822 dates (including named TZ abbreviations and 2-digit years). */
export function parseFeedDate(...candidates: (string | null | undefined)[]): number | null {
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // 1. Direct native parse (handles ISO-8601 and standard RFC 2822).
    const direct = Date.parse(trimmed);
    if (Number.isFinite(direct)) return direct;

    // 2. Replace common RFC 822 timezone abbreviations (CET, CEST, EDT, BST, JST, ...).
    let normalized = trimmed.replace(/\b([A-Z]{2,5})\b$/, (m, tz: string) => TZ_OFFSETS[tz] ?? m);

    // 3. Expand 2-digit RFC 822 years (e.g. "Mon, 10 Nov 26 12:00:00 +0000" -> 2026).
    normalized = normalized.replace(
      /\b(\d{1,2}\s+[A-Za-z]{3}\s+)(\d{2})(\s+\d{1,2}:\d{2})/,
      (_m, prefix: string, yy: string, suffix: string) => {
        const year = Number(yy) >= 70 ? `19${yy}` : `20${yy}`;
        return `${prefix}${year}${suffix}`;
      },
    );

    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function hashId(...parts: (string | null | undefined)[]): string {
  return createHash('sha1').update(parts.filter(Boolean).join('|')).digest('hex');
}

function textValue(el: XmlElement | null | undefined): string | null {
  if (!el) return null;
  const raw = (el.attrs.type === 'xhtml' ? collectText(el) : el.text).trim();
  if (!raw) return null;
  if (el.attrs.type === 'html' || el.attrs.type === 'xhtml' || raw.includes('<')) {
    const plain = stripHtmlToText(raw);
    return plain || null;
  }
  return raw;
}

function rawContentValue(el: XmlElement | null | undefined): string | null {
  if (!el) return null;
  const raw = el.text.trim();
  return raw || null;
}

function mediaThumbnailFrom(parent: XmlElement | null | undefined, base: string | null): string | null {
  if (!parent) return null;
  const thumbs = findChildren(parent, 'media:thumbnail');
  for (const t of thumbs) {
    const url = absolutize(t.attrs.url, t.xmlBase ?? base);
    if (url) return url;
  }
  const contents = findChildren(parent, 'media:content');
  for (const c of contents) {
    const url = c.attrs.url;
    if (!url) continue;
    if (
      c.attrs.medium === 'image' ||
      c.attrs.type?.startsWith('image/') ||
      /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(url)
    ) {
      const abs = absolutize(url, c.xmlBase ?? base);
      if (abs) return abs;
    }
  }
  return null;
}

function parseSyndicationTtlMinutes(channel: XmlElement): number | null {
  const ttlRaw = findChild(channel, 'ttl')?.text.trim();
  if (ttlRaw && /^\d+$/.test(ttlRaw)) {
    const mins = Number.parseInt(ttlRaw, 10);
    if (mins > 0 && mins <= 24 * 60) return mins;
  }
  const period = findChild(channel, 'sy:updateperiod')?.text.trim().toLowerCase();
  if (!period) return null;
  const freqRaw = findChild(channel, 'sy:updatefrequency')?.text.trim();
  const freq = Math.max(1, Number.parseInt(freqRaw ?? '1', 10) || 1);
  const periodMinutes: Record<string, number> = {
    hourly: 60,
    daily: 24 * 60,
    weekly: 7 * 24 * 60,
    monthly: 30 * 24 * 60,
    yearly: 365 * 24 * 60,
  };
  const baseMins = periodMinutes[period];
  if (!baseMins) return null;
  return Math.max(5, Math.min(Math.round(baseMins / freq), 24 * 60));
}

// ---------- JSON Feed 1.0 / 1.1 ----------

interface RawJsonFeedAuthor {
  name?: unknown;
}

interface RawJsonFeedAttachment {
  url?: unknown;
  mime_type?: unknown;
}

interface RawJsonFeedItem {
  id?: unknown;
  url?: unknown;
  external_url?: unknown;
  title?: unknown;
  content_html?: unknown;
  content_text?: unknown;
  summary?: unknown;
  image?: unknown;
  banner_image?: unknown;
  date_published?: unknown;
  date_modified?: unknown;
  authors?: RawJsonFeedAuthor[];
  author?: RawJsonFeedAuthor;
  attachments?: RawJsonFeedAttachment[];
}

interface RawJsonFeed {
  version?: unknown;
  title?: unknown;
  home_page_url?: unknown;
  feed_url?: unknown;
  icon?: unknown;
  favicon?: unknown;
  items?: RawJsonFeedItem[];
}

function parseJsonFeed(text: string, feedUrl?: string): ParsedFeed {
  let doc: RawJsonFeed;
  try {
    doc = JSON.parse(text) as RawJsonFeed;
  } catch {
    throw new AppError('not_a_feed', 422, 'Could not parse JSON Feed.');
  }
  if (!doc || typeof doc !== 'object' || typeof doc.version !== 'string' || !doc.version.includes('jsonfeed.org/version/')) {
    throw new AppError('not_a_feed', 422, 'Not a valid JSON Feed.');
  }

  const base = (typeof doc.feed_url === 'string' ? doc.feed_url : null) ?? feedUrl ?? null;
  const siteUrl = absolutize(typeof doc.home_page_url === 'string' ? doc.home_page_url : null, base);
  const iconUrl = absolutize(
    typeof doc.icon === 'string' ? doc.icon : typeof doc.favicon === 'string' ? doc.favicon : null,
    siteUrl ?? base,
  );

  const seen = new Set<string>();
  const items: NormalizedItem[] = [];

  for (const raw of Array.isArray(doc.items) ? doc.items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const url = canonicalizeUrl(
      typeof raw.url === 'string' ? raw.url : typeof raw.external_url === 'string' ? raw.external_url : null,
      siteUrl ?? base,
    );
    const html = typeof raw.content_html === 'string' ? raw.content_html : null;
    const plain =
      (typeof raw.summary === 'string' && raw.summary.trim()) ||
      (typeof raw.content_text === 'string' && raw.content_text.trim()) ||
      (html ? stripHtmlToText(html) : null);
    const title =
      (typeof raw.title === 'string' && raw.title.trim()) ||
      (plain ? truncate(plain)?.slice(0, 120) : null) ||
      url;

    if (!url || !title) continue;
    const externalId =
      (typeof raw.id === 'string' && raw.id.trim()) ||
      (typeof raw.id === 'number' ? String(raw.id) : null) ||
      url;
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const attachmentImage = Array.isArray(raw.attachments)
      ? raw.attachments.find((a) => typeof a?.url === 'string' && typeof a?.mime_type === 'string' && a.mime_type.startsWith('image/'))
          ?.url
      : null;
    const rawThumb =
      (typeof raw.image === 'string' && raw.image) ||
      (typeof raw.banner_image === 'string' && raw.banner_image) ||
      (typeof attachmentImage === 'string' && attachmentImage) ||
      (html ? extractFirstImageUrl(html) : null);

    const author =
      (Array.isArray(raw.authors) ? raw.authors.find((a) => typeof a?.name === 'string')?.name : null) ??
      (typeof raw.author?.name === 'string' ? raw.author.name : null);

    items.push({
      externalId,
      title,
      url,
      thumbnailUrl: absolutize(rawThumb, url ?? siteUrl ?? base),
      author: typeof author === 'string' && author.trim() ? author.trim() : null,
      summary: truncate(plain),
      publishedAt: parseFeedDate(
        typeof raw.date_published === 'string' ? raw.date_published : null,
        typeof raw.date_modified === 'string' ? raw.date_modified : null,
      ),
      isShort: false,
    });
  }

  return {
    title: typeof doc.title === 'string' && doc.title.trim() ? doc.title.trim() : null,
    siteUrl,
    iconUrl,
    channelId: null,
    ttlMinutes: null,
    items,
  };
}

// ---------- Atom 1.0 (incl. YouTube Atom) ----------

function pickAtomLink(parent: XmlElement, fallbackBase: string | null): string | null {
  const links = findChildren(parent, 'link');
  let preferred: XmlElement | null = null;
  let fallback: XmlElement | null = null;

  for (const link of links) {
    const href = link.attrs.href?.trim();
    if (!href) continue;
    const rel = (link.attrs.rel ?? 'alternate').toLowerCase();
    if (rel === 'alternate') {
      const type = (link.attrs.type ?? '').toLowerCase();
      if (!preferred || type.includes('html')) {
        preferred = link;
        if (type.includes('html')) break;
      }
    } else if (!fallback && rel !== 'self' && rel !== 'hub' && rel !== 'replies' && rel !== 'edit' && rel !== 'enclosure') {
      fallback = link;
    }
  }

  const chosen = preferred ?? fallback;
  if (!chosen) return null;
  return canonicalizeUrl(chosen.attrs.href, chosen.xmlBase ?? fallbackBase);
}

function pickAtomEnclosureImage(parent: XmlElement, fallbackBase: string | null): string | null {
  for (const link of findChildren(parent, 'link')) {
    if ((link.attrs.rel ?? '').toLowerCase() !== 'enclosure') continue;
    if (!link.attrs.href) continue;
    const type = (link.attrs.type ?? '').toLowerCase();
    if (type.startsWith('image/') || /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(link.attrs.href)) {
      const abs = absolutize(link.attrs.href, link.xmlBase ?? fallbackBase);
      if (abs) return abs;
    }
  }
  return null;
}

function parseAtomFeed(root: XmlElement, type: FeedType, feedUrl?: string): ParsedFeed {
  const base = root.xmlBase ?? feedUrl ?? null;
  const siteUrl = pickAtomLink(root, base);
  const effectiveBase = root.xmlBase ?? siteUrl ?? feedUrl ?? null;

  const iconEl = findChild(root, 'icon', 'logo');
  const iconUrl = absolutize(iconEl?.text.trim(), iconEl?.xmlBase ?? effectiveBase);
  const channelId = findChild(root, 'yt:channelid')?.text.trim() || null;
  const feedTitle = textValue(findChild(root, 'title'));

  const seen = new Set<string>();
  const items: NormalizedItem[] = [];

  for (const entry of findChildren(root, 'entry')) {
    const entryBase = entry.xmlBase ?? effectiveBase;
    const link = pickAtomLink(entry, entryBase);

    if (type === 'youtube') {
      const idText = findChild(entry, 'id')?.text.trim() ?? '';
      const idFromEntry = idText.startsWith('yt:video:') ? idText.slice('yt:video:'.length) : null;
      const videoId =
        findChild(entry, 'yt:videoid')?.text.trim() ||
        idFromEntry ||
        link?.match(/[?&]v=([\w-]{11})/)?.[1] ||
        null;
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);

      const mediaGroup = findChild(entry, 'media:group');
      const description =
        rawContentValue(findChild(mediaGroup, 'media:description')) ??
        textValue(findChild(entry, 'summary', 'content'));
      const title =
        textValue(findChild(entry, 'title')) ??
        textValue(findChild(mediaGroup, 'media:title')) ??
        videoId;
      const authorEl = findChild(entry, 'author');
      const author = textValue(findChild(authorEl, 'name')) ?? textValue(authorEl);
      const url = link ?? `https://www.youtube.com/watch?v=${videoId}`;
      const isShort = url.includes('/shorts/');

      items.push({
        externalId: videoId,
        title,
        url,
        // mqdefault is 16:9 (320x180) without black bars, unlike hqdefault from the feed.
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        author,
        summary: truncate(description),
        publishedAt: parseFeedDate(findChild(entry, 'published')?.text, findChild(entry, 'updated')?.text),
        isShort,
      });
      continue;
    }

    const id = findChild(entry, 'id')?.text.trim() || null;
    const rawHtml =
      rawContentValue(findChild(entry, 'content')) ??
      rawContentValue(findChild(entry, 'summary'));
    const summaryText =
      textValue(findChild(entry, 'summary')) ??
      textValue(findChild(entry, 'content'));
    const title = textValue(findChild(entry, 'title')) ?? truncate(summaryText)?.slice(0, 120) ?? null;
    const url = link ?? (id && /^https?:/i.test(id) ? canonicalizeUrl(id, entryBase) : null);
    if (!url || (!title && !url)) continue;

    const published = findChild(entry, 'published')?.text;
    const updated = findChild(entry, 'updated')?.text;
    const externalId = id ?? url ?? hashId(title, published ?? updated ?? '');
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const mediaGroup = findChild(entry, 'media:group');
    const thumb =
      mediaThumbnailFrom(entry, entryBase) ??
      mediaThumbnailFrom(mediaGroup, entryBase) ??
      pickAtomEnclosureImage(entry, entryBase) ??
      (rawHtml ? absolutize(extractFirstImageUrl(rawHtml), url ?? entryBase) : null);

    const authorEl = findChild(entry, 'author');
    const author =
      textValue(findChild(authorEl, 'name')) ??
      textValue(findChild(entry, 'dc:creator')) ??
      textValue(authorEl);

    items.push({
      externalId,
      title: title ?? url,
      url,
      thumbnailUrl: thumb,
      author,
      summary: truncate(summaryText),
      publishedAt: parseFeedDate(published, updated),
      isShort: false,
    });
  }

  return {
    title: feedTitle,
    siteUrl,
    iconUrl,
    channelId,
    ttlMinutes: null,
    items,
  };
}

// ---------- RSS 2.0 & RDF / RSS 1.0 ----------

function parseRssOrRdfFeed(root: XmlElement, feedUrl?: string): ParsedFeed {
  const channel = findChild(root, 'channel') ?? root;
  const channelBase = channel.xmlBase ?? root.xmlBase ?? feedUrl ?? null;

  // Prefer plain <link> over <atom:link rel="self">
  const rssLinkEl = channel.children.find((c) => c.lowerName === 'link' && c.text.trim().length > 0);
  const atomAltLink = pickAtomLink(channel, channelBase);
  const siteUrl = absolutize(rssLinkEl?.text.trim(), rssLinkEl?.xmlBase ?? channelBase) ?? atomAltLink;
  const effectiveBase = channel.xmlBase ?? siteUrl ?? feedUrl ?? null;

  const imageEl = findChild(channel, 'image');
  const itunesImage = findChild(channel, 'itunes:image');
  const iconUrl = absolutize(
    findChild(imageEl, 'url')?.text.trim() ??
      itunesImage?.attrs.href ??
      findChild(channel, 'icon', 'logo')?.text.trim(),
    effectiveBase,
  );

  const ttlMinutes = parseSyndicationTtlMinutes(channel);
  const feedTitle = textValue(findChild(channel, 'title'));

  // In RSS 2.0 items are children of <channel>; in RDF 1.0 items are siblings of <channel> under <rdf:RDF>.
  const rawItems = [...findChildren(channel, 'item'), ...findChildren(root, 'item')];
  const seen = new Set<string>();
  const items: NormalizedItem[] = [];

  for (const item of rawItems) {
    const itemBase = item.xmlBase ?? effectiveBase;
    const linkEl = item.children.find((c) => c.lowerName === 'link' && c.text.trim().length > 0);
    const guidEl = findChild(item, 'guid');
    const guidText = guidEl?.text.trim() || null;
    const guidIsPermaLink = guidEl ? guidEl.attrs.ispermalink?.toLowerCase() !== 'false' : false;

    const url =
      canonicalizeUrl(linkEl?.text.trim(), linkEl?.xmlBase ?? itemBase) ??
      pickAtomLink(item, itemBase) ??
      (guidText && (guidIsPermaLink || /^https?:/i.test(guidText)) ? canonicalizeUrl(guidText, itemBase) : null);

    const encodedHtml = rawContentValue(findChild(item, 'content:encoded'));
    const descRaw = rawContentValue(findChild(item, 'description'));
    const summaryText =
      (descRaw ? stripHtmlToText(descRaw) : null) ||
      (encodedHtml ? stripHtmlToText(encodedHtml) : null);

    const title = textValue(findChild(item, 'title')) ?? truncate(summaryText)?.slice(0, 120) ?? null;
    if (!url && !title) continue;
    const finalUrl = url ?? siteUrl ?? '';
    if (!finalUrl) continue;

    const pubDateRaw =
      findChild(item, 'pubdate')?.text ??
      findChild(item, 'dc:date')?.text ??
      findChild(item, 'published')?.text ??
      findChild(item, 'updated')?.text;

    const externalId = guidText ?? finalUrl ?? hashId(title, pubDateRaw ?? '');
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const mediaGroup = findChild(item, 'media:group');
    const enclosure = findChild(item, 'enclosure');
    const enclosureImage =
      enclosure?.attrs.url && (enclosure.attrs.type ?? '').toLowerCase().startsWith('image/')
        ? absolutize(enclosure.attrs.url, enclosure.xmlBase ?? itemBase)
        : null;
    const itunesItemImg = absolutize(findChild(item, 'itunes:image')?.attrs.href, itemBase);

    const thumbnail =
      mediaThumbnailFrom(item, itemBase) ??
      mediaThumbnailFrom(mediaGroup, itemBase) ??
      enclosureImage ??
      itunesItemImg ??
      (encodedHtml ? absolutize(extractFirstImageUrl(encodedHtml), finalUrl || itemBase) : null) ??
      (descRaw ? absolutize(extractFirstImageUrl(descRaw), finalUrl || itemBase) : null);

    const author =
      textValue(findChild(item, 'dc:creator')) ??
      textValue(findChild(item, 'creator')) ??
      textValue(findChild(item, 'author'));

    items.push({
      externalId,
      title: title ?? finalUrl,
      url: finalUrl,
      thumbnailUrl: thumbnail,
      author,
      summary: truncate(summaryText),
      publishedAt: parseFeedDate(pubDateRaw),
      isShort: false,
    });
  }

  return {
    title: feedTitle,
    siteUrl,
    iconUrl,
    channelId: null,
    ttlMinutes,
    items,
  };
}

// ---------- Entry Point ----------

export async function parseFeedXml(raw: string, type: FeedType, feedUrl?: string): Promise<ParsedFeed> {
  if (!raw || !raw.trim()) {
    throw new AppError('not_a_feed', 422, 'Feed response was empty.');
  }

  if (type === 'rss' && looksLikeJsonFeed(raw)) {
    return parseJsonFeed(raw, feedUrl);
  }

  const root = parseXml(raw, feedUrl);

  if (root.localName === 'feed') {
    return parseAtomFeed(root, type, feedUrl);
  }
  if (root.localName === 'rss' || root.localName === 'rdf' || root.lowerName === 'rdf:rdf') {
    return parseRssOrRdfFeed(root, feedUrl);
  }

  throw new AppError('not_a_feed', 422, `Unsupported feed root element <${root.name}>.`);
}
