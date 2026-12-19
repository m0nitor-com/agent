import { describe, expect, it, vi } from 'vitest';
import { AgentRuntime } from '../src/runtime.js';
import { CheckRegistry } from '../src/lib/check-registry.js';
import { HEALTH_HEADER_MAX_CHARS } from '../src/lib/constants.js';
import { buildHealthHeader } from '../src/lib/health-header.js';

function baseConfig(overrides = {}) {
    return {
        POLL_INTERVAL: 1000,
        POLL_MAX_INTERVAL: 5000,
        CONCURRENCY_LIMIT: 2,
        NETWORK_CONCURRENCY: 2,
        DATABASE_CONCURRENCY: 1,
        DIAGNOSTIC_CONCURRENCY: 1,
        RESULT_QUEUE_MAX_BYTES: 1024,
        RESULT_QUEUE_MAX_ENTRIES: 100,
        REPORT_BATCH_MAX_BYTES: 1024,
        REPORT_BATCH_MAX_SIZE: 1,
        REPORT_COALESCE_IDLE_MS: 5,
        REPORT_MAX_IN_FLIGHT: 2,
        SOFT_RSS_BYTES: 350 * 1024 * 1024,
        HARD_RSS_BYTES: 550 * 1024 * 1024,
        HTTP_MAX_SOCKETS: 6,
        HTTP_MAX_FREE_SOCKETS: 2,
        SHUTDOWN_FLUSH_TIMEOUT: 50,
        HEALTH_PORT: 0,
        EGRESS_DETECT: false,
        ...overrides,
    };
}

function createRuntime(apiOverrides = {}, configOverrides = {}) {
    const registry = new CheckRegistry().register('fake', {
        capability: 'fake',
        budget: 'network',
        validate: (raw) => raw,
        handler: async (monitor) => ({
            monitor_id: monitor.id,
            is_success: true,
            response_time_ms: 1,
        }),
    });
    const api = {
        getChecks: vi.fn().mockResolvedValue({ monitors: [] }),
        close: vi.fn(),
        ...apiOverrides,
    };
    const resultQueue = {
        submitBatch: vi.fn().mockResolvedValue(true),
        flush: vi.fn().mockResolvedValue(true),
        dropOldest: vi.fn().mockReturnValue(0),
        size: 0,
        telemetry: { size: 0, bytes: 0, counters: {} },
    };
    const logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    };
    return {
        runtime: new AgentRuntime({
            config: baseConfig(configOverrides),
            logger,
            registry,
            api,
            resultQueue,
            version: 'test',
        }),
        api,
        resultQueue,
        logger,
    };
}

describe('AgentRuntime', () => {
    it('preserves lease identity and only trims successful scheduled HTTP diagnostics', async () => {
        const { runtime } = createRuntime();
        const details = { response_headers: { server: 'test' }, response_body_preview: 'sample', ssl_info: { days_remaining: 30 } };
        runtime.runHandler = vi.fn(async monitor => ({ ...details, monitor_id: monitor.id, is_success: monitor.success }));
        const leg = { id: 1, type: 'https', success: true, attempt_id: 'p-3', slot_id: 's', due_at: 20, startedAt: 21 };
        const ok = await runtime.executeCheck(leg);
        expect(ok).toMatchObject({ attempt_id: 'p-3', slot_id: 's', scheduled_at: 20, started_at: 21, ssl_info: details.ssl_info });
        expect(ok).not.toHaveProperty('response_body_preview');
        expect(ok).not.toHaveProperty('response_headers');
        expect(await runtime.executeCheck({ ...leg, success: false })).toMatchObject(details);
        expect(await runtime.executeCheck({ ...leg, id: -1 })).toMatchObject(details);
    });

    it('does not overlap poll cycles', async () => {
        let release;
        const waiting = new Promise((resolve) => { release = resolve; });
        const { runtime } = createRuntime({
            getChecks: vi.fn().mockReturnValue(waiting),
        });

        const first = runtime.pollOnce();
        const second = await runtime.pollOnce();
        expect(second).toBeNull();
        expect(runtime.state.pollOverlapSkips).toBe(1);

        release({ monitors: [] });
        await first;
        await runtime.shutdown('test');
    });

    it('micro-batches settled results and can flush the first result before the poll ends', async () => {
        const submitOrder = [];
        let releaseSecond;
        const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
        const registry = new CheckRegistry()
            .register('fast', {
                capability: 'fast',
                budget: 'network',
                validate: (raw) => raw,
                handler: async (monitor) => ({
                    monitor_id: monitor.id,
                    is_success: true,
                    response_time_ms: 1,
                }),
            })
            .register('slow', {
                capability: 'slow',
                budget: 'network',
                validate: (raw) => raw,
                handler: async (monitor) => {
                    await secondGate;
                    return {
                        monitor_id: monitor.id,
                        is_success: true,
                        response_time_ms: 2,
                    };
                },
            });
        const api = {
            getChecks: vi.fn().mockResolvedValue({
                monitors: [
                    { id: 1, type: 'fast', timeout: 1 },
                    { id: 2, type: 'slow', timeout: 1 },
                ],
            }),
            close: vi.fn(),
        };
        const resultQueue = {
            submitBatch: vi.fn(async (batch) => {
                submitOrder.push(batch.map((item) => item.monitor_id));
                return true;
            }),
            flush: vi.fn().mockResolvedValue(true),
            dropOldest: vi.fn().mockReturnValue(0),
            size: 0,
            telemetry: { size: 0, bytes: 0, counters: {} },
        };
        const logger = {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ REPORT_BATCH_MAX_SIZE: 1 }),
            logger,
            registry,
            api,
            resultQueue,
            version: 'test',
        });

        const poll = runtime.pollOnce();
        await vi.waitFor(() => {
            expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1);
        });
        expect(submitOrder).toEqual([[1]]);

        releaseSecond();
        await poll;
        await runtime.idle();

        expect(resultQueue.submitBatch).toHaveBeenCalledTimes(2);
        expect(submitOrder).toEqual([[1], [2]]);
        expect(runtime.state.totalChecks).toBe(2);
        await runtime.shutdown('test');
    });

    it('coalesces multiple results into one report batch when under the count ceiling', async () => {
        const { runtime, resultQueue } = createRuntime({
            getChecks: vi.fn().mockResolvedValue({
                monitors: [
                    { id: 1, type: 'fake', timeout: 1 },
                    { id: 2, type: 'fake', timeout: 1 },
                ],
            }),
        }, {
            REPORT_BATCH_MAX_SIZE: 10,
            REPORT_COALESCE_IDLE_MS: 5000,
        });

        await runtime.pollOnce();
        await runtime.idle();
        expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1);
        expect(resultQueue.submitBatch.mock.calls[0][0]).toHaveLength(2);
        expect(resultQueue.submitBatch.mock.calls[0][1]).toMatchObject({ retries: 0 });
        await runtime.shutdown('test');
    });

    it('fast lane runs on-demand checks and the main poll skips them while in flight', async () => {
        let releaseCheck;
        const gate = new Promise((resolve) => { releaseCheck = resolve; });
        const registry = new CheckRegistry().register('fake', {
            capability: 'fake',
            budget: 'network',
            validate: (raw) => raw,
            handler: async (monitor) => {
                await gate;
                return { monitor_id: monitor.id, is_success: true, response_time_ms: 1 };
            },
        });
        const adhoc = { id: -5, type: 'fake', timeout: 1 };
        const api = {
            getAdhocChecks: vi.fn().mockResolvedValue({ monitors: [adhoc] }),
            getChecks: vi.fn().mockResolvedValue({ monitors: [adhoc] }),
            close: vi.fn(),
        };
        const resultQueue = {
            submitBatch: vi.fn().mockResolvedValue(true),
            flush: vi.fn().mockResolvedValue(true),
            dropOldest: vi.fn().mockReturnValue(0),
            size: 0,
            telemetry: { size: 0, bytes: 0, counters: {} },
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ ADHOC_POLL_INTERVAL: 10_000, REPORT_BATCH_MAX_SIZE: 50, REPORT_COALESCE_IDLE_MS: 5000 }),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api,
            resultQueue,
            version: 'test',
        });

        const lane = runtime.runAdhocLoop();
        await vi.waitFor(() => expect(runtime.adhocInFlight.has(-5)).toBe(true));

        // Main poll carries the same leg (older console path): must not rerun it.
        await runtime.pollOnce();

        releaseCheck();
        // Reported immediately, not after the 5s coalescing window.
        await vi.waitFor(() => expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1));
        expect(resultQueue.submitBatch.mock.calls[0][0]).toEqual([
            expect.objectContaining({ monitor_id: -5, is_success: true }),
        ]);
        expect(runtime.state.totalChecks).toBe(1);

        await runtime.shutdown('test');
        await lane;
    });

    it('fast lane retires quietly on a console without the endpoint', async () => {
        const { runtime, api } = createRuntime({
            getAdhocChecks: vi.fn().mockRejectedValue({ response: { status: 404 } }),
        }, { ADHOC_POLL_INTERVAL: 10 });

        await runtime.runAdhocLoop();
        expect(api.getAdhocChecks).toHaveBeenCalledTimes(1);
        await runtime.shutdown('test');
    });

    it('a slow check does not hold back the next poll', async () => {
        let releaseSlow;
        const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
        const started = [];
        const registry = new CheckRegistry().register('fake', {
            capability: 'fake',
            budget: 'network',
            validate: (raw) => raw,
            handler: async (monitor) => {
                started.push(monitor.id);
                if (monitor.id === 1) await slowGate;
                return { monitor_id: monitor.id, is_success: true, response_time_ms: 1 };
            },
        });
        const api = {
            getChecks: vi.fn()
                .mockResolvedValueOnce({ monitors: [{ id: 1, type: 'fake', timeout: 30 }] })
                .mockResolvedValueOnce({ monitors: [{ id: 2, type: 'fake', timeout: 30 }] }),
            close: vi.fn(),
        };
        const resultQueue = {
            submitBatch: vi.fn().mockResolvedValue(true),
            flush: vi.fn().mockResolvedValue(true),
            dropOldest: vi.fn().mockReturnValue(0),
            size: 0,
            telemetry: { size: 0, bytes: 0, counters: {} },
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ CONCURRENCY_LIMIT: 4, NETWORK_CONCURRENCY: 4 }),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api,
            resultQueue,
            version: 'test',
        });

        // The first poll returns while monitor 1 is still running.
        await runtime.pollOnce();
        expect(started).toEqual([1]);

        // So the second poll runs right away and monitor 2 is not blocked.
        await runtime.pollOnce();
        await vi.waitFor(() => expect(started).toEqual([1, 2]));
        // Monitor 2 settles while monitor 1 is still running.
        await vi.waitFor(() => expect(runtime.state.totalChecks).toBe(1));

        releaseSlow();
        await runtime.idle();
        expect(runtime.state.totalChecks).toBe(2);
        await runtime.shutdown('test');
    });

    it('does not start a scheduled leg twice while it is still running', async () => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const handler = vi.fn(async (monitor) => {
            await gate;
            return { monitor_id: monitor.id, is_success: true, response_time_ms: 1 };
        });
        const registry = new CheckRegistry().register('fake', {
            capability: 'fake',
            budget: 'network',
            validate: (raw) => raw,
            handler,
        });
        const leg = { id: 9, type: 'fake', timeout: 30, family: 'ipv4' };
        const otherFamily = { id: 9, type: 'fake', timeout: 30, family: 'ipv6' };
        const api = {
            getChecks: vi.fn()
                .mockResolvedValueOnce({ monitors: [leg] })
                .mockResolvedValueOnce({ monitors: [leg, otherFamily] }),
            close: vi.fn(),
        };
        const resultQueue = {
            submitBatch: vi.fn().mockResolvedValue(true),
            flush: vi.fn().mockResolvedValue(true),
            dropOldest: vi.fn().mockReturnValue(0),
            size: 0,
            telemetry: { size: 0, bytes: 0, counters: {} },
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ CONCURRENCY_LIMIT: 4, NETWORK_CONCURRENCY: 4 }),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api,
            resultQueue,
            version: 'test',
        });

        await runtime.pollOnce();
        await runtime.pollOnce();
        // The ipv4 leg is still running, so only the ipv6 leg is added.
        await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
        expect(handler.mock.calls.map(([monitor]) => monitor.family)).toEqual(['ipv4', 'ipv6']);

        release();
        await runtime.idle();
        expect(runtime.scheduledInFlight.size).toBe(0);
        await runtime.shutdown('test');
    });

    it('starts a leg with due_at at its due time, not on receipt', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            const started = [];
            const registry = new CheckRegistry().register('fake', {
                capability: 'fake',
                budget: 'network',
                validate: (raw) => raw,
                handler: async (monitor) => {
                    started.push(monitor.id);
                    return { monitor_id: monitor.id, is_success: true, response_time_ms: 1 };
                },
            });
            const now = Date.now();
            const response = {
                server_time: now,
                monitors: [{ id: 3, type: 'fake', timeout: 5, due_at: now + 2_000, slot_id: 'abc', interval_seconds: 30 }],
            };
            Object.defineProperty(response, 'timing', { value: { sentAt: now, receivedAt: now } });
            const resultQueue = {
                submitBatch: vi.fn().mockResolvedValue(true),
                flush: vi.fn().mockResolvedValue(true),
                dropOldest: vi.fn().mockReturnValue(0),
                size: 0,
                telemetry: { size: 0, bytes: 0, counters: {} },
            };
            const runtime = new AgentRuntime({
                config: baseConfig({ REPORT_COALESCE_IDLE_MS: 10 }),
                logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
                registry,
                api: { getChecks: vi.fn().mockResolvedValue(response), close: vi.fn() },
                resultQueue,
                version: 'test',
            });

            await runtime.pollOnce();
            expect(started).toEqual([]);
            expect(runtime.scheduledInFlight.has('3:')).toBe(true);

            await vi.advanceTimersByTimeAsync(1_999);
            expect(started).toEqual([]);
            await vi.advanceTimersByTimeAsync(1);
            expect(started).toEqual([3]);

            await vi.advanceTimersByTimeAsync(20);
            await vi.waitFor(() => expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1));
            expect(resultQueue.submitBatch.mock.calls[0][0][0]).toMatchObject({
                monitor_id: 3,
                slot_id: 'abc',
                scheduled_at: now + 2_000,
                started_at: now + 2_000,
            });
            expect(runtime.healthPayload().schedule.start_delay_ms.p50).toBe(0);
            await runtime.shutdown('test');
        } finally {
            vi.useRealTimers();
        }
    });

    it('holds a leg until its report request has finished', async () => {
        let deliver;
        const delivered = new Promise((resolve) => { deliver = resolve; });
        const handler = vi.fn(async (monitor) => ({ monitor_id: monitor.id, is_success: true, response_time_ms: 1 }));
        const registry = new CheckRegistry().register('fake', {
            capability: 'fake', budget: 'network', validate: (raw) => raw, handler,
        });
        const leg = { id: 4, type: 'fake', timeout: 5, family: 'ipv4' };
        const resultQueue = {
            submitBatch: vi.fn(() => delivered),
            flush: vi.fn().mockResolvedValue(true),
            dropOldest: vi.fn().mockReturnValue(0),
            size: 0,
            telemetry: { size: 0, bytes: 0, counters: {} },
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ REPORT_COALESCE_IDLE_MS: 1 }),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api: { getChecks: vi.fn().mockResolvedValue({ monitors: [leg] }), close: vi.fn() },
            resultQueue,
            version: 'test',
        });

        await runtime.pollOnce();
        await vi.waitFor(() => expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1));
        // Result is in, report not yet acknowledged: a poll must not rerun it.
        await runtime.pollOnce();
        expect(handler).toHaveBeenCalledTimes(1);
        expect(runtime.scheduledInFlight.has('4:ipv4')).toBe(true);

        deliver(true);
        await runtime.idle();
        await vi.waitFor(() => expect(runtime.scheduledInFlight.size).toBe(0));
        await runtime.shutdown('test');
    });

    it('names a poll whose answer could not be taken up as given up', async () => {
        const response = { monitors: [{ id: 3, type: 'fake', timeout: 5, due_at: Date.now() + 2_000 }] };
        Object.defineProperty(response, 'timing', { value: { sentAt: Date.now(), receivedAt: Date.now(), pollId: 'abc-1' } });
        const { runtime, api } = createRuntime({
            getChecks: vi.fn().mockResolvedValue(response),
            rememberAbandonedPoll: vi.fn(),
        });
        vi.spyOn(runtime, 'validateMonitors').mockImplementationOnce(() => { throw new Error('boom'); });

        await expect(runtime.pollOnce()).rejects.toThrow('boom');
        expect(api.rememberAbandonedPoll).toHaveBeenCalledWith('abc-1');

        await runtime.pollOnce();
        expect(api.rememberAbandonedPoll).toHaveBeenCalledTimes(1);
        expect(runtime.scheduledInFlight.has('3:')).toBe(true);
        await runtime.shutdown('test');
    });

    it('hands the poll a send time only once the clock is synced', async () => {
        const { runtime, api } = createRuntime();

        await runtime.pollOnce();
        expect(api.getChecks.mock.calls[0][0].serverNow()).toBeNull();

        runtime.clock.observe(Date.now() + 2_000, Date.now(), Date.now());
        await runtime.pollOnce();
        expect(api.getChecks.mock.calls[1][0].serverNow()).toBeGreaterThan(Date.now() + 1_000);

        // A host clock jump noticed in that very read sends no send time.
        runtime.clock.lastWallMs -= 30_000;
        expect(api.getChecks.mock.calls[1][0].serverNow()).toBeNull();
        await runtime.shutdown('test');
    });

    it('skips a slot that is a full interval late instead of running it', () => {
        const { runtime } = createRuntime();
        const leg = { id: 5, type: 'fake', timeout: 5, interval_seconds: 30, due_at: 0 };
        runtime.scheduledInFlight.add('5:');
        runtime.clock.offsetMs = 31_000 - Date.now();
        runtime.startDue([{ dueAt: 0, item: leg }]);
        expect(runtime.state.skippedSlots).toBe(1);
        expect(runtime.inFlightRuns.size).toBe(0);
        expect(runtime.scheduledInFlight.size).toBe(0);
    });

    it('executes registered checks and submits settled results', async () => {
        const { runtime, resultQueue } = createRuntime({
            getChecks: vi.fn().mockResolvedValue({
                monitors: [{ id: 7, type: 'fake', timeout: 1 }],
            }),
        });

        await runtime.pollOnce();
        await runtime.idle();
        expect(resultQueue.submitBatch).toHaveBeenCalledWith(
            [expect.objectContaining({ monitor_id: 7, is_success: true })],
            expect.objectContaining({ signal: expect.any(AbortSignal), retries: 0 }),
        );
        expect(runtime.state.totalChecks).toBe(1);
        await runtime.shutdown('test');
    });

    it('echoes the resolved budget in health', async () => {
        const { runtime } = createRuntime();
        runtime.budgets = {
            detected: { cpus: 4, memoryBytes: 8 * 1024 * 1024 * 1024, memoryGiB: 8, source: 'cgroup' },
        };

        expect(runtime.healthPayload().budgets).toMatchObject({
            cpus: 4,
            memory_bytes: 8 * 1024 * 1024 * 1024,
            total: 2,
            network: 2,
            database: 1,
            diagnostic: 1,
            sockets: 6,
            soft_rss_bytes: 350 * 1024 * 1024,
            hard_rss_bytes: 550 * 1024 * 1024,
            effective_total: 2,
            reduction_steps: 0,
        });

        await runtime.shutdown('test');
    });

    describe('early poll for a leg whose next slot is due', () => {
        it('polls right after the report when the check ran close to its interval', async () => {
            const { runtime, resultQueue } = createRuntime({}, { POLL_INTERVAL: 5000, REPORT_COALESCE_IDLE_MS: 1 });
            const serverNow = runtime.clock.serverNow();
            // Due 27s ago on a 30s interval: the next slot starts in 3s, before the regular poll.
            const leg = { id: 11, type: 'fake', timeout: 25, interval_seconds: 30, due_at: serverNow - 27_000 };
            runtime.state.lastPollAttemptAt = new Date(Date.now() - 5000);

            const startedAt = Date.now();
            const wait = runtime.waitForNextPoll(5000);
            runtime.launch([leg], { flush: false });
            await wait;

            expect(Date.now() - startedAt).toBeLessThan(1000);
            expect(resultQueue.submitBatch).toHaveBeenCalledTimes(1);
            expect(runtime.state.earlyPolls).toBe(1);
            await runtime.shutdown('test');
        });

        it('keeps the regular cadence when the next slot is far away', () => {
            const { runtime } = createRuntime({}, { POLL_INTERVAL: 5000 });
            const requestPoll = vi.spyOn(runtime, 'requestPoll');
            runtime.pollIfNextSlotIsDue({ id: 1, interval_seconds: 30, due_at: runtime.clock.serverNow() });
            runtime.pollIfNextSlotIsDue({ id: 2, interval_seconds: 30 });
            runtime.pollIfNextSlotIsDue({ id: 3, due_at: runtime.clock.serverNow() - 60_000 });
            expect(requestPoll).not.toHaveBeenCalled();
        });

        it('keeps at least the minimum gap after the previous poll', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            try {
                const { runtime } = createRuntime({}, { POLL_INTERVAL: 5000 });
                runtime.state.lastPollAttemptAt = new Date();
                let done = false;
                const wait = runtime.waitForNextPoll(5000).then(() => { done = true; });
                runtime.requestPoll();

                await vi.advanceTimersByTimeAsync(999);
                expect(done).toBe(false);
                await vi.advanceTimersByTimeAsync(1);
                expect(done).toBe(true);
                await wait;
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not shorten a backoff while the console is failing', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            try {
                const { runtime } = createRuntime({}, { POLL_INTERVAL: 5000 });
                runtime.state.consecutiveFailedPolls = 2;
                let done = false;
                const wait = runtime.waitForNextPoll(8000).then(() => { done = true; });
                runtime.requestPoll();

                await vi.advanceTimersByTimeAsync(7999);
                expect(done).toBe(false);
                await vi.advanceTimersByTimeAsync(1);
                expect(done).toBe(true);
                await wait;
            } finally {
                vi.useRealTimers();
            }
        });

        it('polls again soon when the request came in during a running poll', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            try {
                const { runtime } = createRuntime({}, { POLL_INTERVAL: 5000 });
                runtime.state.lastPollAttemptAt = new Date();
                runtime.requestPoll();
                expect(runtime.wakePending).toBe(true);

                let done = false;
                const wait = runtime.waitForNextPoll(5000).then(() => { done = true; });
                await vi.advanceTimersByTimeAsync(1000);
                expect(done).toBe(true);
                expect(runtime.wakePending).toBe(false);
                await wait;
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('poll backoff', () => {
        it('caps the backoff after network errors at the transient ceiling', async () => {
            const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
            try {
                const { runtime } = createRuntime({
                    getChecks: vi.fn().mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
                }, { POLL_INTERVAL: 5000, POLL_MAX_INTERVAL: 300_000, POLL_TRANSIENT_MAX_INTERVAL: 30_000 });

                for (let i = 0; i < 8; i++) {
                    await expect(runtime.pollOnce()).rejects.toThrow('socket hang up');
                }
                expect(runtime.state.lastPollErrorPersistent).toBe(false);
                expect(runtime.nextPollDelay()).toBe(Math.floor(0.999 * 30_000));
            } finally {
                random.mockRestore();
            }
        });

        it('keeps the long backoff for answers that do not change on retry', async () => {
            const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
            try {
                const { runtime } = createRuntime({
                    getChecks: vi.fn().mockRejectedValue({ response: { status: 403 } }),
                }, { POLL_INTERVAL: 5000, POLL_MAX_INTERVAL: 300_000, POLL_TRANSIENT_MAX_INTERVAL: 30_000 });

                for (let i = 0; i < 8; i++) {
                    await expect(runtime.pollOnce()).rejects.toEqual({ response: { status: 403 } });
                }
                expect(runtime.state.lastPollErrorPersistent).toBe(true);
                expect(runtime.nextPollDelay()).toBe(Math.floor(0.999 * 300_000));
            } finally {
                random.mockRestore();
            }
        });

        it('falls back to the default transient ceiling when it is not configured', async () => {
            const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
            try {
                const { runtime } = createRuntime({}, { POLL_INTERVAL: 5000, POLL_MAX_INTERVAL: 300_000 });
                runtime.state.consecutiveFailedPolls = 10;
                expect(runtime.nextPollDelay()).toBe(Math.floor(0.999 * 30_000));
                expect(runtime.nextPollDelay(1000)).toBe(1000);
                runtime.state.consecutiveFailedPolls = 0;
                expect(runtime.nextPollDelay()).toBe(5000);
            } finally {
                random.mockRestore();
            }
        });
    });
});

describe('AgentRuntime push channel', () => {
    function fakePush(subscribed) {
        return {
            subscribed,
            telemetry: { state: subscribed ? 'subscribed' : 'idle', connects: 0, wakes: 0 },
            configure: vi.fn(),
            stop: vi.fn(),
        };
    }

    function pushRuntime(push, apiOverrides = {}, configOverrides = {}) {
        const registry = new CheckRegistry().register('fake', {
            capability: 'fake',
            budget: 'network',
            validate: (raw) => raw,
            handler: async (monitor) => ({ monitor_id: monitor.id, is_success: true, response_time_ms: 1 }),
        });
        const api = {
            getChecks: vi.fn().mockResolvedValue({ monitors: [] }),
            getAdhocChecks: vi.fn().mockResolvedValue({ monitors: [] }),
            close: vi.fn(),
            ...apiOverrides,
        };
        const runtime = new AgentRuntime({
            config: baseConfig({ ADHOC_POLL_INTERVAL: 10, ADHOC_PUSH_FALLBACK_INTERVAL: 60_000, ...configOverrides }),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api,
            resultQueue: {
                submitBatch: vi.fn().mockResolvedValue(true),
                flush: vi.fn().mockResolvedValue(true),
                dropOldest: vi.fn().mockReturnValue(0),
                size: 0,
                telemetry: { size: 0, bytes: 0, counters: {} },
            },
            version: 'test',
            push,
        });
        return { runtime, api };
    }

    it('fetches on-demand checks only when woken while subscribed', async () => {
        const { runtime, api } = pushRuntime(fakePush(true));
        const lane = runtime.runAdhocLoop();

        await vi.waitFor(() => expect(api.getAdhocChecks).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(api.getAdhocChecks).toHaveBeenCalledTimes(1);

        runtime.wakeAdhoc();
        await vi.waitFor(() => expect(api.getAdhocChecks).toHaveBeenCalledTimes(2));

        await runtime.shutdown('test');
        await lane;
    });

    it('keeps the one-second lane while push is down', async () => {
        const { runtime, api } = pushRuntime(fakePush(false));
        const lane = runtime.runAdhocLoop();

        await vi.waitFor(() => expect(api.getAdhocChecks.mock.calls.length).toBeGreaterThanOrEqual(3));

        await runtime.shutdown('test');
        await lane;
    });

    it('fetches again at once when woken during a fetch', async () => {
        let release;
        const first = new Promise((resolve) => { release = resolve; });
        const getAdhocChecks = vi.fn()
            .mockReturnValueOnce(first)
            .mockResolvedValue({ monitors: [] });
        const { runtime, api } = pushRuntime(fakePush(true), { getAdhocChecks });
        const lane = runtime.runAdhocLoop();

        await vi.waitFor(() => expect(api.getAdhocChecks).toHaveBeenCalledTimes(1));
        runtime.wakeAdhoc();
        release({ monitors: [] });
        await vi.waitFor(() => expect(api.getAdhocChecks).toHaveBeenCalledTimes(2));

        await runtime.shutdown('test');
        await lane;
    });

    it('hands the push settings of each poll to the channel and reports the subscription', async () => {
        const push = fakePush(true);
        const settings = { key: 'k', host: 'm0nitor.test', port: 443, scheme: 'https', path: '/ws', channel: 'private-probe-location.1' };
        const { runtime, api } = pushRuntime(push, {
            getChecks: vi.fn().mockResolvedValue({ monitors: [], push: settings }),
        });

        await runtime.pollOnce();
        expect(push.configure).toHaveBeenCalledWith(settings);
        expect(api.getChecks).toHaveBeenCalledWith(expect.objectContaining({ pushSubscribed: true }));
        expect(runtime.healthPayload().push).toEqual(push.telemetry);

        api.getChecks.mockResolvedValue({ monitors: [] });
        await runtime.pollOnce();
        expect(push.configure).toHaveBeenLastCalledWith(null);

        await runtime.shutdown('test');
        expect(push.stop).toHaveBeenCalled();
    });

    it('stays on polling without an API client that can sign push', () => {
        const { runtime } = createRuntime();
        expect(runtime.push).toBeNull();
    });

    it('can be switched off', () => {
        const { runtime } = pushRuntime(undefined, { authorizePush: vi.fn() }, { PUSH_ENABLED: false });
        expect(runtime.push).toBeNull();
    });
});

describe('AgentRuntime push telemetry', () => {
    function realPushRuntime() {
        const registry = new CheckRegistry();
        const api = {
            getChecks: vi.fn().mockResolvedValue({ monitors: [] }),
            getAdhocChecks: vi.fn().mockResolvedValue({ monitors: [] }),
            authorizePush: vi.fn(),
            close: vi.fn(),
        };
        const runtime = new AgentRuntime({
            config: baseConfig(),
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            registry,
            api,
            resultQueue: {
                submitBatch: vi.fn().mockResolvedValue(true),
                flush: vi.fn().mockResolvedValue(true),
                dropOldest: vi.fn().mockReturnValue(0),
                size: 0,
                telemetry: {
                    size: 12,
                    bytes: 48_213,
                    processing: false,
                    counters: {
                        enqueued: 120_432,
                        reported: 120_100,
                        dropped: 12,
                        retries: 31,
                        rejected: 2,
                        coalesced: 118_000,
                    },
                    last_successful_report: new Date().toISOString(),
                    last_report_failure: new Date().toISOString(),
                    retry_attempt: 0,
                    next_retry_at: null,
                },
            },
            version: '2.9.0',
        });
        return { runtime, api };
    }

    it('gives the push channel the console clock only once it is synced', async () => {
        const { runtime } = realPushRuntime();
        const serverNow = runtime.push.serverNow;
        expect(serverNow()).toBeNull();

        const now = Date.now();
        runtime.clock.observe(now + 5000, now - 20, now, 20);
        expect(runtime.clock.samples).toBeGreaterThan(0);
        expect(serverNow()).toBeGreaterThan(now + 4000);

        await runtime.shutdown('test');
    });

    it('keeps a fully populated health payload inside the header limit', async () => {
        const { runtime } = realPushRuntime();
        const now = Date.now();
        runtime.clock.observe(now + 5000, now - 20, now, 20);
        for (let i = 0; i < 2048; i++) runtime.startDelays.push((i * 7) % 900);
        runtime.state.scheduledChecks = 4_812_345;
        runtime.state.lateStarts = 1234;
        runtime.state.totalChecks = 4_812_345;

        const push = runtime.push;
        push.state = 'subscribed';
        push.counters = { connects: 14, disconnects: 13, wakes: 48_211 };
        push.subscribedAt = push.now() - 86_400_000;
        push.subscribeMs = 187;
        for (let i = 0; i < 120; i++) {
            push.rtt.push(18 + (i % 40));
            push.wakeDelay.push(40 + ((i * 13) % 700));
        }
        push.lastRttMs = 23;
        push.lastWakeDelayMs = 61;
        push.lastClose = { code: 1006, reason: 'x'.repeat(80), at: push.now() - 3_600_000 };
        push.lastError = 'pusher_error_4201';
        push.lastWakeAt = push.now() - 4000;

        const health = runtime.healthPayload();
        const json = JSON.stringify(health);
        const header = buildHealthHeader(health);

        expect(health.push).toMatchObject({
            state: 'subscribed',
            connects: 14,
            disconnects: 13,
            wakes: 48_211,
            subscribe_ms: 187,
            rtt_ms: { n: 120 },
            wake_delay_ms: { n: 120 },
            last_close: { code: 1006 },
            last_error: 'pusher_error_4201',
        });
        expect(header).toBe(Buffer.from(json).toString('base64url'));
        expect(header.length).toBeLessThanOrEqual(HEALTH_HEADER_MAX_CHARS);

        await runtime.shutdown('test');
    });
});
