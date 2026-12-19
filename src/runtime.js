import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { computeNextPollDelay } from './lib/backoff.js';
import { executeWithContext } from './lib/execution-context.js';
import { FairScheduler } from './lib/fair-scheduler.js';
import { computeFullBudgets, normalizeBudgets } from './lib/budgets.js';
import { closeHttpCheckAgents, configureHttpCheckAgents } from './lib/http-agent-pool.js';
import { ReportCoalescer } from './lib/report-coalescer.js';
import { ResourceGovernor } from './lib/resource-governor.js';
import { EgressDetector } from './lib/egress-detect.js';
import { ClockSync } from './lib/clock.js';
import { DueSchedule, LatencyWindow } from './lib/due-schedule.js';
import { PushChannel } from './lib/push-channel.js';
import {
    ADHOC_PUSH_FALLBACK_INTERVAL_MS,
    CHECK_WATCHDOG_BUFFER_MS,
    DEFAULT_MONITOR_TIMEOUT_S,
    EVENT_LOOP_DELAY_RESOLUTION_MS,
    EVENT_LOOP_WINDOW_MS,
    GOVERNOR_TICK_INTERVAL_MS,
    HEALTH_RESPONSE_MAX_BYTES,
    HEALTH_UNHEALTHY_AFTER_FAILED_POLLS,
    MAX_MONITOR_TIMEOUT_S,
    MIN_MONITOR_TIMEOUT_S,
    POLL_TRANSIENT_MAX_INTERVAL_MS,
    POLL_WAKE_MIN_INTERVAL_MS,
    REPORT_COALESCE_IDLE_MS,
    REPORT_CONTRACT,
    REPORT_MAX_IN_FLIGHT,
    SCHEDULE_DELAY_WINDOW,
    SCHEDULE_LATE_START_MS,
    SETTLE_LOG_SAMPLE_RATE,
} from './lib/constants.js';

function safeError(error) {
    return {
        code: typeof error?.code === 'string' ? error.code.slice(0, 40) : undefined,
        status: Number.isInteger(error?.response?.status) ? error.response.status : undefined,
        name: typeof error?.name === 'string' ? error.name.slice(0, 40) : undefined,
    };
}

// Answers that stay the same on retry; everything else (network, 5xx, 429)
// is transient and backs off only briefly.
const PERSISTENT_POLL_STATUSES = new Set([403, 410, 422]);

function interruptibleDelay(ms, signal) {
    return new Promise((resolve) => {
        if (signal.aborted || ms <= 0) {
            resolve();
            return;
        }
        const timer = setTimeout(done, ms);
        timer.unref?.();
        function done() {
            signal.removeEventListener('abort', done);
            clearTimeout(timer);
            resolve();
        }
        signal.addEventListener('abort', done, { once: true });
    });
}

function monitorTimeoutMs(monitor) {
    const timeoutSeconds = Math.min(
        MAX_MONITOR_TIMEOUT_S,
        Math.max(MIN_MONITOR_TIMEOUT_S, Number(monitor.timeout) || DEFAULT_MONITOR_TIMEOUT_S),
    );
    return timeoutSeconds * 1000 + CHECK_WATCHDOG_BUFFER_MS;
}

export class AgentRuntime {
    constructor({ config, logger, registry, api, resultQueue, version, budgets = null, push = undefined }) {
        this.config = config;
        this.logger = logger;
        this.registry = registry;
        this.api = api;
        this.resultQueue = resultQueue;
        this.version = version;
        this.budgets = budgets;
        this.shutdownController = new AbortController();
        this.healthServer = null;
        this.loopPromise = null;
        this.currentPoll = null;
        this.adhocLoopPromise = null;
        // On-demand ids taken by either loop and not yet settled, so the main
        // poll (which still carries adhoc work for older consoles) never runs
        // a leg the fast lane already has.
        this.adhocInFlight = new Set();
        // Resolves the fast lane's current wait early (push wake-up).
        this.adhocWake = null;
        this.adhocWakePending = false;
        // Scheduled legs (monitor id + family) from receipt until the console
        // has acknowledged their report: waiting for their due time, running,
        // or with the report still in flight. A poll that returns such a leg
        // again skips it instead of running it twice.
        this.scheduledInFlight = new Set();
        this.clock = new ClockSync();
        this.dueSchedule = new DueSchedule({
            clock: this.clock,
            onDue: (entries) => this.startDue(entries),
        });
        this.startDelays = new LatencyWindow(SCHEDULE_DELAY_WINDOW);
        // Detached runs started by pollOnce(); shutdown waits for them.
        this.inFlightRuns = new Set();
        this.isPolling = false;
        // Early poll for a leg whose next slot is due before the regular one.
        this.wakePoll = null;
        this.wakePending = false;
        this.isShuttingDown = false;
        this.governorTimer = null;
        this.eventLoopDelay = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
        this.eventLoopDelay.enable();
        this.state = {
            consecutiveFailedPolls: 0,
            lastPollErrorPersistent: false,
            earlyPolls: 0,
            lastSuccessfulPollAt: null,
            lastPollAttemptAt: null,
            totalChecks: 0,
            checkFailures: 0,
            validationFailures: 0,
            pollOverlapSkips: 0,
            settleLogCounter: 0,
            scheduledChecks: 0,
            lateStarts: 0,
            skippedSlots: 0,
            active: { total: 0, network: 0, database: 0, diagnostic: 0 },
            queueDepth: 0,
            latestAvailableVersion: null,
            governorSaturated: false,
        };
        this.scheduler = new FairScheduler({
            total: config.CONCURRENCY_LIMIT,
            network: config.NETWORK_CONCURRENCY,
            database: config.DATABASE_CONCURRENCY,
            diagnostic: config.DIAGNOSTIC_CONCURRENCY,
            onStateChange: ({ active, queued }) => {
                this.state.active = active;
                this.state.queueDepth = queued;
            },
        });
        this.coalescer = new ReportCoalescer(resultQueue, {
            maxCount: config.REPORT_BATCH_MAX_SIZE,
            maxBytes: config.REPORT_BATCH_MAX_BYTES,
            idleMs: config.REPORT_COALESCE_IDLE_MS || REPORT_COALESCE_IDLE_MS,
            maxInFlight: config.REPORT_MAX_IN_FLIGHT || REPORT_MAX_IN_FLIGHT,
        });
        this.governor = new ResourceGovernor({
            baseLimits: {
                total: config.CONCURRENCY_LIMIT,
                network: config.NETWORK_CONCURRENCY,
                database: config.DATABASE_CONCURRENCY,
                diagnostic: config.DIAGNOSTIC_CONCURRENCY,
            },
            softRssBytes: config.SOFT_RSS_BYTES,
            hardRssBytes: config.HARD_RSS_BYTES,
            getEventLoopP99Ms: () => this.eventLoopDelay.percentile(99) / 1e6,
            getRssBytes: () => process.memoryUsage().rss,
            logger: this.logger,
            onLimitsChange: (limits, reason) => {
                this.scheduler.setLimits(limits);
                if (reason === 'rss_hard') {
                    this.scheduler.setPaused(true);
                } else if (this.governor.paused === false) {
                    this.scheduler.setPaused(false);
                }
            },
            onHardPressure: () => {
                this.state.governorSaturated = true;
                this.scheduler.setPaused(true);
                this.resultQueue.dropOldest?.(Math.max(1, Math.ceil(this.resultQueue.size * 0.1) || 1));
            },
            onRestore: () => {
                this.state.governorSaturated = false;
                this.scheduler.setPaused(false);
            },
        });
        this.egress = new EgressDetector({
            url: config.EGRESS_DETECT_URL,
            ttlMs: config.EGRESS_DETECT_TTL_MS,
            timeoutMs: config.EGRESS_DETECT_TIMEOUT_MS,
            enabled: config.EGRESS_DETECT !== false,
            skipSslVerify: config.SKIP_SSL_VERIFY === true,
            logger: this.logger,
        });
        this.push = push !== undefined ? push : this.createPushChannel();
    }

    /**
     * The websocket that wakes the fast lane. Null keeps the agent on plain
     * polling: switched off, no WebSocket in this runtime, or an API client
     * without push support.
     */
    createPushChannel() {
        if (this.config.PUSH_ENABLED === false || !PushChannel.supported()) return null;
        if (typeof this.api?.authorizePush !== 'function') return null;
        return new PushChannel({
            authorize: ({ socketId, channel }) => this.api.authorizePush({
                socketId,
                channel,
                signal: this.shutdownController.signal,
            }),
            onWork: () => this.wakeAdhoc(),
            onStateChange: (subscribed) => {
                this.logger.info(
                    { subscribed },
                    subscribed ? '[PUSH] Subscribed, on-demand checks arrive by push' : '[PUSH] Push channel down, polling for on-demand checks',
                );
                // Catch up on anything queued while the channel changed state,
                // and switch the fast lane to the matching interval right away.
                this.wakeAdhoc();
            },
            logger: this.logger,
            version: this.version,
            serverNow: () => (this.clock.samples > 0 ? this.clock.serverNow() : null),
        });
    }

    validateConfiguration() {
        const positive = [
            'POLL_INTERVAL',
            'POLL_MAX_INTERVAL',
            'CONCURRENCY_LIMIT',
            'NETWORK_CONCURRENCY',
            'DATABASE_CONCURRENCY',
            'DIAGNOSTIC_CONCURRENCY',
            'RESULT_QUEUE_MAX_BYTES',
            'REPORT_BATCH_MAX_BYTES',
            'SHUTDOWN_FLUSH_TIMEOUT',
        ];
        for (const key of positive) {
            if (!Number.isFinite(this.config[key]) || this.config[key] < 1) {
                throw new Error(`${key} must be a positive number`);
            }
        }
        if (this.config.POLL_MAX_INTERVAL < this.config.POLL_INTERVAL) {
            throw new Error('POLL_MAX_INTERVAL must be greater than or equal to POLL_INTERVAL');
        }
        if (this.config.HARD_RSS_BYTES <= this.config.SOFT_RSS_BYTES) {
            throw new Error('HARD_RSS_BYTES must be greater than SOFT_RSS_BYTES');
        }
    }

    applyRemoteBudgets(remote) {
        if (!remote || typeof remote !== 'object' || remote.profile !== 'full') return;
        const detected = this.budgets?.detected;
        if (!detected?.cpus || !detected?.memoryGiB) return;

        const next = normalizeBudgets(computeFullBudgets(
            detected.cpus,
            detected.memoryGiB,
            detected.memoryBytes,
            remote,
        ));
        const signature = [
            next.total,
            next.network,
            next.database,
            next.diagnostic,
            next.httpMaxSockets,
            next.httpMaxFreeSockets,
        ].join(':');
        if (signature === this.remoteBudgetSignature) return;
        this.remoteBudgetSignature = signature;

        this.governor?.setBaseLimits({
            total: next.total,
            network: next.network,
            database: next.database,
            diagnostic: next.diagnostic,
        }, {
            softRssBytes: next.softRssBytes,
            hardRssBytes: next.hardRssBytes,
        });
        configureHttpCheckAgents({
            maxSockets: next.httpMaxSockets,
            maxFreeSockets: next.httpMaxFreeSockets,
        });
        this.logger?.info({
            total: next.total,
            network: next.network,
            database: next.database,
            diagnostic: next.diagnostic,
            http_max_sockets: next.httpMaxSockets,
            cpus: detected.cpus,
            memory_gib: detected.memoryGiB,
        }, '[AGENT] Applied budgets from the console');
    }

    async executeCheck(monitor) {
        const result = await this.runHandler(monitor);
        // Slot fields let the console drop a duplicate and measure start delay.
        if (monitor.slot_id) result.slot_id = monitor.slot_id;
        if (monitor.attempt_id) result.attempt_id = monitor.attempt_id;
        if (monitor.id > 0 && result.is_success && ['http', 'https'].includes(monitor.type)) {
            delete result.response_headers;
            delete result.response_body_preview;
        }
        if (Number.isFinite(monitor.due_at)) result.scheduled_at = monitor.due_at;
        if (Number.isFinite(monitor.startedAt)) result.started_at = monitor.startedAt;
        return result;
    }

    async runHandler(monitor) {
        const entry = this.registry.get(monitor.type);
        if (!entry) {
            return {
                monitor_id: monitor.id,
                is_success: false,
                error_type: 'unsupported',
                error_message: `Monitor type ${monitor.type} is not supported`,
            };
        }

        const result = await executeWithContext({
            monitor,
            handler: entry.handler,
            timeoutMs: monitorTimeoutMs(monitor),
            logger: this.logger,
            parentSignal: this.shutdownController.signal,
        });

        if (monitor.batch_token) result.batch_token = monitor.batch_token;
        if (result.family == null && monitor.family) result.family = monitor.family;
        return result;
    }

    logSettled(result) {
        this.state.settleLogCounter++;
        const sampleHit = this.state.settleLogCounter % SETTLE_LOG_SAMPLE_RATE === 0;
        const payload = {
            monitor_id: result?.monitor_id,
            success: result?.is_success === true,
            response_time_ms: result?.response_time_ms || 0,
            error_type: result?.error_type || null,
        };
        if (sampleHit) {
            this.logger.info(payload, '[CHECK] Settled');
        } else {
            this.logger.debug(payload, '[CHECK] Settled');
        }
    }

    async pollOnce() {
        if (this.isPolling || this.isShuttingDown) {
            this.state.pollOverlapSkips++;
            return null;
        }
        this.isPolling = true;
        this.state.lastPollAttemptAt = new Date();
        let data = null;
        let taken = false;

        try {
            // Non-blocking: refresh cached public egress IPs for the allowlist.
            this.egress.maybeRefresh(this.shutdownController.signal);

            data = await this.api.getChecks({
                signal: this.shutdownController.signal,
                health: this.healthPayload(),
                pushSubscribed: this.push?.subscribed === true,
                // Read first: serverNow() itself notices a host clock jump.
                serverNow: () => {
                    const now = this.clock.serverNow();
                    return this.clock.samples > 0 ? now : null;
                },
            });
            this.state.consecutiveFailedPolls = 0;
            this.state.lastSuccessfulPollAt = new Date();
            if (data?.timing) {
                this.clock.observe(
                    Number(data.server_time),
                    data.timing.sentAt,
                    data.timing.receivedAt,
                    data.timing.monotonicRttMs,
                );
            }

            this.applyRemoteBudgets(data.worker?.budgets);
            // No push block (older console, push off) closes the channel.
            this.push?.configure(data?.push ?? null);

            if (data.worker?.latest_version && data.worker.latest_version !== this.version) {
                if (this.state.latestAvailableVersion !== data.worker.latest_version) {
                    this.state.latestAvailableVersion = data.worker.latest_version;
                    this.logger.warn({
                        available_version: data.worker.latest_version,
                        current_version: this.version,
                    }, '[UPDATE] A newer agent version is available');
                }
            }

            const monitors = this.validateMonitors(data.monitors);
            if (monitors.length === 0) return data.poll_after_ms || null;

            this.logger.info({
                checks: monitors.length,
                location: data.location?.code,
            }, '[POLL] Received checks');

            // Legs with a due time wait in the local schedule and start on
            // time. Legs without one (older console, on-demand work) run now.
            const now = [];
            for (const monitor of monitors) {
                if (monitor.id > 0 && Number.isFinite(monitor.due_at)) {
                    this.scheduledInFlight.add(AgentRuntime.legKey(monitor));
                    this.dueSchedule.add(monitor.due_at, monitor);
                } else {
                    now.push(monitor);
                }
            }
            taken = true;
            if (now.length > 0) this.launch(now);
            return data.poll_after_ms || null;
        } catch (error) {
            // An answer that arrived but was not taken up leaves its legs
            // leased to this poll on the console. Named as given up, the next
            // poll gets them back instead of waiting out the lease.
            if (!taken && data?.timing?.pollId) this.api.rememberAbandonedPoll?.(data.timing.pollId);
            if (this.isShuttingDown || this.shutdownController.signal.aborted) return null;
            this.state.consecutiveFailedPolls++;
            this.state.lastPollErrorPersistent = PERSISTENT_POLL_STATUSES.has(error.response?.status);
            if (error.response?.status === 401) {
                error.fatalAuthentication = true;
            }
            this.logger.error({
                failures: this.state.consecutiveFailedPolls,
                ...safeError(error),
            }, '[POLL] Poll cycle failed');
            throw error;
        } finally {
            this.isPolling = false;
        }
    }

    /** Resolves once every run started by pollOnce() has settled. */
    async idle() {
        while (this.inFlightRuns.size > 0) {
            await Promise.allSettled([...this.inFlightRuns]);
        }
    }

    static legKey(monitor) {
        return `${monitor?.id}:${monitor?.family || ''}`;
    }

    validateMonitors(rawMonitors) {
        const monitors = [];
        for (const raw of Array.isArray(rawMonitors) ? rawMonitors : []) {
            // Negative id = on-demand leg; skip one the other loop already runs.
            if (raw?.id < 0 && this.adhocInFlight.has(raw.id)) continue;
            // A scheduled leg still queued or running from an earlier poll.
            if (raw?.id > 0 && this.scheduledInFlight.has(AgentRuntime.legKey(raw))) continue;
            const validated = this.registry.validate(raw);
            if (validated.ok) {
                monitors.push(validated.monitor);
            } else {
                this.state.validationFailures++;
                this.logger.warn({
                    monitor_id: raw?.id,
                    type: typeof raw?.type === 'string' ? raw.type.slice(0, 30) : null,
                }, '[VALIDATOR] Skipping invalid monitor');
            }
        }
        return monitors;
    }

    /** Run detached; a slow check never holds back a poll. Shutdown waits. */
    launch(monitors, { flush = true } = {}) {
        const run = this.runMonitors(monitors, { flush }).catch((error) => {
            this.logger.warn(safeError(error), '[POLL] Run failed');
        });
        this.inFlightRuns.add(run);
        void run.finally(() => this.inFlightRuns.delete(run));
        return run;
    }

    /**
     * A leg is handed out again only after the console has its report. When
     * the check ran close to its interval (a timeout, a slow target), the next
     * slot is already due at that point and waiting for the regular poll made
     * it start late, a little more on every run. Poll right away instead.
     */
    pollIfNextSlotIsDue(monitor) {
        const intervalMs = Number(monitor?.interval_seconds) * 1000;
        if (!(intervalMs > 0) || !Number.isFinite(monitor?.due_at)) return;
        const nextDueAt = monitor.due_at + intervalMs;
        if (nextDueAt - this.clock.serverNow() < this.config.POLL_INTERVAL) this.requestPoll();
    }

    requestPoll() {
        if (this.isShuttingDown) return;
        if (this.wakePoll) {
            this.wakePoll();
        } else {
            // A poll is running and may have missed the report: poll once more.
            this.wakePending = true;
        }
    }

    /**
     * Wait before the next poll. requestPoll() shortens the wait, but never
     * below POLL_WAKE_MIN_INTERVAL_MS after the previous poll and never while
     * the console is failing (backoff wins).
     */
    waitForNextPoll(ms) {
        const signal = this.shutdownController.signal;
        return new Promise((resolve) => {
            if (signal.aborted || ms <= 0) {
                this.wakePending = false;
                resolve();
                return;
            }
            let deadline = Date.now() + ms;
            let timer = null;
            let woken = false;
            const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', finish);
                this.wakePoll = null;
                if (woken) this.state.earlyPolls++;
                resolve();
            };
            const arm = () => {
                clearTimeout(timer);
                timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
                timer.unref?.();
            };
            this.wakePoll = () => {
                if (this.state.consecutiveFailedPolls > 0) return;
                const lastPollAt = this.state.lastPollAttemptAt?.getTime() ?? 0;
                const target = Math.max(Date.now(), lastPollAt + POLL_WAKE_MIN_INTERVAL_MS);
                if (target >= deadline) return;
                deadline = target;
                woken = true;
                arm();
            };
            signal.addEventListener('abort', finish, { once: true });
            arm();
            if (this.wakePending) {
                this.wakePending = false;
                this.wakePoll();
            }
        });
    }

    /** Timer callback of the local schedule: start every leg now due. */
    startDue(entries) {
        if (this.isShuttingDown) return;
        const serverNow = this.clock.serverNow();
        const monitors = [];
        for (const { dueAt, item } of entries) {
            const lateBy = serverNow - dueAt;
            // A leg so late that its next slot has begun is skipped, not run
            // twice in a row; the console hands out the current slot instead.
            const intervalMs = Number(item.interval_seconds) * 1000;
            if (intervalMs > 0 && lateBy >= intervalMs) {
                this.state.skippedSlots++;
                this.scheduledInFlight.delete(AgentRuntime.legKey(item));
                continue;
            }
            monitors.push(item);
        }
        // No forced flush: runs start spread over the interval, and the
        // coalescing window gathers their results into shared requests.
        if (monitors.length > 0) this.launch(monitors, { flush: false });
    }

    async runMonitors(monitors, { flush = true } = {}) {
        const adhocIds = monitors.filter((m) => m.id < 0).map((m) => m.id);
        adhocIds.forEach((id) => this.adhocInFlight.add(id));
        const legKeys = monitors.filter((m) => m.id > 0).map((m) => AgentRuntime.legKey(m));
        legKeys.forEach((key) => this.scheduledInFlight.add(key));
        const held = new Set(legKeys);
        const release = (monitor) => {
            const key = AgentRuntime.legKey(monitor);
            if (!held.delete(key)) return;
            this.scheduledInFlight.delete(key);
            this.pollIfNextSlotIsDue(monitor);
        };
        try {
            await this.scheduler.run(
                monitors,
                (monitor) => this.registry.budgetFor(monitor.type),
                (monitor) => {
                    // Measured when the check really starts, after any queueing.
                    monitor.startedAt = Math.round(this.clock.serverNow());
                    if (monitor.id > 0 && Number.isFinite(monitor.due_at)) {
                        const delay = monitor.startedAt - monitor.due_at;
                        this.state.scheduledChecks++;
                        this.startDelays.push(Math.max(0, delay));
                        if (delay > SCHEDULE_LATE_START_MS) this.state.lateStarts++;
                    }
                    return this.executeCheck(monitor);
                },
                {
                    onResult: (result, index) => {
                        const settled = monitors[index];
                        this.state.totalChecks++;
                        if (!result?.is_success) this.state.checkFailures++;
                        this.logSettled(result);
                        // The leg stays occupied until its report request has
                        // finished, so no poll in between can fetch it again.
                        this.coalescer.push(result, {
                            signal: this.shutdownController.signal,
                            onSettled: settled?.id > 0 ? () => release(settled) : undefined,
                        });
                        // Someone is watching an on-demand leg live: send now,
                        // not after the coalescing window.
                        if (result?.monitor_id < 0) this.coalescer.scheduleFlush({ signal: this.shutdownController.signal });
                    },
                },
            );
            if (flush) await this.coalescer.flush({ signal: this.shutdownController.signal });
        } finally {
            // Normally each leg is released when its report request finishes.
            // A run that ends early (shutdown) must not leave legs locked.
            if (this.isShuttingDown) held.forEach((key) => this.scheduledInFlight.delete(key));
            // Held a little past completion: a main poll fetched before the
            // report landed may still carry the id.
            const release = setTimeout(() => adhocIds.forEach((id) => this.adhocInFlight.delete(id)), 30_000);
            release.unref?.();
        }
    }

    /**
     * Fast lane: pick up on-demand checks within a second, independent of the
     * main cycle (which waits for every scheduled check before polling again).
     * Each batch runs detached, so a slow target never delays the next pickup.
     * A console without /workers/adhoc answers 404 once and the lane retires;
     * adhoc work then still arrives through the main poll.
     *
     * While the push channel is subscribed the console wakes the lane when
     * work is queued, so it only polls on the slow fallback interval.
     */
    async runAdhocLoop() {
        const interval = this.config.ADHOC_POLL_INTERVAL;
        if (!(interval > 0) || typeof this.api.getAdhocChecks !== 'function') return;

        let failures = 0;
        while (!this.isShuttingDown) {
            this.adhocWakePending = false;
            try {
                const data = await this.api.getAdhocChecks({ signal: this.shutdownController.signal });
                failures = 0;
                const monitors = this.validateMonitors(data?.monitors);
                if (monitors.length > 0) {
                    this.runMonitors(monitors).catch((error) => {
                        this.logger.warn(safeError(error), '[ADHOC] Run failed');
                    });
                }
            } catch (error) {
                if (this.isShuttingDown) return;
                const status = error?.response?.status;
                if (status === 404 || status === 401) {
                    this.logger.info({ status }, '[ADHOC] Fast lane unavailable, using main poll only');
                    return;
                }
                failures++;
            }
            if (failures > 0) {
                await interruptibleDelay(
                    computeNextPollDelay(interval, this.config.POLL_MAX_INTERVAL, failures),
                    this.shutdownController.signal,
                );
                continue;
            }
            // Woken while this fetch was running: the work may have been
            // queued after the console answered, so fetch once more now.
            if (this.adhocWakePending) continue;
            await this.waitForAdhoc(this.push?.subscribed ? this.adhocPushFallbackInterval() : interval);
        }
    }

    adhocPushFallbackInterval() {
        const fallback = this.config.ADHOC_PUSH_FALLBACK_INTERVAL;
        return Number.isFinite(fallback) && fallback > 0 ? fallback : ADHOC_PUSH_FALLBACK_INTERVAL_MS;
    }

    /** Wait for the fast lane's next tick; wakeAdhoc() ends the wait early. */
    waitForAdhoc(ms) {
        const signal = this.shutdownController.signal;
        return new Promise((resolve) => {
            if (signal.aborted || ms <= 0) {
                resolve();
                return;
            }
            const timer = setTimeout(done, ms);
            timer.unref?.();
            this.adhocWake = done;
            signal.addEventListener('abort', done, { once: true });
            function done() {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            }
        }).finally(() => {
            this.adhocWake = null;
        });
    }

    wakeAdhoc() {
        this.adhocWakePending = true;
        this.adhocWake?.();
    }

    async runLoop() {
        while (!this.isShuttingDown) {
            let pollHint = null;
            try {
                this.currentPoll = this.pollOnce();
                pollHint = await this.currentPoll;
            } catch (error) {
                if (error.fatalAuthentication) throw error;
            } finally {
                this.currentPoll = null;
            }

            const delay = this.nextPollDelay(pollHint);
            await this.waitForNextPoll(delay);
        }
    }

    nextPollDelay(pollHint = null) {
        const transientCap = this.config.POLL_TRANSIENT_MAX_INTERVAL > 0
            ? this.config.POLL_TRANSIENT_MAX_INTERVAL
            : POLL_TRANSIENT_MAX_INTERVAL_MS;
        const maxInterval = this.state.lastPollErrorPersistent
            ? this.config.POLL_MAX_INTERVAL
            : Math.max(this.config.POLL_INTERVAL, Math.min(this.config.POLL_MAX_INTERVAL, transientCap));
        const backoff = computeNextPollDelay(
            this.config.POLL_INTERVAL,
            maxInterval,
            this.state.consecutiveFailedPolls,
        );
        return Number.isFinite(pollHint)
            ? Math.max(250, Math.min(backoff, pollHint))
            : backoff;
    }

    healthPayload() {
        const memory = process.memoryUsage();
        const failedPolls = this.state.consecutiveFailedPolls;
        const governor = this.governor.telemetry();
        const saturated = this.state.governorSaturated
            || governor.saturated
            || (this.state.queueDepth > 0
                && this.state.active.total >= this.scheduler.limits.total);
        const healthy = !this.isShuttingDown
            && failedPolls < HEALTH_UNHEALTHY_AFTER_FAILED_POLLS;
        return {
            status: healthy ? 'ok' : 'unhealthy',
            version: this.version,
            contract_version: REPORT_CONTRACT,
            schedule: {
                pending: this.dueSchedule.size,
                held_legs: this.scheduledInFlight.size,
                started: this.state.scheduledChecks,
                late_starts: this.state.lateStarts,
                skipped_slots: this.state.skippedSlots,
                early_polls: this.state.earlyPolls,
                start_delay_ms: this.startDelays.percentiles(),
                clock: this.clock.telemetry,
            },
            uptime_seconds: Math.floor(process.uptime()),
            shutting_down: this.isShuttingDown,
            active_checks: { ...this.state.active },
            check_queue_depth: this.state.queueDepth,
            result_queue: this.resultQueue.telemetry,
            report_coalescer: this.coalescer.telemetry,
            governor,
            saturated,
            memory: {
                rss_bytes: memory.rss,
                heap_used_bytes: memory.heapUsed,
                heap_total_bytes: memory.heapTotal,
                external_bytes: memory.external,
            },
            event_loop: {
                mean_delay_ms: Number((this.eventLoopDelay.mean / 1e6).toFixed(3)),
                p99_delay_ms: Number((this.eventLoopDelay.percentile(99) / 1e6).toFixed(3)),
                max_delay_ms: Number((this.eventLoopDelay.max / 1e6).toFixed(3)),
            },
            active_handles: process._getActiveHandles?.().length ?? null,
            last_successful_poll: this.state.lastSuccessfulPollAt?.toISOString() || null,
            last_poll_attempt: this.state.lastPollAttemptAt?.toISOString() || null,
            consecutive_failed_polls: failedPolls,
            counters: {
                total_checks: this.state.totalChecks,
                failed_checks: this.state.checkFailures,
                validation_failures: this.state.validationFailures,
                poll_overlap_skips: this.state.pollOverlapSkips,
            },
            budgets: {
                cpus: this.budgets?.detected?.cpus ?? null,
                memory_bytes: this.budgets?.detected?.memoryBytes ?? null,
                total: governor.base?.total ?? null,
                network: governor.base?.network ?? null,
                database: governor.base?.database ?? null,
                diagnostic: governor.base?.diagnostic ?? null,
                sockets: this.config.HTTP_MAX_SOCKETS ?? null,
                soft_rss_bytes: governor.soft_rss_bytes ?? null,
                hard_rss_bytes: governor.hard_rss_bytes ?? null,
                effective_total: governor.effective?.total ?? null,
                reduction_steps: governor.reduction_steps ?? 0,
            },
            egress: this.egress.snapshot(),
            push: this.push?.telemetry ?? null,
        };
    }

    startHealthServer() {
        this.healthServer = http.createServer((req, res) => {
            if (req.url !== '/health' && req.url !== '/healthz') {
                res.writeHead(404);
                res.end();
                return;
            }
            const payload = this.healthPayload();
            const body = JSON.stringify(payload);
            if (Buffer.byteLength(body) > HEALTH_RESPONSE_MAX_BYTES) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end('{"status":"unhealthy","error":"health_payload_limit"}');
                return;
            }
            res.writeHead(payload.status === 'ok' ? 200 : 503, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
            });
            res.end(body);
        });
        this.healthServer.listen(this.config.HEALTH_PORT, () => {
            this.logger.info({ port: this.config.HEALTH_PORT }, '[HEALTH] Health endpoint listening');
        });
    }

    startGovernor() {
        if (this.governorTimer) return;
        this.eventLoopWindowStarted = Date.now();
        this.governorTimer = setInterval(() => {
            if (this.isShuttingDown) return;
            this.governor.tick({ queued: this.state.queueDepth });
            const now = Date.now();
            if (now - this.eventLoopWindowStarted >= EVENT_LOOP_WINDOW_MS) {
                this.eventLoopDelay.reset();
                this.eventLoopWindowStarted = now;
            }
        }, GOVERNOR_TICK_INTERVAL_MS);
        this.governorTimer.unref?.();
    }

    async start() {
        this.validateConfiguration();
        this.startHealthServer();
        this.startGovernor();
        this.egress.maybeRefresh(this.shutdownController.signal);
        this.logger.info({
            version: this.version,
            sku: this.budgets?.sku || null,
            resources: this.budgets?.detected || null,
            egress_detect: this.config.EGRESS_DETECT !== false,
            concurrency: {
                total: this.config.CONCURRENCY_LIMIT,
                network: this.config.NETWORK_CONCURRENCY,
                database: this.config.DATABASE_CONCURRENCY,
                diagnostic: this.config.DIAGNOSTIC_CONCURRENCY,
            },
            http_pool: {
                max_sockets: this.config.HTTP_MAX_SOCKETS,
                max_free_sockets: this.config.HTTP_MAX_FREE_SOCKETS,
            },
            queue: {
                max_entries: this.config.RESULT_QUEUE_MAX_ENTRIES,
                max_bytes: this.config.RESULT_QUEUE_MAX_BYTES,
                batch_size: this.config.REPORT_BATCH_MAX_SIZE,
                batch_bytes: this.config.REPORT_BATCH_MAX_BYTES,
            },
            governor: {
                soft_rss_bytes: this.config.SOFT_RSS_BYTES,
                hard_rss_bytes: this.config.HARD_RSS_BYTES,
            },
        }, '[AGENT] Started');
        this.adhocLoopPromise = this.runAdhocLoop();
        this.loopPromise = this.runLoop();
        return this.loopPromise;
    }

    async shutdown(reason = 'signal') {
        if (this.isShuttingDown) return;
        this.isShuttingDown = true;
        this.logger.info({ reason }, '[AGENT] Graceful shutdown started');
        this.shutdownController.abort(new Error(`Agent shutdown: ${reason}`));
        this.push?.stop();
        // Legs not started yet are simply not run; the console lease expires
        // and another probe or the next start picks them up.
        for (const { item } of this.dueSchedule.stop()) {
            this.scheduledInFlight.delete(AgentRuntime.legKey(item));
        }

        if (this.governorTimer) {
            clearInterval(this.governorTimer);
            this.governorTimer = null;
        }
        this.coalescer.stop();
        if (this.healthServer) {
            await new Promise((resolve) => this.healthServer.close(resolve));
        }
        if (this.currentPoll) {
            try { await this.currentPoll; } catch { /* poll error already recorded */ }
        }
        // Runs are detached from the poll; let in-flight checks settle
        // (the shutdown signal aborts them) so their results can be flushed.
        if (this.inFlightRuns.size > 0) {
            await Promise.allSettled([...this.inFlightRuns]);
        }
        if (this.adhocLoopPromise) {
            try { await this.adhocLoopPromise; } catch { /* loop errors already logged */ }
        }
        await this.coalescer.flush({ signal: AbortSignal.timeout?.(this.config.SHUTDOWN_FLUSH_TIMEOUT) });
        this.coalescer.close();
        const flushed = await this.resultQueue.flush(this.config.SHUTDOWN_FLUSH_TIMEOUT);
        closeHttpCheckAgents();
        this.api.close();
        this.eventLoopDelay.disable();
        this.logger.info({
            result_flush_complete: flushed,
            remaining_results: this.resultQueue.size,
        }, '[AGENT] Graceful shutdown complete');
    }
}
