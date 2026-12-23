import type { youtube_v3 } from "googleapis";

// YouTube's documented cap on a video title, counted in characters.
export const MAX_TITLE_LENGTH = 100;

export const PRIVACY_STATUSES = ["public", "unlisted", "private"] as const;
export type PrivacyStatus = (typeof PRIVACY_STATUSES)[number];

// The metadata fields youtube_video_update_metadata can change. Every field
// is optional; at least one must be present.
export interface MetadataChanges {
  title?: string;
  privacyStatus?: PrivacyStatus;
  categoryId?: string;
  selfDeclaredMadeForKids?: boolean;
  recordingDate?: string;
}

export interface VideosUpdateRequest {
  part: string[];
  requestBody: youtube_v3.Schema$Video;
}

// YouTube video IDs are 11 characters from the URL-safe base64 alphabet.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function assertVideoId(name: string, value: string): void {
  if (!VIDEO_ID_RE.test(value)) {
    throw new Error(`${name} must be an 11-character YouTube video ID, got: ${JSON.stringify(value)}`);
  }
}

// recordingDetails.recordingDate input: either a bare date (YYYY-MM-DD) or
// an ISO 8601 date-time with an explicit timezone, the form the API
// documents (YYYY-MM-DDThh:mm:ss.sssZ). Seconds and fractional seconds are
// optional; a zone-less time is not accepted. Only the calendar date as
// written is used (see recordingDateForRequest), but the whole value must
// still be well-formed so a typo is caught rather than half-used.
const RECORDING_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2})))?$/;

// UTC offsets in use run from -12:00 to +14:00.
const MAX_OFFSET_HOURS = 14;

function isValidRecordingDate(value: string): boolean {
  const m = RECORDING_DATE_RE.exec(value);
  if (!m) return false;
  const [, y, mo, d, h = "0", mi = "0", s, offH = "0", offM = "0"] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12) return false;
  // Day 0 of the next month is the last day of this one.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  if (Number(h) > 23 || Number(mi) > 59 || (s !== undefined && Number(s) > 59)) return false;
  if (Number(offH) > MAX_OFFSET_HOURS || Number(offM) > 59) return false;
  return true;
}

/**
 * Rejects malformed input before any API call. Throws with an actionable
 * message; returns nothing on success.
 */
export function validateMetadataChanges(changes: MetadataChanges): void {
  const { title, privacyStatus, categoryId, selfDeclaredMadeForKids, recordingDate } = changes;

  if (
    title === undefined &&
    privacyStatus === undefined &&
    categoryId === undefined &&
    selfDeclaredMadeForKids === undefined &&
    recordingDate === undefined
  ) {
    throw new Error(
      "Pass at least one field to change: title, privacyStatus, categoryId, selfDeclaredMadeForKids, or recordingDate."
    );
  }

  if (title !== undefined) {
    if (title.trim().length === 0) throw new Error("title must not be empty or whitespace-only.");
    // Count code points, not UTF-16 units, so an emoji counts as one character.
    const length = [...title].length;
    if (length > MAX_TITLE_LENGTH) {
      throw new Error(`title is ${length} characters; YouTube allows at most ${MAX_TITLE_LENGTH}.`);
    }
    if (/[<>]/.test(title)) throw new Error("title must not contain '<' or '>' (YouTube rejects both).");
  }

  if (privacyStatus !== undefined && !PRIVACY_STATUSES.includes(privacyStatus)) {
    throw new Error(`privacyStatus must be one of ${PRIVACY_STATUSES.join(", ")}, got: ${JSON.stringify(privacyStatus)}`);
  }

  if (categoryId !== undefined && !/^\d+$/.test(categoryId)) {
    throw new Error(`categoryId must be a numeric YouTube video category ID (e.g. "22"), got: ${JSON.stringify(categoryId)}`);
  }

  if (selfDeclaredMadeForKids !== undefined && typeof selfDeclaredMadeForKids !== "boolean") {
    throw new Error("selfDeclaredMadeForKids must be true or false.");
  }

  if (recordingDate !== undefined && !isValidRecordingDate(recordingDate)) {
    throw new Error(
      `recordingDate must be a date (2026-01-31) or an ISO 8601 date-time with a timezone (2026-01-31T00:00:00.000Z), got: ${JSON.stringify(recordingDate)}`
    );
  }
}

/**
 * The recordingDate value to send: the calendar date exactly as written,
 * at midnight UTC. YouTube stores the date only, and converting a
 * date-time with an offset to UTC first could move it to the neighboring
 * day (2026-01-31T21:00:00-05:00 is 2026-02-01 in UTC), so the time and
 * offset are dropped here instead. Expects input that passed validation.
 */
export function recordingDateForRequest(recordingDate: string): string {
  return `${recordingDate.slice(0, 10)}T00:00:00Z`;
}

// status fields the API documents as output-only. They are computed by
// YouTube, so they are left out of the request rather than echoed back;
// madeForKids in particular is derived from selfDeclaredMadeForKids, and
// sending a stale copy next to a changed selfDeclaredMadeForKids would
// contradict it.
const STATUS_OUTPUT_ONLY = ["uploadStatus", "failureReason", "rejectionReason", "madeForKids"] as const;

function writableStatus(status: youtube_v3.Schema$VideoStatus): youtube_v3.Schema$VideoStatus {
  const out: Record<string, unknown> = { ...status };
  for (const key of STATUS_OUTPUT_ONLY) delete out[key];
  return out as youtube_v3.Schema$VideoStatus;
}

/**
 * Builds a videos.update request that changes only the fields in `changes`.
 *
 * videos.update replaces every part named in `part` whole: an omitted
 * property is cleared or reset to its default (description and tags are
 * wiped, embeddable and publicStatsViewable fall back to false, license to
 * "youtube", defaultAudioLanguage to "en-US"). So for each part a change
 * lives in, this copies that part exactly as videos.list returned it and
 * overwrites only the changed field. Parts with no change are not sent, so
 * the API leaves them alone.
 *
 * `video` must come from videos.list with at least the snippet, status and
 * recordingDetails parts. Throws, without building anything, when a needed
 * part is missing or when the change would conflict with a scheduled
 * publish time. Does not mutate its input.
 */
export function buildMetadataUpdate(video: youtube_v3.Schema$Video, changes: MetadataChanges): VideosUpdateRequest {
  validateMetadataChanges(changes);
  if (!video.id) throw new Error("The video resource has no id; refusing to build an update.");

  const part: string[] = [];
  const requestBody: youtube_v3.Schema$Video = { id: video.id };

  if (changes.title !== undefined || changes.categoryId !== undefined) {
    if (!video.snippet) {
      throw new Error(`videos.list returned no snippet for ${video.id}; refusing to update without a snippet to preserve.`);
    }
    const snippet: youtube_v3.Schema$VideoSnippet = { ...video.snippet };
    if (changes.title !== undefined) snippet.title = changes.title;
    if (changes.categoryId !== undefined) snippet.categoryId = changes.categoryId;
    part.push("snippet");
    requestBody.snippet = snippet;
  }

  if (changes.privacyStatus !== undefined || changes.selfDeclaredMadeForKids !== undefined) {
    if (!video.status) {
      throw new Error(`videos.list returned no status for ${video.id}; refusing to update without a status to preserve.`);
    }
    // A scheduled publish time is only valid on a private video. Moving a
    // scheduled video to public or unlisted would have to drop the schedule,
    // which is a second change the caller did not ask for.
    if (
      video.status.publishAt &&
      changes.privacyStatus !== undefined &&
      changes.privacyStatus !== "private"
    ) {
      throw new Error(
        `Video ${video.id} is scheduled to publish at ${video.status.publishAt}. Setting privacyStatus to ${changes.privacyStatus} would cancel that schedule; clear it first with youtube_video_set_publish_time.`
      );
    }
    const status = writableStatus(video.status);
    if (changes.privacyStatus !== undefined) status.privacyStatus = changes.privacyStatus;
    if (changes.selfDeclaredMadeForKids !== undefined) status.selfDeclaredMadeForKids = changes.selfDeclaredMadeForKids;
    part.push("status");
    requestBody.status = status;
  }

  if (changes.recordingDate !== undefined) {
    // recordingDetails is absent on videos that never had one set; an empty
    // starting point is then the faithful copy. The deprecated location
    // fields are not re-sent: YouTube clears them on any update that sends
    // recordingDetails, and echoing a deprecated field risks rejection.
    const recordingDetails: youtube_v3.Schema$VideoRecordingDetails = { ...(video.recordingDetails ?? {}) };
    delete recordingDetails.location;
    delete recordingDetails.locationDescription;
    recordingDetails.recordingDate = recordingDateForRequest(changes.recordingDate);
    part.push("recordingDetails");
    requestBody.recordingDetails = recordingDetails;
  }

  return { part, requestBody };
}

// Fields videos.update resets to a default, rather than leaving alone, when
// a sent part omits them. Keyed by part; values are the default YouTube
// applies.
const RESET_ON_OMIT: Record<string, Record<string, unknown>> = {
  snippet: { defaultAudioLanguage: "en-US" },
  status: { embeddable: false, publicStatsViewable: false, license: "youtube" },
};

/**
 * Names each field that `request` omits from a part it sends and that
 * videos.update will therefore reset to a default. The read-modify-write
 * re-sends every field the read returned, so a field is only missing here
 * when the read lacked it; the reset may then change the video, and the
 * caller should know. Returns an empty array when nothing will be reset.
 */
export function omittedFieldResetWarnings(request: VideosUpdateRequest): string[] {
  const warnings: string[] = [];
  for (const part of request.part) {
    const defaults = RESET_ON_OMIT[part];
    if (!defaults) continue;
    const sent = (request.requestBody as Record<string, Record<string, unknown> | undefined>)[part] ?? {};
    for (const [field, value] of Object.entries(defaults)) {
      if (sent[field] === undefined || sent[field] === null) {
        warnings.push(
          `${part}.${field} was not returned by videos.list, so it is omitted from this update and YouTube will reset it to ${JSON.stringify(value)}.`
        );
      }
    }
  }
  return warnings;
}

/**
 * The read-back view of a video used to verify writes: identifying fields,
 * the settable metadata, and live-stream state. The description is
 * summarized by length rather than returned in full.
 */
export function summarizeVideo(video: youtube_v3.Schema$Video): Record<string, unknown> {
  const s = video.snippet ?? {};
  const st = video.status ?? {};
  const live = video.liveStreamingDetails;
  return {
    videoId: video.id,
    channelId: s.channelId,
    title: s.title,
    descriptionLength: s.description === undefined || s.description === null ? undefined : [...s.description].length,
    categoryId: s.categoryId,
    tagCount: s.tags?.length ?? 0,
    defaultLanguage: s.defaultLanguage,
    defaultAudioLanguage: s.defaultAudioLanguage,
    liveBroadcastContent: s.liveBroadcastContent,
    publishedAt: s.publishedAt,
    privacyStatus: st.privacyStatus,
    publishAt: st.publishAt,
    uploadStatus: st.uploadStatus,
    license: st.license,
    embeddable: st.embeddable,
    publicStatsViewable: st.publicStatsViewable,
    selfDeclaredMadeForKids: st.selfDeclaredMadeForKids,
    madeForKids: st.madeForKids,
    recordingDate: video.recordingDetails?.recordingDate,
    duration: video.contentDetails?.duration,
    ...(live
      ? {
          liveStreamingDetails: {
            scheduledStartTime: live.scheduledStartTime,
            scheduledEndTime: live.scheduledEndTime,
            actualStartTime: live.actualStartTime,
            actualEndTime: live.actualEndTime,
            activeLiveChatId: live.activeLiveChatId,
          },
        }
      : {}),
  };
}

/**
 * Builds a videos.update request that sets or clears a video's scheduled
 * publish time, re-sending every other writable status field unchanged
 * (videos.update replaces the status part whole). `publishAt` is the UTC
 * time to send, or null to clear the schedule: the API keeps an existing
 * publishAt when the field is merely left out, so clearing must send null.
 * A schedule applies only to a private video, which YouTube makes public
 * at publishAt; a video that is not private is refused. `video` must come
 * from videos.list with the status part. Does not mutate its input.
 */
export function buildPublishTimeUpdate(video: youtube_v3.Schema$Video, publishAt: string | null): VideosUpdateRequest {
  if (!video.id) throw new Error("The video resource has no id; refusing to build an update.");
  if (!video.status) {
    throw new Error(`videos.list returned no status for ${video.id}; refusing to update without a status to preserve.`);
  }
  if (video.status.privacyStatus !== "private") {
    throw new Error(
      `Video ${video.id} is ${video.status.privacyStatus}. A publish time applies only to a private video, which YouTube makes public at that time` +
        (publishAt === null ? ", so there is no schedule to clear." : "; set privacyStatus to private first with youtube_video_update_metadata.") +
        " Nothing was changed."
    );
  }
  const status = writableStatus(video.status);
  status.publishAt = publishAt;
  return { part: ["status"], requestBody: { id: video.id, status } };
}
