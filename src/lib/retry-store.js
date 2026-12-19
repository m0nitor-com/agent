import { lstatSync, readFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from './logger.js';

const FIELDS = ['monitor_id', 'family', 'slot_id', 'attempt_id', 'batch_token', 'scheduled_at', 'started_at',
    'is_success', 'status_code', 'response_time_ms', 'error_type'];
const MAX_AGE_MS = 120_000;

function compact(entry) {
    const result = entry?.result;
    if (!Number.isSafeInteger(result?.monitor_id) || result.monitor_id <= 0 || !result.slot_id
        || !Number.isSafeInteger(result.scheduled_at) || Math.abs(Date.now() - result.scheduled_at) > MAX_AGE_MS
        || typeof result.is_success !== 'boolean' || !Number.isSafeInteger(entry.enqueuedAt)
        || !Number.isSafeInteger(entry.retries) || entry.retries < 0 || entry.enqueuedAt > Date.now()
        || Date.now() - entry.enqueuedAt > MAX_AGE_MS) return null;
    return {
        result: Object.fromEntries(FIELDS.filter(key => ['string', 'number', 'boolean'].includes(typeof result[key]))
            .map(key => [key, result[key]])),
        retries: entry.retries,
        enqueuedAt: entry.enqueuedAt,
    };
}

/** Optional feature: an unusable directory disables persistence instead of stopping the agent. */
export function createRetryStore(directory, maxBytes) {
    if (!directory) return null;
    try {
        return new RetryStore(directory, maxBytes);
    } catch (error) {
        logger.warn({ code: typeof error?.code === 'string' ? error.code.slice(0, 40) : undefined },
            '[QUEUE] Retry storage disabled, RESULT_QUEUE_DIR is not a usable private directory');
        return null;
    }
}

// One private directory per probe. Never persist URLs, credentials, response bodies or diagnostics.
export class RetryStore {
    constructor(directory, maxBytes) {
        if (!isAbsolute(directory)) throw new Error('RESULT_QUEUE_DIR must be absolute');
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
            throw new Error('RESULT_QUEUE_DIR must be a private directory owned by the agent');
        }
        this.path = join(directory, 'pending-reports.json');
        this.maxBytes = maxBytes;
        this.healthy = true;
        this.writing = null;
        this.latest = null;
    }

    read() {
        try {
            const stat = lstatSync(this.path);
            if (!stat.isFile() || stat.size > this.maxBytes
                || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
                throw new Error('Invalid retry store');
            }
            return JSON.parse(readFileSync(this.path, 'utf8')).map(compact).filter(Boolean);
        } catch (error) {
            if (error.code !== 'ENOENT') this.failed();
            return [];
        }
    }

    failed() {
        if (!this.healthy) return;
        this.healthy = false;
        logger.warn('[QUEUE] Retry storage unavailable, retaining results in memory');
    }

    /** Resolves when pending writes are done, or after timeoutMs. Never rejects. */
    async settled(timeoutMs) {
        let timer;
        const limit = new Promise((resolve) => {
            timer = setTimeout(resolve, Math.max(0, Number(timeoutMs) || 0));
            timer.unref?.();
        });
        try {
            await Promise.race([Promise.resolve(this.writing).catch(() => {}), limit]);
        } finally {
            clearTimeout(timer);
        }
    }

    write(entries) {
        this.latest = entries;
        if (!this.writing) this.writing = Promise.resolve().then(() => this.drain());
        return this.writing;
    }

    async drain() {
        while (this.latest) {
            const entries = this.latest;
            this.latest = null;
            const temp = `${this.path}.${randomUUID()}.tmp`;
            try {
                const rows = [];
                let size = 2;
                for (let i = entries.length - 1; i >= 0; i--) {
                    const entry = compact(entries[i]);
                    if (!entry) continue;
                    const json = JSON.stringify(entry);
                    size += Buffer.byteLength(json) + 1;
                    if (size > this.maxBytes) break;
                    rows.push(json);
                }
                const file = await open(temp, 'wx', 0o600);
                try {
                    await file.writeFile(`[${rows.reverse().join(',')}]`);
                    await file.sync();
                } finally {
                    await file.close();
                }
                await rename(temp, this.path);
                this.healthy = true;
            } catch {
                await unlink(temp).catch(() => {});
                this.failed();
            }
        }
        this.writing = null;
    }
}
