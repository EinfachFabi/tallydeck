import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline, type Readable, type Transform } from 'node:stream';
import { AppError, errorMessage } from './errors.ts';
import { config } from './config.ts';

export interface FetchResult {
  text: string;
  finalUrl: string;
  contentType: string;
}

/** Injectable simple text fetcher (kept backwards-compatible for tests and resolvers). */
export type FetchText = (url: string) => Promise<FetchResult>;

export interface FetchResourceOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  etag?: string | null;
  lastModified?: string | null;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Explicitly allow private/loopback IPs (local tests, or feeds when ALLOW_PRIVATE_FEEDS is enabled). */
  allowPrivateNetwork?: boolean;
  /** Optional custom DNS resolver (for deterministic SSRF tests). */
  dnsLookupFn?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

export interface FetchResourceResult {
  status: number;
  notModified: boolean;
  text: string;
  finalUrl: string;
  contentType: string;
  etag: string | null;
  lastModified: string | null;
  cacheMaxAgeSec: number | null;
  retryAfterMs: number | null;
  /** Populated when the request followed one or more 301/308 permanent redirects. */
  permanentRedirectUrl: string | null;
  headers: Record<string, string>;
  bytesIn: number;
  durationMs: number;
}

export type FetchResource = (url: string, options?: FetchResourceOptions) => Promise<FetchResourceResult>;

export class HttpFetchError extends AppError {
  httpStatus: number | null;
  retryAfterMs: number | null;
  bytesIn: number;
  durationMs: number;
  isGone: boolean;
  isRateLimited: boolean;

  constructor(
    code: string,
    status: number,
    message: string,
    meta: {
      httpStatus?: number | null;
      retryAfterMs?: number | null;
      bytesIn?: number;
      durationMs?: number;
    } = {},
  ) {
    super(code, status, message);
    this.httpStatus = meta.httpStatus ?? null;
    this.retryAfterMs = meta.retryAfterMs ?? null;
    this.bytesIn = meta.bytesIn ?? 0;
    this.durationMs = meta.durationMs ?? 0;
    this.isGone = this.httpStatus === 410;
    this.isRateLimited = this.httpStatus === 429;
  }
}

export const USER_AGENT = `TallyDeck/${config.appVersion} (+https://github.com/${config.updateRepo})`;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_REDIRECTS = 5;

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 16,
  maxFreeSockets: 6,
  keepAliveMsecs: 15_000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 16,
  maxFreeSockets: 6,
  keepAliveMsecs: 15_000,
});

function isYouTubeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
}

// ---------- SSRF / IP Address Validation ----------

function parseIpv4Int(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value * 256) + n;
  }
  return value >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const n = parseIpv4Int(ip);
  if (n === null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0].toLowerCase();
  const doubleColon = withoutZone.indexOf('::');
  if (doubleColon !== -1 && withoutZone.indexOf('::', doubleColon + 2) !== -1) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.includes('.') && i === parts.length - 1) {
        const v4 = parseIpv4Int(p);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
        out.push(Number.parseInt(p, 16));
      }
    }
    return out;
  };

  if (doubleColon !== -1) {
    const left = parseSegment(withoutZone.slice(0, doubleColon));
    const right = parseSegment(withoutZone.slice(doubleColon + 2));
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const full = parseSegment(withoutZone);
  return full && full.length === 8 ? full : null;
}

function isPrivateIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;
  // :: (unspecified) and ::1 (loopback)
  const isAllZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
  if (isAllZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // fc00::/7 (Unique Local Address)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (Documentation)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

  return false;
}

/** Returns true when an IPv4 or IPv6 literal falls inside a private, loopback, link-local, or reserved range. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const kind = net.isIP(cleaned);
  if (kind === 4) return isPrivateIpv4(cleaned);
  if (kind === 6) return isPrivateIpv6(cleaned);
  return true;
}

async function resolveAndValidateHost(
  hostname: string,
  allowPrivateNetwork: boolean,
  dnsLookupFn?: (host: string) => Promise<{ address: string; family: number }[]>,
): Promise<{ address: string; family: number }> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(bare);
  if (literalFamily !== 0) {
    if (!allowPrivateNetwork && isPrivateOrReservedIp(bare)) {
      throw new HttpFetchError('ssrf_blocked', 403, `Blocked request to private or reserved IP address (${bare}).`);
    }
    return { address: bare, family: literalFamily };
  }

  const lower = bare.toLowerCase();
  if (!allowPrivateNetwork && (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local'))) {
    throw new HttpFetchError('ssrf_blocked', 403, `Blocked request to local hostname (${bare}).`);
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = dnsLookupFn
      ? await dnsLookupFn(bare)
      : await dnsLookup(bare, { all: true, verbatim: true });
  } catch (err) {
    throw new HttpFetchError('fetch_failed', 502, `DNS lookup failed for ${bare}: ${errorMessage(err)}`);
  }

  if (!addresses || addresses.length === 0) {
    throw new HttpFetchError('fetch_failed', 502, `Could not resolve hostname ${bare}`);
  }

  if (!allowPrivateNetwork) {
    for (const entry of addresses) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new HttpFetchError(
          'ssrf_blocked',
          403,
          `Blocked request: ${bare} resolved to private/reserved address (${entry.address}).`,
        );
      }
    }
  }

  return addresses[0];
}

// ---------- RFC 9110 Header Parsers ----------

/** Parses Retry-After header (either integer delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(secs * 1000, 24 * 60 * 60 * 1000) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - now;
    return delta > 0 ? Math.min(delta, 24 * 60 * 60 * 1000) : 0;
  }
  return null;
}

/** Parses Cache-Control max-age directive in seconds. */
export function parseCacheControlMaxAge(header: string | null | undefined): number | null {
  if (!header) return null;
  const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(header);
  if (!match) return null;
  const secs = Number.parseInt(match[1], 10);
  return Number.isFinite(secs) && secs > 0 ? secs : null;
}

// ---------- Charset Detection & Decoding (WHATWG / XML / HTTP) ----------

function normalizeCharsetLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').toLowerCase();
  if (!cleaned) return null;
  if (cleaned === 'utf8') return 'utf-8';
  if (cleaned === 'latin1' || cleaned === 'latin-1' || cleaned === 'iso8859-1' || cleaned === 'iso_8859-1') {
    return 'windows-1252'; // WHATWG Encoding Standard maps ISO-8859-1 -> windows-1252
  }
  return cleaned;
}

/** Detects character encoding from BOM, HTTP Content-Type, XML prolog, or HTML meta tag and decodes cleanly. */
export function decodeBody(buffer: Buffer, contentType: string): string {
  if (buffer.length === 0) return '';

  // 1. BOM takes highest precedence.
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buffer.subarray(3));
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buffer.subarray(2));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buffer.subarray(2));
  }

  // 2. HTTP Content-Type charset parameter.
  const headerCharset = normalizeCharsetLabel(/charset\s*=\s*("[^"]+"|'[^']+'|[^;\s]+)/i.exec(contentType)?.[1]);

  // 3. XML prolog <?xml version="1.0" encoding="..."?> (ASCII-compatible prefix scan).
  const headAscii = buffer.subarray(0, Math.min(buffer.length, 2048)).toString('latin1');
  const xmlCharset = normalizeCharsetLabel(
    /<\?xml[^>]+encoding\s*=\s*["']([^"']+)["']/i.exec(headAscii.slice(0, 256))?.[1],
  );

  // 4. HTML <meta charset="..."> or <meta http-equiv="content-type" content="...charset=...">
  const htmlCharset = normalizeCharsetLabel(
    /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(headAscii)?.[1],
  );

  const candidates = [xmlCharset, headerCharset, htmlCharset, 'utf-8'].filter((c): c is string => Boolean(c));
  // Note: for XML, XML prolog is authoritative over generic text/xml ISO-8859-1 defaults; if header explicitly
  // specifies a non-utf8 charset and there is no XML prolog, header wins.
  const ordered = xmlCharset
    ? [xmlCharset, ...(headerCharset ? [headerCharset] : []), 'utf-8']
    : candidates;

  for (const label of ordered) {
    try {
      return new TextDecoder(label).decode(buffer);
    } catch {
      /* unsupported label, try next candidate */
    }
  }
  return new TextDecoder('utf-8').decode(buffer);
}

// ---------- Single-hop Streaming Request with DNS Pinning ----------

interface SingleHopResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  bytesIn: number;
}

function singleHopRequest(
  parsedUrl: URL,
  pinned: { address: string; family: number },
  options: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxBytes: number;
  },
): Promise<SingleHopResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;
    let bytesIn = 0;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: options.method,
        headers: options.headers,
        agent: isHttps ? httpsAgent : httpAgent,
        servername: isHttps && net.isIP(parsedUrl.hostname) === 0 ? parsedUrl.hostname : undefined,
        // Pin DNS resolution to the already-validated IP to eliminate DNS rebinding TOCTOU.
        lookup: (_host, lookupOpts, cb) => {
          if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
        }

        // Redirects, 204, 304 have no body we need to download.
        if (status === 304 || status === 204 || (status >= 300 && status < 400 && headers.location)) {
          res.resume();
          if (!settled) {
            settled = true;
            resolve({ status, headers, body: Buffer.alloc(0), bytesIn: 0 });
          }
          return;
        }

        // Early abort if Content-Length already advertises > maxBytes.
        const advertisedLen = Number(headers['content-length']);
        if (Number.isFinite(advertisedLen) && advertisedLen > options.maxBytes) {
          res.destroy();
          req.destroy();
          fail(new HttpFetchError('fetch_failed', 502, `Response from ${parsedUrl.toString()} is too large`, { httpStatus: status }));
          return;
        }

        let stream: Readable = res;
        const encoding = (headers['content-encoding'] ?? '').toLowerCase().trim();
        res.on('data', (chunk: Buffer) => {
          bytesIn += chunk.length;
          if (bytesIn > options.maxBytes) {
            res.destroy();
            req.destroy();
            fail(
              new HttpFetchError('fetch_failed', 502, `Response from ${parsedUrl.toString()} is too large`, {
                httpStatus: status,
                bytesIn,
              }),
            );
          }
        });

        let decompressor: Transform | null = null;
        if (encoding === 'br') decompressor = zlib.createBrotliDecompress();
        else if (encoding === 'gzip' || encoding === 'x-gzip') decompressor = zlib.createGunzip();
        else if (encoding === 'deflate') decompressor = zlib.createInflate();
        if (decompressor) {
          // pipeline() (unlike pipe()) forwards a dropped connection to the decompressor, whose
          // 'error' handler below then settles the promise instead of leaving it pending forever.
          stream = pipeline(res, decompressor, () => {});
        }

        const chunks: Buffer[] = [];
        let decodedBytes = 0;

        stream.on('data', (chunk: Buffer) => {
          decodedBytes += chunk.length;
          if (decodedBytes > options.maxBytes) {
            stream.destroy();
            res.destroy();
            req.destroy();
            fail(
              new HttpFetchError('fetch_failed', 502, `Response from ${parsedUrl.toString()} is too large`, {
                httpStatus: status,
                bytesIn,
              }),
            );
            return;
          }
          chunks.push(chunk);
        });

        stream.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status, headers, body: Buffer.concat(chunks), bytesIn });
        });

        stream.on('error', (err) => {
          res.destroy();
          req.destroy();
          fail(
            new HttpFetchError('fetch_failed', 502, `Stream error from ${parsedUrl.toString()}: ${errorMessage(err)}`, {
              httpStatus: status,
              bytesIn,
            }),
          );
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    timer.unref?.();

    const clear = () => clearTimeout(timer);

    req.on('error', (err) => {
      clear();
      fail(new HttpFetchError('fetch_failed', 502, `Could not reach ${parsedUrl.toString()}: ${errorMessage(err)}`));
    });
    req.on('close', clear);

    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// ---------- Public RFC 9110 Fetch Engine ----------

export const defaultFetchResource: FetchResource = async (rawUrl, options = {}) => {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowPrivateNetwork = options.allowPrivateNetwork ?? false;
  const method = options.method ?? 'GET';

  let currentUrl: URL;
  try {
    currentUrl = new URL(rawUrl);
  } catch {
    throw new HttpFetchError('invalid_url', 400, `Invalid URL: ${rawUrl}`);
  }

  let permanentRedirectUrl: string | null = null;
  let allRedirectsPermanent = true;
  const visited = new Set<string>();
  let totalBytesIn = 0;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new HttpFetchError('invalid_url', 400, `Unsupported URL protocol: ${currentUrl.protocol}`);
    }

    const urlStr = currentUrl.toString();
    if (visited.has(urlStr)) {
      throw new HttpFetchError('fetch_failed', 502, `Redirect loop detected at ${urlStr}`, {
        durationMs: Date.now() - startedAt,
      });
    }
    visited.add(urlStr);

    const pinned = await resolveAndValidateHost(currentUrl.hostname, allowPrivateNetwork, options.dnsLookupFn);

    const reqHeaders: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept:
        'application/feed+json, application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
      'Accept-Encoding': 'br, gzip, deflate',
      'Accept-Language': 'en-US,en;q=0.9',
      ...options.headers,
    };

    if (method === 'GET' && options.etag) {
      reqHeaders['If-None-Match'] = options.etag;
    }
    if (method === 'GET' && options.lastModified) {
      reqHeaders['If-Modified-Since'] = options.lastModified;
    }
    // Skip the EU cookie-consent interstitial on YouTube pages.
    if (isYouTubeHost(currentUrl.hostname) && !reqHeaders.Cookie) {
      reqHeaders.Cookie = 'CONSENT=YES+cb; SOCS=CAI';
    }
    if (options.body !== undefined && !reqHeaders['Content-Length']) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }

    const res = await singleHopRequest(currentUrl, pinned, {
      method,
      headers: reqHeaders,
      body: options.body,
      timeoutMs,
      maxBytes,
    });
    totalBytesIn += res.bytesIn;

    // Handle 3xx redirects manually so every hop is SSRF-checked and 301/308 permanence is tracked.
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= maxRedirects) {
        throw new HttpFetchError('fetch_failed', 502, `Too many redirects while fetching ${rawUrl}`, {
          httpStatus: res.status,
          bytesIn: totalBytesIn,
          durationMs: Date.now() - startedAt,
        });
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(res.headers.location, currentUrl);
      } catch {
        throw new HttpFetchError('fetch_failed', 502, `Invalid redirect location from ${urlStr}`, {
          httpStatus: res.status,
          bytesIn: totalBytesIn,
          durationMs: Date.now() - startedAt,
        });
      }
      if (res.status === 301 || res.status === 308) {
        if (allRedirectsPermanent) {
          permanentRedirectUrl = nextUrl.toString();
        }
      } else {
        allRedirectsPermanent = false;
        permanentRedirectUrl = null;
      }
      currentUrl = nextUrl;
      continue;
    }

    const durationMs = Date.now() - startedAt;
    const etag = res.headers.etag?.trim() || null;
    const lastModified = res.headers['last-modified']?.trim() || null;
    const cacheMaxAgeSec = parseCacheControlMaxAge(res.headers['cache-control']);
    const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
    const contentType = res.headers['content-type'] ?? '';

    if (res.status === 304) {
      return {
        status: 304,
        notModified: true,
        text: '',
        finalUrl: urlStr,
        contentType,
        etag,
        lastModified,
        cacheMaxAgeSec,
        retryAfterMs,
        permanentRedirectUrl,
        headers: res.headers,
        bytesIn: totalBytesIn,
        durationMs,
      };
    }

    if (res.status < 200 || res.status >= 300) {
      const code = res.status === 410 ? 'feed_gone' : res.status === 429 ? 'rate_limited' : 'fetch_failed';
      throw new HttpFetchError(code, 502, `HTTP ${res.status} while fetching ${urlStr}`, {
        httpStatus: res.status,
        retryAfterMs,
        bytesIn: totalBytesIn,
        durationMs,
      });
    }

    const text = decodeBody(res.body, contentType);
    return {
      status: res.status,
      notModified: false,
      text,
      finalUrl: urlStr,
      contentType,
      etag,
      lastModified,
      cacheMaxAgeSec,
      retryAfterMs,
      permanentRedirectUrl,
      headers: res.headers,
      bytesIn: totalBytesIn,
      durationMs,
    };
  }

  throw new HttpFetchError('fetch_failed', 502, `Too many redirects while fetching ${rawUrl}`, {
    bytesIn: totalBytesIn,
    durationMs: Date.now() - startedAt,
  });
};

export const defaultFetchText: FetchText = async (url) => {
  const res = await defaultFetchResource(url);
  return {
    text: res.text,
    finalUrl: res.finalUrl,
    contentType: res.contentType,
  };
};
