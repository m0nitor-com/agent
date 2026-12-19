import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RetryStore, createRetryStore } from '../src/lib/retry-store.js';
import { logger } from '../src/lib/logger.js';
import { ResultQueue } from '../src/lib/result-queue.js';

describe('RetryStore', () => {
    it('recovers scheduled reports without diagnostic data across a restart', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'probe-retry-'));
        try {
            const store = new RetryStore(dir, 4096);
            const queue = new ResultQueue({}, { persistence: store });
            queue.enqueue({ monitor_id: 1, scheduled_at: Date.now(), slot_id: 'a', attempt_id: 'b', is_success: true, response_body_preview: 'private' });
            queue.stop();
            await store.writing;
            expect(readFileSync(store.path, 'utf8')).not.toContain('private');
            const next = new ResultQueue({}, { persistence: new RetryStore(dir, 4096) });
            next.stop();
            expect(next.size).toBe(1);
            expect(next.queue[0].result).toMatchObject({ monitor_id: 1, slot_id: 'a', attempt_id: 'b' });
            await store.write([{ result: next.queue[0].result, retries: 1, enqueuedAt: Date.now() - 600000 }]);
            expect(store.read()).toEqual([]);
            await store.write([{ result: { ...next.queue[0].result, scheduled_at: Date.now() - 600000 }, retries: 1, enqueuedAt: Date.now() }]);
            expect(store.read()).toEqual([]);
            rmSync(dir, { recursive: true, force: true });
            await store.write([]);
            expect(store.healthy).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('disables persistence instead of throwing for an unusable directory', () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
            expect(createRetryStore('', 4096)).toBeNull();
            expect(createRetryStore('relative/dir', 4096)).toBeNull();
            expect(createRetryStore(join(tmpdir(), 'probe-retry-missing-dir'), 4096)).toBeNull();
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });

    it('logs a failed write once until storage recovers', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'probe-retry-'));
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
            const store = new RetryStore(dir, 4096);
            rmSync(dir, { recursive: true, force: true });
            await store.write([]);
            await store.write([]);
            await store.write([]);
            expect(store.healthy).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
            mkdirSync(dir, { mode: 0o700 });
            await store.write([]);
            expect(store.healthy).toBe(true);
            rmSync(dir, { recursive: true, force: true });
            await store.write([]);
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('settled() waits for writes but never hangs or rejects', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'probe-retry-'));
        try {
            const store = new RetryStore(dir, 4096);
            await store.settled(10);
            store.writing = new Promise(() => {});
            const started = Date.now();
            await store.settled(20);
            expect(Date.now() - started).toBeLessThan(1000);
            store.writing = Promise.reject(new Error('boom'));
            await expect(store.settled(1000)).resolves.toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
