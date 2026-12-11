// Test support: a fake fetch that records every request and answers from a
// route table keyed by URL path.
import { FetchLike } from "./graph.js";

export interface RecordedCall {
  method: string;
  redirect: string;
  hasSignal: boolean;
  url: URL;
}

export type Route = (url: URL) => { status?: number; body: unknown } | undefined;

export function fakeFetch(route: Route): { fetch: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({ method: init.method, redirect: init.redirect, hasSignal: init.signal instanceof AbortSignal, url });
    const res = route(url) ?? { status: 404, body: { error: { message: `no fake route for ${url.pathname}`, code: 803 } } };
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
