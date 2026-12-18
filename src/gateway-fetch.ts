import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import type { GatewayReason } from './gateway.ts';

/**
 * The only way DI Channels reaches an organization's model gateway (AN14, contract 0.40.0; the same rules as DI
 * Definition's): the address comes from the suite's identity service, which an organization's admin set, so every
 * request is checked here, after DNS, not when the address was saved. https only (http only to a loopback name when
 * the installation allows private networks); every address a name resolves to must be public unless
 * DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE=1 (a company gateway is often internal); the connection goes to the address that was checked (no second lookup, so DNS rebinding finds nothing);
 * no redirects (a 3xx is an answer, never followed); a time limit and a size limit on the answer.
 */
type FetchReason = Extract<GatewayReason, 'not_https' | 'private_address' | 'unreachable' | 'timeout' | 'other'>;

export class GatewayFetchError extends Error {
  readonly reason: FetchReason;
  constructor(reason: FetchReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface GatewayFetchOptions {
  allowPrivate: boolean;
  timeoutMs: number;
  maxBytes: number;
  /** Tests: the resolver (default node:dns lookup with all addresses). */
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
}

/** Addresses a gateway may not have unless the installation allows private networks. */
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
] as const)
  PRIVATE.addSubnet(net, bits, 'ipv6');

/** Whether an address is private, loopback, link-local or otherwise not on the public internet (IPv4-mapped too). */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return PRIVATE.check(mapped, 'ipv4');
  const family = isIP(address);
  if (family === 4) return PRIVATE.check(address, 'ipv4');
  if (family === 6) return PRIVATE.check(address, 'ipv6');
  return true;
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const defaultResolve = (host: string) =>
  new Promise<{ address: string; family: number }[]>((resolve, reject) => dnsLookup(host, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses))));

const headersOf = (h: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  new Headers(h as ConstructorParameters<typeof Headers>[0]).forEach((v, k) => (out[k] = v));
  return out;
};

/** A fetch for the gateway with the rules above. Errors before an answer are GatewayFetchError with a fixed reason. */
export function gatewayFetch(opts: GatewayFetchOptions): typeof fetch {
  const resolve = opts.resolve ?? defaultResolve;
  return async (input, init = {}) => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req ? req.url : String(input));
    const loopbackName = LOOPBACK_NAMES.has(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackName && opts.allowPrivate)) throw new GatewayFetchError('not_https', 'the gateway address is not https');
    if (url.username || url.password) throw new GatewayFetchError('other', 'the gateway address carries credentials');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: { address: string; family: number }[];
    try {
      addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
    } catch {
      throw new GatewayFetchError('unreachable', 'the gateway name does not resolve');
    }
    if (!addresses.length) throw new GatewayFetchError('unreachable', 'the gateway name does not resolve');
    if (!opts.allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) throw new GatewayFetchError('private_address', 'the gateway address is in a private network');
    const pinned = addresses[0]!;
    const lookup: LookupFunction = (_name, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
      else callback(null, pinned.address, pinned.family);
    };
    const method = (init.method ?? req?.method ?? 'GET').toUpperCase();
    const headers = headersOf(init.headers ?? req?.headers);
    const rawBody = init.body ?? (req && method !== 'GET' ? await req.text() : undefined);
    if (rawBody !== undefined && rawBody !== null && typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) throw new GatewayFetchError('other', 'only a text or byte body is sent to the gateway');
    const body = rawBody === undefined || rawBody === null ? undefined : Buffer.from(rawBody as string | Uint8Array);
    if (body) headers['content-length'] = String(body.length);
    // The answer is read whole; asked plain, and a compressed one is unpacked within the same size limit.
    headers['accept-encoding'] = 'identity';
    const signals = [AbortSignal.timeout(opts.timeoutMs), ...(init.signal ? [init.signal] : [])];
    const signal = AbortSignal.any(signals);

    const answer = await new Promise<{ res: IncomingMessage; data: Buffer }>((resolveAnswer, reject) => {
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const r = send(url, { method, headers, lookup, signal, ...(url.protocol === 'https:' && { servername: isIP(host) ? undefined : host }) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            res.destroy();
            reject(new GatewayFetchError('other', `the gateway answered more than ${opts.maxBytes} bytes`));
          } else chunks.push(c);
        });
        res.on('end', () => resolveAnswer({ res, data: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      r.on('error', (e) => {
        if (signal.aborted) reject(init.signal?.aborted ? e : new GatewayFetchError('timeout', 'the gateway did not answer in time'));
        else reject(e instanceof GatewayFetchError ? e : new GatewayFetchError('unreachable', 'the gateway could not be reached'));
      });
      if (body) r.write(body);
      r.end();
    });
    const status = answer.res.statusCode ?? 502;
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(answer.res.headers)) if (v !== undefined) responseHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
    const encoding = (responseHeaders.get('content-encoding') ?? 'identity').toLowerCase();
    if (encoding !== 'identity') {
      const unpack = encoding === 'gzip' ? gunzipSync : encoding === 'deflate' ? inflateSync : encoding === 'br' ? brotliDecompressSync : undefined;
      if (!unpack) throw new GatewayFetchError('other', 'the gateway answered in an unknown encoding');
      try {
        answer.data = unpack(answer.data, { maxOutputLength: opts.maxBytes });
      } catch {
        throw new GatewayFetchError('other', `the gateway's answer could not be unpacked within ${opts.maxBytes} bytes`);
      }
      responseHeaders.delete('content-encoding');
      responseHeaders.delete('content-length');
    }
    const empty = status === 204 || status === 304 || method === 'HEAD';
    return new Response(empty ? null : new Uint8Array(answer.data), { status: status < 200 || status > 599 ? 502 : status, headers: responseHeaders });
  };
}
