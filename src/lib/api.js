import axios from 'axios';
import https from 'https';
import http from 'http';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { logger } from './logger.js';
import { buildHealthHeader } from './health-header.js';
import { config } from './config.js';
import { randomBytes } from 'crypto';
import {
    ABANDONED_POLL_NAME_MS,
    MAX_ABANDONED_POLL_IDS,
    REPORT_CONTRACT,
    POLL_REQUEST_RETRIES,
    POLL_REQUEST_TIMEOUT_MS,
} from './constants.js';

// Get package.json version
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));

/**
 * Sleep for a given number of milliseconds
 */
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || new Error('Request aborted'));
            return;
        }
        const done = () => {
            signal?.removeEventListener('abort', aborted);
            resolve();
        };
        const aborted = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', aborted);
            reject(signal.reason || new Error('Request aborted'));
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        signal?.addEventListener('abort', aborted, { once: true });
    });
}

/**
 * API client for communicating with the m0nitor API
 */
class ApiClient {
    constructor(baseUrl, token, capabilities = []) {
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.token = token;
        this.version = pkg.version;
        this.reportContract = 3;
        this.maxRetries = 3;
        this.baseDelay = 1000; // 1 second

        this.httpAgent = new http.Agent({
            keepAlive: true,
            maxSockets: 2,
            maxFreeSockets: 1,
            timeout: 10_000,
            scheduling: 'lifo',
        });
        this.httpsAgent = new https.Agent({
            keepAlive: true,
            maxSockets: 2,
            maxFreeSockets: 1,
            timeout: 10_000,
            scheduling: 'lifo',
            rejectUnauthorized: !config.SKIP_SSL_VERIFY,
        });
        // The check poll gets a connection of its own. On the shared pool it
        // queued behind report requests and the fast lane, and one stalled
        // request there held back every leg due in the meantime.
        this.pollHttpAgent = new http.Agent({
            keepAlive: true,
            maxSockets: 1,
            maxFreeSockets: 1,
            timeout: 10_000,
        });
        this.pollHttpsAgent = new https.Agent({
            keepAlive: true,
            maxSockets: 1,
            maxFreeSockets: 1,
            timeout: 10_000,
            rejectUnauthorized: !config.SKIP_SSL_VERIFY,
        });
        this.pollTimeoutMs = config.POLL_REQUEST_TIMEOUT > 0 ? config.POLL_REQUEST_TIMEOUT : POLL_REQUEST_TIMEOUT_MS;
        // Ids of poll attempts, unique per process, and the given-up ones that
        // are still named to the console.
        this.pollIdPrefix = randomBytes(4).toString('hex');
        this.pollSeq = 0;
        this.abandonedPolls = [];

        if (config.SKIP_SSL_VERIFY) {
            logger.warn('[API] SSL certificate verification is DISABLED. This is insecure!');
        }

        this.client = axios.create({
            baseURL: this.baseUrl,
            timeout: 30000,
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-Worker-Version': this.version,
                // 3: runs checks at due_at and reports slot_id/scheduled_at/started_at.
                'X-Agent-Contract-Version': String(REPORT_CONTRACT),
                'X-Agent-Capabilities': capabilities.slice(0, 32).join(','),
                'Authorization': `Bearer ${this.token}`,
            },
            httpAgent: this.httpAgent,
            httpsAgent: this.httpsAgent,
            maxContentLength: 2 * 1024 * 1024,
            maxBodyLength: 2 * 1024 * 1024,
        });
    }

    /**
     * Contract 4 requires attempt_id on every scheduled result. Results from
     * polls answered before the console confirmed it (or queued across a
     * restart) carry none, so a batch containing one is sent as contract 3.
     */
    contractFor(reports) {
        if (this.reportContract !== REPORT_CONTRACT) return 3;
        const complete = reports.every((report) => !(report?.monitor_id > 0) || (report.attempt_id && report.slot_id
            && Number.isFinite(report.scheduled_at)));
        return complete ? REPORT_CONTRACT : 3;
    }

    /**
     * Execute a request with exponential backoff retry
     */
    async withRetry(fn, context = 'request', options = {}) {
        let lastError;
        const maxRetries = Number.isInteger(options.retries) ? options.retries : this.maxRetries;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                if (options.signal?.aborted) {
                    throw options.signal.reason || new Error('Request aborted');
                }
                return await fn();
            } catch (error) {
                lastError = error;
                if (options.signal?.aborted) throw error;

                // Don't retry on auth errors or validation errors
                const status = error.response?.status;
                if (status === 401 || status === 403 || status === 422 || status === 413 || status === 429) {
                    throw error;
                }

                if (attempt < maxRetries) {
                    const delay = this.baseDelay * Math.pow(2, attempt);
                    const jitter = delay * (0.5 + Math.random() * 0.5);
                    logger.warn({
                        context,
                        attempt: attempt + 1,
                        attempts: maxRetries + 1,
                        retry_in_ms: Math.round(jitter),
                        status: error.response?.status,
                        code: error.code,
                    }, '[API] Request failed, retrying');
                    await sleep(jitter, options.signal);
                }
            }
        }

        logger.error({
            context,
            attempts: maxRetries + 1,
            status: lastError?.response?.status,
            code: lastError?.code,
        }, '[API] Request failed after retry limit');
        throw lastError;
    }

    /**
     * Fetch monitors that need to be checked
     */
    async getChecks(options = {}) {
        const health = options.health ? buildHealthHeader(options.health) : null;
        const headers = {};
        if (health) headers['X-Agent-Health'] = health;
        // A live push subscription replaces the fast poll the console would
        // otherwise ask for after a public check.
        if (options.pushSubscribed === true) headers['X-Agent-Push'] = 'subscribed';
        return this.withRetry(async () => {
            // Per attempt: the axios timeout only fires on an idle socket, the
            // deadline also ends a response that trickles in.
            const deadline = AbortSignal.timeout(this.pollTimeoutMs);
            const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
            // Timed per attempt, so a retry does not skew the clock offset.
            const sentAt = Date.now();
            const sentMono = performance.now();
            // The console leases the legs it hands out. When this attempt is
            // given up, its answer and with it those legs are lost until the
            // lease runs out. Two guards against that:
            // - The attempt carries an id, and given-up ids are named on the
            //   following attempts, so the console frees their legs at once.
            //   This covers an answer that never arrives.
            // - The attempt says when it left and how long it is waited for,
            //   so a request that only reaches the console after that gets no
            //   legs at all. Only with a synced clock: an unsynced one would
            //   make a healthy poll look stale.
            const pollId = `${this.pollIdPrefix}-${(++this.pollSeq).toString(36)}`;
            const attemptHeaders = { ...headers, 'X-Agent-Poll-Id': pollId };
            const named = this.namedAbandonedPolls();
            if (named.length > 0) attemptHeaders['X-Agent-Abandoned-Polls'] = named.join(',');
            const serverSentAt = options.serverNow?.();
            if (Number.isFinite(serverSentAt)) {
                attemptHeaders['X-Agent-Sent-At'] = String(Math.round(serverSentAt));
                attemptHeaders['X-Agent-Poll-Timeout'] = String(this.pollTimeoutMs);
            }
            let response;
            try {
                response = await this.client.get('/workers/checks', {
                    signal,
                    timeout: this.pollTimeoutMs,
                    httpAgent: this.pollHttpAgent,
                    httpsAgent: this.pollHttpsAgent,
                    headers: attemptHeaders,
                });
            } catch (error) {
                this.rememberAbandonedPoll(pollId);
                throw error;
            }
            const data = response.data;
            this.reportContract = data?.worker?.report_contract === REPORT_CONTRACT ? REPORT_CONTRACT : 3;
            if (data && typeof data === 'object') {
                Object.defineProperty(data, 'timing', {
                    value: {
                        sentAt,
                        receivedAt: Date.now(),
                        monotonicRttMs: performance.now() - sentMono,
                        pollId,
                    },
                    enumerable: false,
                });
            }
            return data;
        }, 'getChecks', { signal: options.signal, retries: POLL_REQUEST_RETRIES });
    }

    /** Keep a given-up attempt to be named; the newest win. */
    rememberAbandonedPoll(pollId, at = Date.now()) {
        this.abandonedPolls.push({ id: pollId, at });
        if (this.abandonedPolls.length > MAX_ABANDONED_POLL_IDS) {
            this.abandonedPolls.splice(0, this.abandonedPolls.length - MAX_ABANDONED_POLL_IDS);
        }
    }

    /** Given-up attempts whose leases may still be held. */
    namedAbandonedPolls(now = Date.now()) {
        this.abandonedPolls = this.abandonedPolls.filter((poll) => now - poll.at < ABANDONED_POLL_NAME_MS);
        return this.abandonedPolls.map((poll) => poll.id);
    }

    /**
     * Fetch only pending on-demand checks (fast lane). No retries: the next
     * tick a second later is the retry.
     */
    async getAdhocChecks(options = {}) {
        const response = await this.client.get('/workers/adhoc', {
            signal: options.signal,
            timeout: this.pollTimeoutMs,
        });
        return response.data;
    }

    /**
     * Sign the push channel subscription (Pusher private channel). No
     * retries: the push channel reconnects with its own backoff.
     */
    async authorizePush({ socketId, channel, signal } = {}) {
        const response = await this.client.post('/workers/push/auth', {
            socket_id: socketId,
            channel_name: channel,
        }, {
            signal,
            timeout: this.pollTimeoutMs,
        });
        return response.data;
    }

    /**
     * Report a check result to the backend
     */
    async reportCheck(result, options = {}) {
        return this.withRetry(async () => {
            const response = await this.client.post('/workers/report', result, {
                signal: options.signal,
                headers: { 'X-Request-ID': randomBytes(12).toString('hex'), 'X-Agent-Contract-Version': String(this.contractFor([result])) },
            });
            return response.data;
        }, 'reportCheck', options);
    }

    /**
     * Report a batch of check results to the backend in a single request.
     */
    async reportBatch(results, options = {}) {
        return this.withRetry(async () => {
            const requestId = randomBytes(12).toString('hex');
            const started = performance.now();
            try {
                const response = await this.client.post('/workers/report-batch', { reports: results }, {
                    signal: options.signal,
                    headers: { 'X-Request-ID': requestId, 'X-Agent-Contract-Version': String(this.contractFor(results)) },
                });
                return response.data;
            } catch (error) {
                error.requestId = requestId;
                logger.warn({ request_id: requestId, duration_ms: Math.round(performance.now() - started),
                    count: results.length, status: error.response?.status, code: error.code }, '[API] Report attempt failed');
                throw error;
            }
        }, 'reportBatch', options);
    }

    close() {
        this.httpAgent.destroy();
        this.httpsAgent.destroy();
        this.pollHttpAgent.destroy();
        this.pollHttpsAgent.destroy();
    }
}

export default ApiClient;
