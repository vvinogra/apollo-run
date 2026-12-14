/**
 * The parts of HAR 1.2 (http://www.softwareishard.com/blog/har-12-spec/) that
 * redaction and the summary touch. Every object keeps unknown fields
 * (mitmproxy adds a few), and redaction scrubs those too.
 */
export interface HarNameValue { name: string; value: string; comment?: string; [k: string]: unknown }
export interface HarCookie extends HarNameValue { path?: string; domain?: string; expires?: string; httpOnly?: boolean; secure?: boolean }

export interface HarPostData {
  mimeType?: string;
  text?: string;
  params?: Array<{ name: string; value?: string; fileName?: string; contentType?: string; comment?: string; [k: string]: unknown }>;
  comment?: string;
  [k: string]: unknown;
}

export interface HarContent {
  size?: number;
  compression?: number;
  mimeType?: string;
  text?: string;
  encoding?: string;
  comment?: string;
  [k: string]: unknown;
}

export interface HarRequest {
  method: string;
  url: string;
  httpVersion?: string;
  cookies?: HarCookie[];
  headers?: HarNameValue[];
  queryString?: HarNameValue[];
  postData?: HarPostData;
  headersSize?: number;
  bodySize?: number;
  comment?: string;
  [k: string]: unknown;
}

export interface HarResponse {
  status: number;
  statusText?: string;
  httpVersion?: string;
  cookies?: HarCookie[];
  headers?: HarNameValue[];
  content?: HarContent;
  redirectURL?: string;
  headersSize?: number;
  bodySize?: number;
  comment?: string;
  [k: string]: unknown;
}

export interface HarEntry {
  startedDateTime?: string;
  /** Total elapsed time of the request in milliseconds. */
  time?: number;
  request: HarRequest;
  response: HarResponse;
  timings?: Record<string, unknown>;
  comment?: string;
  [k: string]: unknown;
}

export interface Har {
  log: {
    version?: string;
    creator?: { name: string; version: string; [k: string]: unknown };
    pages?: Array<Record<string, unknown>>;
    entries: HarEntry[];
    comment?: string;
    [k: string]: unknown;
  };
}

export function assertHar(value: unknown): asserts value is Har {
  const log = (value as { log?: { entries?: unknown } } | null)?.log;
  if (!log || typeof log !== 'object' || !Array.isArray(log.entries)) throw new TypeError('not a HAR: expected { log: { entries: [] } }');
}
