// Test support: a fake fetch that records every request (method, URL and,
// for a POST, its headers and body) and answers from a route table. A text
// body is also decoded as a form; a binary (upload) body is kept as bytes.
import { FetchLike } from "./graph.js";

export interface RecordedCall {
  method: string;
  redirect: string;
  hasSignal: boolean;
  url: URL;
  headers?: Record<string, string>;
  // The raw request body, and the same body decoded as a form.
  body?: string;
  form?: URLSearchParams;
  bytes?: Uint8Array;
  // The request's abort signal, so a route can watch for a cancel.
  signal?: AbortSignal;
}

// A route may answer asynchronously, to let a test act while a request is
// in flight, and may throw to simulate a network error or timeout.
type Answer = { status?: number; body: unknown } | undefined;
export type Route = (url: URL, call: RecordedCall) => Answer | Promise<Answer>;

export function fakeFetch(route: Route): { fetch: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const call: RecordedCall = {
      method: init.method,
      redirect: init.redirect,
      hasSignal: init.signal instanceof AbortSignal,
      url,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(typeof init.body === "string" ? { body: init.body, form: new URLSearchParams(init.body) } : {}),
      ...(init.body instanceof Uint8Array ? { bytes: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    };
    calls.push(call);
    const res = (await route(url, call)) ?? { status: 404, body: { error: { message: `no fake route for ${url.pathname}`, code: 803 } } };
    const status = res.status ?? 200;
    const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { fetch, calls };
}

export const FAKE_TOKEN = "EAAfaketoken000000000000000000000000000000000000";
export const FAKE_TOKEN_2 = "EAAfaketokensecond1111111111111111111111111111111";
export const FAKE_USER_ID = "17841400000000001";
export const FAKE_USERNAME = "example_account";
export const FAKE_USER_ID_2 = "17841400000000002";
export const FAKE_USERNAME_2 = "example_second";
