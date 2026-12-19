import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ResultQueue } from '../src/lib/result-queue.js';

describe('ResultQueue', () => {
    let mockApi;
    let queue;

    beforeEach(() => {
        mockApi = {
            reportCheck: vi.fn(),
            reportBatch: vi.fn(),
        };
        queue = new ResultQueue(mockApi);
    });

    afterEach(() => {
        queue.stop();
    });

    const fakeResult = { monitor_id: 1, is_success: true, response_time_ms: 100 };

    it('only credits confirmed reports and retries missing or transient acknowledgements', async () => {
        const reports = [1, 2, 3, 4].map(monitor_id => ({ ...fakeResult, monitor_id }));
        mockApi.reportBatch.mockResolvedValueOnce({ success: true, results: [
            { monitor_id: 1, status: 'ok' }, { monitor_id: 2, status: 'location_not_assigned' },
            { monitor_id: 3, status: 'retry' },
        ] });
        expect(await queue.submitBatch(reports)).toBe(false);
        expect(queue.telemetry.counters).toMatchObject({ delivered: 1, rejected: 1 });
        expect(queue.queue.map(e => e.result.monitor_id)).toEqual([3, 4]);
        mockApi.reportBatch.mockResolvedValueOnce({ success: true, results: [
            { monitor_id: 3, status: 'duplicate' }, { monitor_id: 4, status: 'retry' },
        ] });
        await queue.processQueue();
        expect(queue.telemetry.counters.delivered).toBe(2);
        expect(queue.queue.map(e => e.result.monitor_id)).toEqual([4]);
    });

    it('isolates an invalid result without retrying its healthy siblings', async () => {
        mockApi.reportBatch.mockImplementation(async chunk => {
            if (chunk.some(r => r.monitor_id === 2)) throw Object.assign(new Error('invalid'), { response: { status: 422 } });
            return { success: true, results: chunk.map(r => ({ monitor_id: r.monitor_id, status: 'ok' })) };
        });
        await queue.submitBatch([fakeResult, { ...fakeResult, monitor_id: 2 }]);
        expect(queue.telemetry.counters).toMatchObject({ delivered: 1, rejected: 1 });
        expect(queue.size).toBe(0);
    });

    it('submits result directly when API succeeds', async () => {
        mockApi.reportCheck.mockResolvedValue({});
        const submitted = await queue.submit(fakeResult);
        expect(submitted).toBe(true);
        expect(mockApi.reportCheck).toHaveBeenCalledWith(fakeResult);
        expect(queue.size).toBe(0);
    });

    it('does not count a rejected or mismatched single acknowledgement as delivered', async () => {
        mockApi.reportContract = 4;
        const result = { ...fakeResult, slot_id: 'a', attempt_id: 'b' };
        mockApi.reportCheck.mockResolvedValueOnce({ success: false, status: 'stale_slot', slot_id: 'a', attempt_id: 'b' });
        expect(await queue.submit(result)).toBe(false);
        mockApi.reportCheck.mockResolvedValueOnce({ success: true, status: 'ok', slot_id: 'a', attempt_id: 'old' });
        expect(await queue.submit(result)).toBe(false);
        expect(queue.size).toBe(1);
        expect(queue.telemetry.counters).toMatchObject({ delivered: 0, rejected: 1, missing_ack: 1 });
    });

    it('treats an absent slot or attempt on both sides as matching', async () => {
        mockApi.reportContract = 4;
        mockApi.reportCheck.mockResolvedValueOnce({ success: true, status: 'adhoc_ok', check_id: 7 });
        expect(await queue.submit({ ...fakeResult, monitor_id: -3 })).toBe(true);
        expect(queue.size).toBe(0);
        expect(queue.telemetry.counters.missing_ack).toBe(0);
    });

    it('caps retry backoff below the console report age limit', () => {
        const capped = new ResultQueue(mockApi, { retryIntervalMs: 15000, retryMaxIntervalMs: 300000, random: () => 1 });
        capped.retryAttempt = 20;
        capped.enqueue(fakeResult);
        expect(capped.nextRetryAt.getTime() - Date.now()).toBeLessThanOrEqual(60000);
        capped.stop();
    });

    it('pulls a distant retry in after a delivery without resetting the backoff', async () => {
        const slow = new ResultQueue(mockApi, { retryIntervalMs: 15000, random: () => 1 });
        slow.retryAttempt = 8;
        slow.enqueue({ ...fakeResult, monitor_id: 9 });
        const before = slow.nextRetryAt.getTime();
        expect(before - Date.now()).toBeGreaterThan(15000);
        mockApi.reportBatch.mockResolvedValueOnce({ success: true, results: [{ monitor_id: 1, status: 'ok' }] });
        expect(await slow.submitBatch([fakeResult])).toBe(true);
        expect(slow.nextRetryAt.getTime()).toBeLessThan(before);
        expect(slow.nextRetryAt.getTime() - Date.now()).toBeLessThanOrEqual(15000);
        expect(slow.retryAttempt).toBe(8);
        const armed = slow.nextRetryAt.getTime();
        mockApi.reportBatch.mockResolvedValueOnce({ success: true, results: [{ monitor_id: 1, status: 'ok' }] });
        await slow.submitBatch([fakeResult]);
        expect(slow.nextRetryAt.getTime()).toBe(armed);
        slow.stop();
    });

    it('does not expedite the retry timer when nothing was delivered', async () => {
        const slow = new ResultQueue(mockApi, { retryIntervalMs: 15000, random: () => 1 });
        slow.retryAttempt = 8;
        slow.enqueue({ ...fakeResult, monitor_id: 9 });
        const before = slow.nextRetryAt.getTime();
        mockApi.reportBatch.mockRejectedValueOnce(new Error('down'));
        await slow.submitBatch([fakeResult]);
        expect(slow.nextRetryAt.getTime()).toBe(before);
        slow.stop();
    });

    it('enqueues result when API fails', async () => {
        mockApi.reportCheck.mockRejectedValue(new Error('Network error'));
        const submitted = await queue.submit(fakeResult);
        expect(submitted).toBe(false);
        expect(queue.size).toBe(1);
    });

    it('submits a whole chunk in a single request when the API succeeds', async () => {
        mockApi.reportBatch.mockImplementation(async chunk => ({ success: true, results: chunk.map(r => ({ monitor_id: r.monitor_id, status: 'ok' })) }));
        const r2 = { monitor_id: 2, is_success: false };
        const submitted = await queue.submitBatch([fakeResult, r2]);
        expect(submitted).toBe(true);
        expect(mockApi.reportBatch).toHaveBeenCalledTimes(1);
        expect(mockApi.reportBatch).toHaveBeenCalledWith([fakeResult, r2]);
        expect(mockApi.reportCheck).not.toHaveBeenCalled();
        expect(queue.size).toBe(0);
    });

    it('enqueues each result for retry when the batch fails', async () => {
        mockApi.reportBatch.mockRejectedValue(new Error('Network error'));
        const submitted = await queue.submitBatch([fakeResult, { monitor_id: 2, is_success: true }]);
        expect(submitted).toBe(false);
        expect(queue.size).toBe(2);
    });

    it('keeps API, database transaction and HTTP round trip timings separate', async () => {
        mockApi.reportBatch.mockResolvedValue({ success: true, timing: { api_ms: 52, transaction_ms: 19 }, results: [
            { monitor_id: 1, status: 'ok' },
        ] });
        await queue.submitBatch([fakeResult]);
        expect(queue.telemetry).toMatchObject({ api_p95_ms: 52, transaction_p95_ms: 19, timing_samples: 1 });
        expect(queue.telemetry.request_p95_ms).toBeGreaterThanOrEqual(0);
    });

    it('never applies an acknowledgement to another attempt', async () => {
        mockApi.reportContract = 4;
        mockApi.reportBatch.mockResolvedValue({ success: true, results: [
            { index: 0, monitor_id: 1, slot_id: 'a', attempt_id: 'old', status: 'ok' },
        ] });
        await queue.submitBatch([{ ...fakeResult, slot_id: 'a', attempt_id: 'new' }]);
        expect(queue.size).toBe(1);
        expect(queue.telemetry.counters.missing_ack).toBe(1);
    });

    it('respects Retry-After without splitting or consuming the retry budget', async () => {
        mockApi.reportBatch.mockRejectedValue({ response: { status: 429, headers: { 'retry-after': '60' } } });
        await queue.submitBatch([fakeResult, { ...fakeResult, monitor_id: 2 }]);
        await queue.processQueue();
        expect(mockApi.reportBatch).toHaveBeenCalledTimes(1);
        expect(queue.size).toBe(2);
        expect(queue.queue[0].retries).toBe(0);
    });

    it('returns true for an empty batch without calling the API', async () => {
        const submitted = await queue.submitBatch([]);
        expect(submitted).toBe(true);
        expect(mockApi.reportBatch).not.toHaveBeenCalled();
    });

    it('limits queue size and drops oldest', () => {
        // Fill queue manually beyond max (SKU default is 500)
        for (let i = 0; i < 501; i++) {
            queue.enqueue({ monitor_id: i, is_success: true });
        }
        expect(queue.size).toBe(500);
    });

    it('dropOldest removes the oldest buffered results', () => {
        queue.enqueue({ monitor_id: 1, is_success: true });
        queue.enqueue({ monitor_id: 2, is_success: true });
        expect(queue.dropOldest(1)).toBe(1);
        expect(queue.size).toBe(1);
        expect(queue.queue[0].result.monitor_id).toBe(2);
    });

    it('limits serialized retry bytes and records the drop policy', () => {
        queue = new ResultQueue(mockApi, { maxEntries: 10, maxBytes: 180 });
        queue.enqueue({ monitor_id: 1, is_success: false, error_message: 'x'.repeat(50) });
        queue.enqueue({ monitor_id: 2, is_success: false, error_message: 'y'.repeat(50) });

        expect(queue.size).toBeLessThanOrEqual(1);
        expect(queue.bytes).toBeLessThanOrEqual(180);
        expect(queue.telemetry.counters.dropped_oldest).toBeGreaterThanOrEqual(1);
    });

    it('processes queue and removes successful items', async () => {
        queue.enqueue(fakeResult);
        mockApi.reportBatch.mockImplementation(async chunk => ({ success: true, results: chunk.map(r => ({ monitor_id: r.monitor_id, status: 'ok' })) }));

        await queue.processQueue();
        expect(queue.size).toBe(0);
        expect(mockApi.reportBatch).toHaveBeenCalledWith(
            [fakeResult],
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
    });

    it('keeps failed items in queue with incremented retries', async () => {
        queue.enqueue(fakeResult);
        mockApi.reportBatch.mockRejectedValue(new Error('Still failing'));

        await queue.processQueue();
        expect(queue.size).toBe(1);
        expect(queue.queue[0].retries).toBe(1);
    });

    it('discards items after max retries', async () => {
        queue.enqueue(fakeResult);
        queue.queue[0].retries = 4; // one more retry = 5 = max
        mockApi.reportBatch.mockRejectedValue(new Error('Still failing'));

        await queue.processQueue();
        expect(queue.size).toBe(0);
    });

    it('stops retry timer on stop()', () => {
        queue.enqueue(fakeResult);
        expect(queue.retryTimer).not.toBeNull();
        queue.stop();
        expect(queue.retryTimer).toBeNull();
    });

    it('aborts in-flight retry processing when flush deadline is exceeded', async () => {
        let reportSignal = null;
        mockApi.reportBatch.mockImplementation((_chunk, options = {}) => new Promise((_, reject) => {
            reportSignal = options.signal;
            const fail = () => reject(options.signal?.reason || new Error('aborted'));
            if (options.signal?.aborted) {
                fail();
                return;
            }
            options.signal?.addEventListener('abort', fail, { once: true });
        }));

        queue.enqueue(fakeResult);
        const processing = queue.processQueue();
        await vi.waitFor(() => {
            expect(mockApi.reportBatch).toHaveBeenCalled();
            expect(reportSignal).not.toBeNull();
        });

        const started = Date.now();
        const flushed = await queue.flush(40);
        const elapsed = Date.now() - started;

        expect(flushed).toBe(false);
        expect(elapsed).toBeLessThan(250);
        expect(reportSignal.aborted).toBe(true);
        await processing;
        expect(queue.size).toBe(1);
    });
});
