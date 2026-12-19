/**
 * Central constants for the m0nitor worker agent.
 * All magic numbers live here with sensible defaults.
 * Concurrency defaults target the 1c/1GB SKU; runtime config
 * replaces them from cgroup/host detection when available.
 */

// --- Timeouts (ms) ---
export const DEFAULT_MONITOR_TIMEOUT_S = 30;
export const MAX_MONITOR_TIMEOUT_S = 300;
export const MIN_MONITOR_TIMEOUT_S = 1;
export const DNS_RESOLUTION_TIMEOUT_MS = 5000;
export const TLS_HANDSHAKE_TIMEOUT_MS = 10000;
export const CHECK_WATCHDOG_BUFFER_MS = 1000;

// --- HTTP ---
export const MAX_RESPONSE_BODY_LENGTH = 2 * 1024 * 1024;   // 2 MB inbound
export const MAX_REQUEST_BODY_LENGTH = 1024 * 1024;          // 1 MB outbound
export const MAX_HEADER_VALUE_LENGTH = 8192;
// The ceiling for response headers is not set here: Node applies it inside its
// parser, so it has to come from --max-http-header-size on the command line
// (see package.json and the Dockerfile). Its default of 16 KB is too low for
// the real web - a single Link header carrying preload hints can be ~29 KB -
// and going over it aborts the whole response with HPE_HEADER_OVERFLOW.
// Read the value in force at runtime from http.maxHeaderSize.
export const RESPONSE_BODY_PREVIEW_LENGTH = 1024;            // 1 KB preview
export const MAX_REDIRECTS = 5;
export const DEFAULT_HTTP_METHOD = 'GET';
export const DEFAULT_ACCEPTED_STATUS_CODES = [200, 201, 202, 203, 204];
export const DEFAULT_SSL_MIN_DAYS = 7;
export const DEFAULT_HTTP_MAX_SOCKETS = 6;
export const DEFAULT_HTTP_MAX_FREE_SOCKETS = 2;

// --- DNS ---
export const MAX_DNS_RECORDS = 10;
export const MAX_ERROR_MESSAGE_LENGTH = 512;

// --- Ping ---
export const PING_COUNT = 3;

// --- Concurrency (1c/1GB SKU defaults) ---
export const DEFAULT_CONCURRENCY_LIMIT = 16;
export const DEFAULT_NETWORK_CONCURRENCY = 13;
export const DEFAULT_DATABASE_CONCURRENCY = 2;
export const DEFAULT_DIAGNOSTIC_CONCURRENCY = 1;
export const MAX_CONCURRENCY_LIMIT = 64;

// --- Result Queue (1c/1GB SKU defaults) ---
export const REPORT_CONTRACT = 4;
export const RESULT_QUEUE_MAX_SIZE = 500;
export const RESULT_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
export const RESULT_QUEUE_RETRY_INTERVAL_MS = 15000; // 15 seconds
export const RESULT_QUEUE_RETRY_MAX_INTERVAL_MS = 5 * 60 * 1000;
// The console rejects reports older than two minutes, so backoff must stay well below that.
export const RESULT_QUEUE_BACKOFF_CEILING_MS = 60 * 1000;
export const RESULT_QUEUE_MAX_RETRIES = 5;
// Max results per batched report request. Larger chunks are split so a single
// request stays well under the API's server-side cap.
export const MAX_REPORT_BATCH_SIZE = 50;
export const MAX_REPORT_BATCH_BYTES = 512 * 1024;

// --- Report coalescing ---
// Longest a settled result waits for siblings before its report is sent.
export const REPORT_COALESCE_IDLE_MS = 250;
export const REPORT_MAX_IN_FLIGHT = 2;
export const REPORT_HOT_PATH_RETRIES = 0;

// --- Polling ---
// Hard deadline for one /workers/checks request. Must stay below the console
// lookahead (10s): a poll that hangs longer leaves every leg due meanwhile
// late, so it is aborted and sent again on a fresh connection.
export const POLL_REQUEST_TIMEOUT_MS = 8000;
export const POLL_REQUEST_RETRIES = 1;
// Given-up poll attempts are named on every poll so the console frees the legs
// it leased for them. Named for as long as such a lease can live (due time up
// to 10 s ahead, check timeout up to 300 s, 30 s slack): a console still busy
// with the given-up request may lease more after the first release. Bounded:
// the console reads no more ids than this either.
export const MAX_ABANDONED_POLL_IDS = 10;
export const ABANDONED_POLL_NAME_MS = 6 * 60_000;
// Backoff cap after network errors and 5xx. The full POLL_MAX_INTERVAL only
// applies to answers that will not change by retrying (403, 410, 422).
export const POLL_TRANSIENT_MAX_INTERVAL_MS = 30_000;
// Closest gap between a regular poll and an early one asked for by a check
// whose next slot is already due.
export const POLL_WAKE_MIN_INTERVAL_MS = 1000;

// --- Push channel (Pusher protocol over the console's Reverb server) ---
// The only event the console sends: on-demand work waits at this location.
export const PUSH_WORK_EVENT = 'work.available';
// Used until the server announces its own activity_timeout.
export const PUSH_ACTIVITY_TIMEOUT_MS = 30_000;
// After our ping, the server has this long to answer before we reconnect.
export const PUSH_PONG_TIMEOUT_MS = 30_000;
// While subscribed, one ping per interval measures the round trip.
export const PUSH_RTT_INTERVAL_MS = 30_000;
// Samples kept for the round trip and the wake delivery delay.
export const PUSH_LATENCY_WINDOW = 120;
// Wake delays outside this range are clock noise; clamped.
export const PUSH_WAKE_DELAY_MAX_MS = 600_000;
// Telemetry string limits.
export const PUSH_CLOSE_REASON_MAX_CHARS = 80;
export const PUSH_ERROR_MAX_CHARS = 40;
export const PUSH_RECONNECT_BASE_MS = 1000;
export const PUSH_RECONNECT_MAX_MS = 60_000;
// The console refused push (disabled, wrong channel, unknown app): retry
// rarely, polling covers the gap.
export const PUSH_UNAVAILABLE_RETRY_MS = 5 * 60 * 1000;
// Fast-lane poll while the push channel is live. Only a safety net for a
// lost wake-up; the checks poll also carries on-demand work.
export const ADHOC_PUSH_FALLBACK_INTERVAL_MS = 30_000;

// --- Scheduling ---
// A start this much after the due time counts as late in the health payload.
export const SCHEDULE_LATE_START_MS = 1000;
// Start delays kept for the p50/p95/p99 health values.
export const SCHEDULE_DELAY_WINDOW = 2048;

// --- Resource governor ---
export const GOVERNOR_TICK_INTERVAL_MS = 1000;
export const GOVERNOR_EVENT_LOOP_P99_SOFT_MS = 50;
export const GOVERNOR_EVENT_LOOP_P99_HARD_MS = 150;
export const GOVERNOR_RESTORE_STABLE_TICKS = 5;
// The delay histogram is cumulative. Reset it so the reported p99 is the last
// window, not the worst moment since process start.
export const EVENT_LOOP_WINDOW_MS = 15_000;
export const GOVERNOR_SOFT_RSS_BYTES = 350 * 1024 * 1024;
export const GOVERNOR_HARD_RSS_BYTES = 550 * 1024 * 1024;
export const SETTLE_LOG_SAMPLE_RATE = 50;

// --- Health ---
export const DEFAULT_HEALTH_PORT = 8080;
export const HEALTH_UNHEALTHY_AFTER_FAILED_POLLS = 3;
export const HEALTH_RESPONSE_MAX_BYTES = 16 * 1024;
// Longest X-Agent-Health header value; beyond this the console drops the snapshot.
export const HEALTH_HEADER_MAX_CHARS = 6000;
export const SHUTDOWN_FLUSH_TIMEOUT_MS = 5000;
export const EVENT_LOOP_DELAY_RESOLUTION_MS = 20;

// --- Egress IP discovery (public allowlist source) ---
// Dual-stack echo endpoint that returns the client IP (cdn-cgi/trace or plain text).
export const DEFAULT_EGRESS_DETECT_URL = 'https://cloudflare.com/cdn-cgi/trace';
export const EGRESS_DETECT_TTL_MS = 15 * 60 * 1000;
export const EGRESS_DETECT_TIMEOUT_MS = 5000;
