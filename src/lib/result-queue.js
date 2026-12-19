import { logger } from './logger.js';
import { LatencyWindow } from './latency-window.js';
import {
    REPORT_CONTRACT,
    MAX_REPORT_BATCH_BYTES,
    MAX_REPORT_BATCH_SIZE,
    RESULT_QUEUE_BACKOFF_CEILING_MS,
    RESULT_QUEUE_MAX_BYTES,
    RESULT_QUEUE_MAX_RETRIES,
    RESULT_QUEUE_MAX_SIZE,
    RESULT_QUEUE_RETRY_INTERVAL_MS,
    RESULT_QUEUE_RETRY_MAX_INTERVAL_MS,
} from './constants.js';

const MAX_SPLIT_DEPTH = 8;
const ENVELOPE_BYTES = serializedBytes({ reports: [] });
const ACCEPTED = new Set(['ok', 'adhoc_ok', 'duplicate']);
const REJECTED = new Set(['monitor_not_found', 'location_not_assigned', 'adhoc_not_found', 'invalid_report', 'stale_slot', 'paused']);

function serializedBytes(value) {
    try {
        return Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
        return Number.POSITIVE_INFINITY;
    }
}

function safeErrorFields(error) {
    return {
        code: typeof error?.code === 'string' ? error.code.slice(0, 40) : undefined,
        status: Number.isInteger(error?.response?.status) ? error.response.status : undefined,
    };
}

export class ResultQueue {
    constructor(apiClient, options = {}) {
        this.api = apiClient;
        this.apiTiming = new LatencyWindow();
        this.transactionTiming = new LatencyWindow();
        this.requestTiming = new LatencyWindow();
        this.blockedUntil = 0;
        this.persistence = options.persistence;
        this.pendingRetry = new Set();
        this.queue = [];
        this.queuedBytes = 0;
        this.retryTimer = null;
        this.isProcessing = false;
        this.processingPromise = null;
        this.activePassController = null;
        this.maxEntries = options.maxEntries || RESULT_QUEUE_MAX_SIZE;
        this.maxBytes = options.maxBytes || RESULT_QUEUE_MAX_BYTES;
        this.maxBatchSize = options.maxBatchSize || MAX_REPORT_BATCH_SIZE;
        this.maxBatchBytes = options.maxBatchBytes || MAX_REPORT_BATCH_BYTES;
        this.retryIntervalMs = options.retryIntervalMs || RESULT_QUEUE_RETRY_INTERVAL_MS;
        this.retryMaxIntervalMs = options.retryMaxIntervalMs || RESULT_QUEUE_RETRY_MAX_INTERVAL_MS;
        this.random = options.random || Math.random;
        this.retryAttempt = 0;
        this.nextRetryAt = null;
        this.counters = {
            enqueued: 0,
            delivered: 0,
            rejected: 0,
            missing_ack: 0,
            rate_limited: 0,
            stale_slots: 0,
            retried: 0,
            dropped_oldest: 0,
            dropped_oversize: 0,
            discarded_after_retries: 0,
            report_failures: 0,
            report_batches: 0,
        };
        this.lastSuccessfulReportAt = null;
        this.lastReportFailureAt = null;
        for (const entry of this.persistence?.read() ?? []) {
            this.restoreEntry({ ...entry, bytes: serializedBytes(entry.result) });
        }
        this.scheduleRetry();
    }

    async submit(result, options = {}) {
        try {
            const response = Object.keys(options).length > 0
                ? await this.api.reportCheck(result, options)
                : await this.api.reportCheck(result);
            const strict = this.api.reportContract === REPORT_CONTRACT || result.attempt_id != null;
            const matches = !strict || ((response?.slot_id ?? null) === (result.slot_id ?? null)
                && (response?.attempt_id ?? null) === (result.attempt_id ?? null));
            if (matches && REJECTED.has(response?.status)) {
                this.counters.rejected++;
                if (response.status === 'stale_slot') this.counters.stale_slots++;
                return false;
            }
            if (!matches || response?.success === false || ((strict || response?.status) && !ACCEPTED.has(response?.status))) {
                this.counters.missing_ack++;
                this.enqueue(result);
                return false;
            }
            this.markDelivered(1);
            return true;
        } catch (error) {
            this.markFailure();
            logger.warn({ monitor_id: result.monitor_id, ...safeErrorFields(error) },
                '[QUEUE] Failed to report result, enqueueing for retry');
            this.enqueue(result);
            return false;
        }
    }

    async submitBatch(results, options = {}) {
        if (!Array.isArray(results) || results.length === 0) return true;
        let count = 0;
        for (const chunk of this.toBoundedChunks(results)) {
            const outcomes = await this.deliver(chunk, options);
            let buffered = false;
            outcomes.forEach((state, index) => {
                if (state === 'retry' && this.enqueue(chunk[index], false)) buffered = true;
                if (state === 'done') count++;
            });
            if (buffered) this.persist();
            if (count > 0) this.expediteRetry();
        }
        return count === results.length;
    }

    /**
     * A delivered report shows the console is reachable again: pull a distant
     * retry timer in to one base interval. The attempt counter is kept, so a
     * queue the console keeps refusing still backs off.
     */
    expediteRetry() {
        if (this.queue.length === 0 || this.processingPromise || !this.retryTimer || !this.nextRetryAt) return;
        const target = Date.now() + Math.max(1, this.blockedUntil - Date.now(), Math.round(this.retryIntervalMs * (0.5 + this.random() * 0.5)));
        if (this.nextRetryAt.getTime() <= target) return;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.nextRetryAt = null;
        const attempt = this.retryAttempt;
        this.retryAttempt = 0;
        this.scheduleRetry();
        this.retryAttempt = attempt;
    }

    async deliver(chunk, options, depth = 0) {
        const retry = () => chunk.map(() => 'retry');
        if (Date.now() < this.blockedUntil || options.signal?.aborted) return retry();
        const started = performance.now();
        const strictRequest = this.api.reportContract === REPORT_CONTRACT;
        let response;
        try {
            response = Object.keys(options).length > 0
                ? await this.api.reportBatch(chunk, options)
                : await this.api.reportBatch(chunk);
            this.requestTiming.push(Math.round(performance.now() - started));
            this.apiTiming.push(response?.timing?.api_ms);
            this.transactionTiming.push(response?.timing?.transaction_ms);
            this.counters.report_batches++;
        } catch (error) {
            this.markFailure();
            const status = error.response?.status;
            logger.warn({ count: chunk.length, ...safeErrorFields(error), request_id: error.requestId },
                '[QUEUE] Report request failed');
            if (status === 429) {
                this.counters.rate_limited++;
                const value = error.response.headers?.['retry-after'];
                const ms = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
                this.blockedUntil = Math.max(this.blockedUntil, Date.now() + (ms > 0 ? Math.min(ms, this.retryMaxIntervalMs) : this.retryIntervalMs));
            }
            if (status !== 413 && status !== 422) return retry();
            if (chunk.length === 1) {
                this.counters.rejected++;
                return ['rejected'];
            }
            if (depth >= MAX_SPLIT_DEPTH) return retry();
            const middle = Math.ceil(chunk.length / 2);
            const left = await this.deliver(chunk.slice(0, middle), options, depth + 1);
            const right = await this.deliver(chunk.slice(middle), options, depth + 1);
            return left.concat(right);
        }
        const items = response?.results;
        const strict = response?.report_contract === REPORT_CONTRACT || strictRequest;
        return chunk.map((report, index) => {
            const ack = Array.isArray(items) ? items[index] : null;
            const matches = ack && ack.monitor_id === report.monitor_id
                && (ack.index === index || (!strict && ack.index == null))
                && (!strict || ((ack.slot_id ?? null) === (report.slot_id ?? null)
                    && (ack.attempt_id ?? null) === (report.attempt_id ?? null)));
            if (!matches || response?.success === false) {
                this.counters.missing_ack++;
                return 'retry';
            }
            if (ACCEPTED.has(ack.status)) {
                this.markDelivered(1);
                return 'done';
            }
            if (REJECTED.has(ack.status)) {
                this.counters.rejected++;
                if (ack.status === 'stale_slot') this.counters.stale_slots++;
                return 'rejected';
            }
            return 'retry';
        });
    }

    toBoundedChunks(results) {
        const chunks = [];
        let chunk = [];
        let chunkBytes = serializedBytes({ reports: [] });

        for (const result of results) {
            const bytes = serializedBytes(result) + 1;
            if (bytes + ENVELOPE_BYTES > this.maxBatchBytes) {
                this.counters.dropped_oversize++;
                logger.warn({ monitor_id: result?.monitor_id, bytes },
                    '[QUEUE] Dropping result that exceeds report byte ceiling');
                continue;
            }
            if (chunk.length >= this.maxBatchSize || chunkBytes + bytes > this.maxBatchBytes) {
                if (chunk.length > 0) chunks.push(chunk);
                chunk = [];
                chunkBytes = serializedBytes({ reports: [] });
            }
            chunk.push(result);
            chunkBytes += bytes;
        }
        if (chunk.length > 0) chunks.push(chunk);
        return chunks;
    }

    enqueue(result, persist = true) {
        const bytes = serializedBytes(result);
        if (!Number.isFinite(bytes) || bytes > this.maxBytes || bytes + 1 + ENVELOPE_BYTES > this.maxBatchBytes) {
            this.counters.dropped_oversize++;
            logger.warn({ monitor_id: result?.monitor_id },
                '[QUEUE] Dropping result that exceeds retry storage byte ceiling');
            return false;
        }

        while (this.queue.length >= this.maxEntries || this.queuedBytes + bytes > this.maxBytes) {
            const dropped = this.queue.shift();
            if (!dropped) break;
            this.queuedBytes -= dropped.bytes;
            this.counters.dropped_oldest++;
            logger.warn({ monitor_id: dropped.result.monitor_id },
                '[QUEUE] Retry storage full, dropping oldest result');
        }

        this.queue.push({ result, retries: 0, bytes, enqueuedAt: Date.now() });
        this.queuedBytes += bytes;
        this.counters.enqueued++;
        if (persist) this.persist();
        this.scheduleRetry();
        return true;
    }

    scheduleRetry() {
        if (this.retryTimer || this.queue.length === 0) return;
        const ceiling = Math.min(
            this.retryMaxIntervalMs,
            RESULT_QUEUE_BACKOFF_CEILING_MS,
            this.retryIntervalMs * (2 ** Math.min(this.retryAttempt, 8)),
        );
        const delay = Math.max(1, this.blockedUntil - Date.now(), Math.round(ceiling * (0.5 + this.random() * 0.5)));
        this.nextRetryAt = new Date(Date.now() + delay);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.nextRetryAt = null;
            void this.processQueue();
        }, delay);
        this.retryTimer.unref?.();
    }

    async processQueue(options = {}) {
        if (this.processingPromise) return this.processingPromise;
        if (this.queue.length === 0) return;

        this.processingPromise = this.runQueuePass(options)
            .finally(() => {
                this.isProcessing = false;
                this.processingPromise = null;
                if (this.activePassController) {
                    this.activePassController = null;
                }
                if (this.queue.length > 0) {
                    this.retryAttempt++;
                    this.scheduleRetry();
                } else {
                    this.retryAttempt = 0;
                }
            });
        this.isProcessing = true;
        return this.processingPromise;
    }

    async runQueuePass(options = {}) {
        const passController = new AbortController();
        this.activePassController = passController;

        const forwardAbort = () => {
            if (!passController.signal.aborted) {
                passController.abort(options.signal?.reason || new Error('Queue pass aborted'));
            }
        };
        if (options.signal) {
            if (options.signal.aborted) forwardAbort();
            else options.signal.addEventListener('abort', forwardAbort, { once: true });
        }

        const signal = passController.signal;
        const requestOptions = { ...options, signal, retries: 0 };
        const pending = this.queue;
        this.queue = [];
        this.queuedBytes = 0;
        logger.info({ count: pending.length }, '[QUEUE] Retrying queued results');

        this.pendingRetry = new Set(pending);
        try {
            const chunks = this.toBoundedChunks(pending.map(entry => entry.result));
            let cursor = 0;
            for (const chunk of chunks) {
                if (signal.aborted || this.blockedUntil > Date.now()) break;
                const outcomes = await this.deliver(chunk, requestOptions);
                for (const state of outcomes) {
                    const entry = pending[cursor++];
                    if (state === 'retry') {
                        if (signal.aborted || this.blockedUntil > Date.now()) continue;
                        if (++entry.retries < RESULT_QUEUE_MAX_RETRIES) continue;
                        this.counters.discarded_after_retries++;
                    } else if (state === 'done') {
                        this.counters.retried++;
                    }
                    this.pendingRetry.delete(entry);
                }
            }
        } finally {
            const unsent = [...this.pendingRetry, ...this.queue];
            this.pendingRetry.clear();
            this.queue = [];
            this.queuedBytes = 0;
            for (const entry of unsent) this.restoreEntry(entry);
            this.persist();
            if (options.signal) {
                options.signal.removeEventListener('abort', forwardAbort);
            }
            if (this.activePassController === passController) {
                this.activePassController = null;
            }
        }
    }

    persist() {
        if (this.persistence) this.persistence.write([...this.pendingRetry, ...this.queue]);
    }

    restoreEntry(entry) {
        if (!Number.isFinite(entry.bytes) || entry.bytes + 1 + ENVELOPE_BYTES > this.maxBatchBytes || entry.bytes > this.maxBytes) {
            this.counters.dropped_oversize++;
            return;
        }
        while (this.queue.length >= this.maxEntries || this.queuedBytes + entry.bytes > this.maxBytes) {
            const dropped = this.queue.shift();
            if (!dropped) return;
            this.queuedBytes -= dropped.bytes;
            this.counters.dropped_oldest++;
        }
        this.queue.push(entry);
        this.queuedBytes += entry.bytes;
    }

    /**
     * Drop the oldest queued results (governor hard-pressure path).
     */
    dropOldest(count = 1) {
        const target = Math.max(1, count);
        let dropped = 0;
        while (dropped < target && this.queue.length > 0) {
            const entry = this.queue.shift();
            if (!entry) break;
            this.queuedBytes -= entry.bytes;
            this.counters.dropped_oldest++;
            dropped++;
        }
        this.persist();
        return dropped;
    }

    markDelivered(count) {
        this.counters.delivered += count;
        this.lastSuccessfulReportAt = new Date();
    }

    markFailure() {
        this.counters.report_failures++;
        this.lastReportFailureAt = new Date();
    }

    abortActivePass(reason) {
        if (!this.activePassController || this.activePassController.signal.aborted) return;
        this.activePassController.abort(reason || new Error('Queue pass aborted'));
    }

    async flush(timeoutMs) {
        this.stop();
        if (this.queue.length === 0 && !this.processingPromise) return true;

        const controller = new AbortController();
        const deadlineError = new Error('Result flush deadline exceeded');
        const timer = setTimeout(() => {
            controller.abort(deadlineError);
            this.abortActivePass(deadlineError);
        }, timeoutMs);
        timer.unref?.();

        this.abortActivePass(new Error('Result flush superseded'));

        const waitForDeadline = () => new Promise((_, reject) => {
            const fail = () => reject(controller.signal.reason || deadlineError);
            if (controller.signal.aborted) {
                fail();
                return;
            }
            controller.signal.addEventListener('abort', fail, { once: true });
        });

        try {
            if (this.processingPromise) {
                await Promise.race([
                    this.processingPromise.then(() => undefined, () => undefined),
                    waitForDeadline(),
                ]);
            }
            if (controller.signal.aborted) return false;
            if (this.queue.length > 0) {
                await Promise.race([
                    this.processQueue({ signal: controller.signal, retries: 0 }),
                    waitForDeadline(),
                ]);
            }
            return this.queue.length === 0;
        } catch {
            this.abortActivePass(controller.signal.reason || deadlineError);
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    get size() {
        return this.queue.length;
    }

    get bytes() {
        return this.queuedBytes;
    }

    get telemetry() {
        return {
            size: this.size + this.pendingRetry.size,
            persistent: this.persistence?.healthy ?? false,
            api_p95_ms: this.apiTiming.percentiles().p95,
            transaction_p95_ms: this.transactionTiming.percentiles().p95,
            request_p95_ms: this.requestTiming.percentiles().p95,
            timing_samples: this.apiTiming.values.length,
            oldest_ms: Math.max(0, Date.now() - (this.pendingRetry.values().next().value?.enqueuedAt ?? this.queue[0]?.enqueuedAt ?? Date.now())),
            bytes: this.bytes + Array.from(this.pendingRetry).reduce((sum, entry) => sum + entry.bytes, 0),
            processing: this.isProcessing,
            counters: { ...this.counters },
            last_successful_report: this.lastSuccessfulReportAt?.toISOString() || null,
            last_report_failure: this.lastReportFailureAt?.toISOString() || null,
            retry_attempt: this.retryAttempt,
            next_retry_at: this.nextRetryAt?.toISOString() || null,
        };
    }

    stop() {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
            this.nextRetryAt = null;
        }
    }
}
