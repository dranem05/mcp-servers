import type { youtube_v3 } from "googleapis";
import { assertVideoId } from "./video-metadata.js";

export const LATENCY_PREFERENCES = ["normal", "low", "ultraLow"] as const;
export type LatencyPreference = (typeof LATENCY_PREFERENCES)[number];

// The API says latencyPreference can't be modified once a broadcast enters
// testing or goes live; only these lifecycle states accept the change.
const LATENCY_EDITABLE_STATES = ["created", "ready"];

export interface BroadcastsUpdateRequest {
  part: string[];
  requestBody: youtube_v3.Schema$LiveBroadcast;
}

// A broadcast shares its ID with the video it represents, so the same
// 11-character format applies.
export function assertBroadcastId(value: string): void {
  assertVideoId("broadcastId", value);
}

// Channel IDs are "UC" followed by 22 URL-safe base64 characters. A handle
// (@name) or a custom URL is not a channel ID and is rejected here.
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

export function assertChannelId(value: string): void {
  if (!CHANNEL_ID_RE.test(value)) {
    throw new Error(
      `channelId must be a YouTube channel ID (24 characters starting with "UC"), got: ${JSON.stringify(value)}. A handle such as @name is not a channel ID.`
    );
  }
}

export function assertLatencyPreference(value: string): asserts value is LatencyPreference {
  if (!(LATENCY_PREFERENCES as readonly string[]).includes(value)) {
    throw new Error(`latencyPreference must be one of ${LATENCY_PREFERENCES.join(", ")}, got: ${JSON.stringify(value)}`);
  }
}

// The deprecated enableLowLatency flag must agree with latencyPreference
// when both are sent: normal matches false, low matches true, and ultraLow
// requires the flag to be omitted.
function lowLatencyFlagFor(latency: LatencyPreference): boolean | undefined {
  if (latency === "normal") return false;
  if (latency === "low") return true;
  return undefined;
}

function captionsEnabled(cd: youtube_v3.Schema$LiveBroadcastContentDetails): boolean {
  if (cd.closedCaptionsType) return cd.closedCaptionsType !== "closedCaptionsDisabled";
  return cd.enableClosedCaptions === true;
}

/**
 * Builds a liveBroadcasts.update request that changes only
 * contentDetails.latencyPreference.
 *
 * The update requires monitorStream.enableMonitorStream (and
 * broadcastStreamDelayMs when the monitor stream is on), and omitting the
 * closed-caption settings turns captions off. So this copies contentDetails
 * exactly as liveBroadcasts.list returned it and overwrites only
 * latencyPreference, with two adjustments the API's own consistency rules
 * force:
 *  - the deprecated enableLowLatency flag, when present, is set to match
 *    the new latency (or removed for ultraLow), since a mismatch is
 *    rejected;
 *  - the deprecated enableClosedCaptions flag is dropped when
 *    closedCaptionsType is present, since closedCaptionsType carries the
 *    same setting and the API rejects the two when they disagree.
 *
 * `broadcast` must come from liveBroadcasts.list with at least the
 * contentDetails and status parts. Throws, without building anything, when
 * the broadcast is past the point where latency can change or when the
 * requested latency is incompatible with its current settings. Does not
 * mutate its input.
 */
export function buildLatencyUpdate(
  broadcast: youtube_v3.Schema$LiveBroadcast,
  latencyPreference: string
): BroadcastsUpdateRequest {
  assertLatencyPreference(latencyPreference);
  if (!broadcast.id) throw new Error("The broadcast resource has no id; refusing to build an update.");
  const cd = broadcast.contentDetails;
  if (!cd) {
    throw new Error(`liveBroadcasts.list returned no contentDetails for ${broadcast.id}; refusing to update without them to preserve.`);
  }
  if (!cd.monitorStream || typeof cd.monitorStream.enableMonitorStream !== "boolean") {
    throw new Error(
      `Broadcast ${broadcast.id} has no monitorStream.enableMonitorStream value to re-send, and the API requires it on every contentDetails update.`
    );
  }

  const lifeCycle = broadcast.status?.lifeCycleStatus;
  if (!lifeCycle || !LATENCY_EDITABLE_STATES.includes(lifeCycle)) {
    throw new Error(
      `Broadcast ${broadcast.id} is in lifecycle state ${lifeCycle ?? "unknown"}. YouTube only allows latencyPreference to change before testing or live starts (states: ${LATENCY_EDITABLE_STATES.join(", ")}).`
    );
  }

  if (latencyPreference !== "normal" && (cd.monitorStream.broadcastStreamDelayMs ?? 0) !== 0) {
    throw new Error(
      `Broadcast ${broadcast.id} has a ${cd.monitorStream.broadcastStreamDelayMs} ms stream delay; ${latencyPreference} latency requires the delay to be 0.`
    );
  }
  if (latencyPreference === "ultraLow" && captionsEnabled(cd)) {
    throw new Error(
      `Broadcast ${broadcast.id} has closed captions enabled (${cd.closedCaptionsType ?? "enableClosedCaptions"}); ultraLow latency does not support closed captions.`
    );
  }

  const contentDetails: youtube_v3.Schema$LiveBroadcastContentDetails = {
    ...cd,
    monitorStream: { ...cd.monitorStream },
    latencyPreference,
  };
  if ("enableLowLatency" in contentDetails) {
    const flag = lowLatencyFlagFor(latencyPreference);
    if (flag === undefined) delete contentDetails.enableLowLatency;
    else contentDetails.enableLowLatency = flag;
  }
  if (contentDetails.closedCaptionsType && "enableClosedCaptions" in contentDetails) {
    delete contentDetails.enableClosedCaptions;
  }

  return {
    part: ["contentDetails"],
    requestBody: { id: broadcast.id, contentDetails },
  };
}

/**
 * The live chat ID bound to a broadcast, for liveChatModerators and the
 * other chat methods. Throws when the broadcast has none (chat disabled, or
 * the broadcast has completed and its chat closed).
 */
export function liveChatIdOf(broadcast: youtube_v3.Schema$LiveBroadcast): string {
  const id = broadcast.snippet?.liveChatId;
  if (!id) {
    throw new Error(
      `Broadcast ${broadcast.id ?? "(unknown)"} has no live chat ID (lifecycle state: ${broadcast.status?.lifeCycleStatus ?? "unknown"}). Live chat may be disabled for it, or the broadcast may have completed and its chat closed.`
    );
  }
  return id;
}
