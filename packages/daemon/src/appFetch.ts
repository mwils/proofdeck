import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { AppFetchRequestSchema, type AppFetchRequest, type AppFetchResponse } from '@proofdeck/shared';

export interface AppFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Stands in for DNS in tests. */
  lookup?: typeof dnsLookup;
  /** Which addresses to refuse. Default isRefusedAddress; tests loosen it to reach a local server. */
  refuse?: (address: string) => boolean;
}

/** A request the proxy will not make; the message is shown to the app. */
export class FetchRefusedError extends Error {}

/** Headers that belong to one connection, or that the proxy sets itself. */
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection']);

/**
 * Addresses an app may not reach through the daemon: this machine (where the
 * daemon itself listens, so an app could otherwise call it as the person
 * instead of as itself), the unspecified address, and link-local (where cloud
 * metadata services live). Private LAN ranges stay reachable: internal tools
 * are a reason to have the proxy at all.
 */
export function isRefusedAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1];
  if (mapped) return isRefusedAddress(mapped);
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  if (isIP(ip) === 6) return ip === '::1' || ip === '::' || /^fe[89ab]/.test(ip);
  return false;
}

function guardedLookup(lookup: typeof dnsLookup, refuse: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, '', 4);
      const refused = addresses.find((entry) => refuse(entry.address));
      if (refused || addresses.length === 0) {
        return callback(new FetchRefusedError(`${hostname} resolves to ${refused?.address ?? 'nothing'}, which apps may not reach`), '', 4);
      }
      if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/**
 * Make one request for an app and return the whole response. Redirects are
 * followed, each one checked like the first request.
 */
export async function appFetch(input: AppFetchRequest, options: AppFetchOptions = {}): Promise<AppFetchResponse> {
  const { timeoutMs = 30_000, maxBytes = 5 * 1024 * 1024, maxRedirects = 5, lookup = dnsLookup, refuse = isRefusedAddress } = options;
  const parsed = AppFetchRequestSchema.parse(input);
  const { headers } = parsed;
  let { url, method, body } = parsed;

  for (let hop = 0; ; hop++) {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new FetchRefusedError(`Only http and https URLs can be fetched, not ${target.protocol}`);
    if (isIP(target.hostname.replace(/^\[|\]$/g, '')) && refuse(target.hostname)) throw new FetchRefusedError(`${target.hostname} is an address apps may not reach`);

    const response = await send(target, { method, headers, body }, { timeoutMs, maxBytes, lookup: guardedLookup(lookup, refuse) });
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location && hop < maxRedirects) {
      url = new URL(location, target).toString();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    return { url: target.toString(), status: response.status, statusText: response.statusText, headers: response.headers, bodyBase64: response.body.toString('base64') };
  }
}

interface Sent {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
}

function send(
  target: URL,
  { method, headers, body }: { method: string; headers: Record<string, string>; body: string | undefined },
  { timeoutMs, maxBytes, lookup }: { timeoutMs: number; maxBytes: number; lookup: LookupFunction },
): Promise<Sent> {
  const outgoing = Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name.toLowerCase())));
  const payload = body === undefined ? undefined : Buffer.from(body, 'utf8');
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const requestOptions: RequestOptions = {
    method,
    headers: { ...outgoing, ...(payload ? { 'content-length': String(payload.length) } : {}) },
    lookup,
    timeout: timeoutMs,
  };

  return new Promise((resolve, reject) => {
    // Settles once: a limit hit part-way through a response must not also resolve it, or surface twice.
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
      req.destroy();
    };
    const req = request(target, requestOptions, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) return fail(new FetchRefusedError(`The response is larger than ${maxBytes} bytes`));
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers: Object.fromEntries(
            Object.entries(res.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]])),
          ),
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', fail);
    });
    req.on('timeout', () => fail(new FetchRefusedError(`No response within ${timeoutMs / 1000} seconds`)));
    req.on('error', fail);
    req.end(payload);
  });
}
