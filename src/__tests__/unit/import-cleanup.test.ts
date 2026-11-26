// @vitest-environment node
/**
 * 识别任务与批次的到期处理（真实 SQLite）：到期后记录保留、不再提示未读，批次的整页图由定时任务清空；
 * 未到期、未结束的不受影响，旧版本按保留期删除任务后留下的空批次删除
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ prisma: undefined as PrismaClient | undefined }));

vi.mock('@/lib/prisma', () => ({ get prisma() { return mocks.prisma; } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import {
    purgeImportTasks, startImportCleanupScheduler, stripExpiredImportBatchImages,
} from '@/lib/import/import-cleanup';

const DAY = 24 * 60 * 60 * 1000;

let database: PrismaClient;
let directory: string;

beforeAll(async () => {
    // 只使用系统临时数据库，不接触开发或生产数据
    directory = mkdtempSync(join(tmpdir(), 'wrong-notebook-import-cleanup-test-'));
    const url = `file:${join(directory, 'test.db')}`;
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: url },
        stdio: 'pipe',
    });
    database = new PrismaClient({ datasources: { db: { url } } });
    await database.$queryRaw`PRAGMA journal_mode = WAL`;
    await database.$queryRaw`PRAGMA busy_timeout = 30000`;
    mocks.prisma = database;
}, 120000);

beforeEach(async () => {
    await database.importTask.deleteMany();
    await database.importBatch.deleteMany();
    await database.user.deleteMany();
    await database.user.createMany({ data: [
        { id: 'user-1', email: 'cleanup@example.com', password: 'test-only' },
        { id: 'user-2', email: 'other@example.com', password: 'test-only' },
    ] });
}, 30000);

afterAll(async () => {
    await database?.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 建一条任务记录，缺省为 user-1 的已保存任务 */
function task(id: string, overrides: Partial<Prisma.ImportTaskUncheckedCreateInput> = {}): Prisma.ImportTaskUncheckedCreateInput {
    return { id, userId: 'user-1', mode: 'auto', status: 'saved', imageData: '', ...overrides };
}

/** 建一个已开始的批次，开始时间与创建时间都是 at */
function batch(id: string, at: Date, overrides: Partial<Prisma.ImportBatchUncheckedCreateInput> = {}): Prisma.ImportBatchUncheckedCreateInput {
    return { id, userId: 'user-1', source: 'text', splitter: 'local', status: 'started', mode: 'auto', startedAt: at, createdAt: at, ...overrides };
}

/** 超过保留期（10 天前）的时间与当前时间 */
function dates() {
    const now = new Date();
    return { now, old: new Date(now.getTime() - 10 * DAY) };
}

describe('识别任务到期处理', () => {
    it('到期的已保存任务保留并标记已读；未到期、已读和未结束的任务不动', async () => {
        const { now, old } = dates();
        const recent = new Date(now.getTime() - 2 * DAY);
        await database.importTask.createMany({ data: [
            task('old-saved', { finishedAt: old, createdAt: old }),
            task('old-saved-read', { finishedAt: old, createdAt: old, readAt: old }),
            task('recent-saved', { finishedAt: recent, createdAt: recent }),
            task('old-review', { status: 'review', finishedAt: old, createdAt: old }),
            task('old-failed', { status: 'failed', finishedAt: old, createdAt: old }),
            task('old-analyzing', { status: 'analyzing', createdAt: old }),
            task('old-saving', { status: 'saving', createdAt: old }),
        ] });

        expect(await purgeImportTasks(now, 'user-1')).toEqual({ tasks: 1, batches: 0 });
        const rows = await database.importTask.findMany({ select: { id: true, status: true, readAt: true }, orderBy: { id: 'asc' } });
        // 记录全部保留，状态不变
        expect(rows.map((row) => [row.id, row.status])).toEqual([
            ['old-analyzing', 'analyzing'], ['old-failed', 'failed'], ['old-review', 'review'],
            ['old-saved', 'saved'], ['old-saved-read', 'saved'], ['old-saving', 'saving'], ['recent-saved', 'saved'],
        ]);
        const readAtOf = (id: string) => rows.find((row) => row.id === id)?.readAt;
        // 只有到期的未读记录被标记，时间就是本次处理的时间；原先已读的不变
        expect(readAtOf('old-saved')?.toISOString()).toBe(now.toISOString());
        expect(readAtOf('old-saved-read')?.toISOString()).toBe(old.toISOString());
        for (const id of ['old-review', 'old-failed', 'old-analyzing', 'old-saving', 'recent-saved']) expect(readAtOf(id)).toBeNull();
        // 再次执行没有可处理的
        expect(await purgeImportTasks(now, 'user-1')).toEqual({ tasks: 0, batches: 0 });
    });

    it('finishedAt 为空时按 updatedAt 判断', async () => {
        const { now, old } = dates();
        await database.importTask.create({ data: {
            ...task('old-saved-null-finish', { finishedAt: null, createdAt: old }),
            updatedAt: old,
        } });
        expect(await purgeImportTasks(now, 'user-1')).toEqual({ tasks: 1, batches: 0 });
        expect(await database.importTask.findUniqueOrThrow({ where: { id: 'old-saved-null-finish' } })).toMatchObject({
            status: 'saved',
            readAt: expect.any(Date),
        });
    });

    it('到期且全部入库的批次标记已读，整页图由定时任务清空，批次与任务保留；仍有题未入库的批次和草稿批次不动', async () => {
        const { now, old } = dates();
        await database.importBatch.createMany({ data: [
            batch('batch-open', old, { mode: 'review', imageData: 'page-open' }),
            batch('batch-done', old, { imageData: 'page-done' }),
            batch('batch-draft', old, { status: 'draft', startedAt: null, imageData: 'page-draft' }),
        ] });
        await database.importTask.createMany({ data: [
            task('batch-open-old', { batchId: 'batch-open', finishedAt: old, createdAt: old }),
            task('batch-open-review', { batchId: 'batch-open', status: 'review', createdAt: old }),
            task('batch-done-old', { batchId: 'batch-done', finishedAt: old, createdAt: old }),
        ] });
        const imageOf = async () => Object.fromEntries(
            (await database.importBatch.findMany({ select: { id: true, imageData: true } })).map((row) => [row.id, row.imageData]),
        );

        // 任务两道到期（分属两个批次），只有全部入库的 batch-done 标记已读
        expect(await purgeImportTasks(now, 'user-1')).toEqual({ tasks: 2, batches: 1 });
        const batches = await database.importBatch.findMany({ select: { id: true, readAt: true }, orderBy: { id: 'asc' } });
        expect(batches.map((row) => [row.id, row.readAt !== null])).toEqual([['batch-done', true], ['batch-draft', false], ['batch-open', false]]);
        // 列表请求里的到期处理不读整页图：图片原样还在
        expect(await imageOf()).toEqual({ 'batch-done': 'page-done', 'batch-draft': 'page-draft', 'batch-open': 'page-open' });

        expect(await stripExpiredImportBatchImages(now)).toEqual({ batches: 1 });
        expect(await imageOf()).toEqual({ 'batch-done': '', 'batch-draft': 'page-draft', 'batch-open': 'page-open' });
        // 记录都保留
        expect((await database.importBatch.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((row) => row.id))
            .toEqual(['batch-done', 'batch-draft', 'batch-open']);
        expect(await database.importTask.count()).toBe(3);
        // 再次执行没有可清的
        expect(await stripExpiredImportBatchImages(now)).toEqual({ batches: 0 });
    });

    it('开始时间未到保留期的已完成批次不清整页图，空批次不删除', async () => {
        const { now } = dates();
        const recent = new Date(now.getTime() - DAY);
        await database.importBatch.createMany({ data: [
            batch('fresh-done', recent, { imageData: 'page-fresh' }),
            batch('empty-fresh-batch', recent),
        ] });
        await database.importTask.createMany({ data: [task('fresh-done-task', { batchId: 'fresh-done', finishedAt: recent, createdAt: recent })] });

        expect(await purgeImportTasks(now, 'user-1')).toEqual({ tasks: 0, batches: 0 });
        expect(await stripExpiredImportBatchImages(now)).toEqual({ batches: 0 });
        const rows = await database.importBatch.findMany({ select: { id: true, imageData: true }, orderBy: { id: 'asc' } });
        expect(rows).toEqual([
            { id: 'empty-fresh-batch', imageData: '' },
            { id: 'fresh-done', imageData: 'page-fresh' },
        ]);
    });

    it('不给 userId 时处理所有用户；旧版本留下的到期空批次删除', async () => {
        const { now, old } = dates();
        await database.importBatch.create({ data: batch('empty-old-batch', old) });
        await database.importTask.createMany({ data: [
            task('u1-old', { finishedAt: old, createdAt: old }),
            task('u2-old', { userId: 'user-2', finishedAt: old, createdAt: old }),
            task('u2-fresh', { userId: 'user-2', finishedAt: now, createdAt: old }),
        ] });
        expect(await purgeImportTasks(now)).toEqual({ tasks: 2, batches: 0 });
        expect(await database.importTask.findMany({ select: { id: true, readAt: true }, orderBy: { id: 'asc' } })).toMatchObject([
            { id: 'u1-old', readAt: expect.any(Date) },
            { id: 'u2-fresh', readAt: null },
            { id: 'u2-old', readAt: expect.any(Date) },
        ]);
        expect(await database.importBatch.count()).toBe(0);
    });
});

describe('定时处理', () => {
    /** 启动调度器前重置全局标记，避免与其他用例共用状态 */
    function freshScheduler() {
        const globalState = globalThis as { __importCleanupStarted?: boolean };
        globalState.__importCleanupStarted = false;
    }

    it('启动一分钟后处理一次，之后每 6 小时一次，且重复启动不叠加定时器', async () => {
        vi.useFakeTimers();
        try {
            freshScheduler();
            // 真实 SQLite 中放置一条到期未读的已保存任务，和一个已全部入库、带着整页图的到期批次
            const old = new Date(Date.now() - 10 * DAY);
            await database.importBatch.create({ data: batch('scheduled-batch', old, { imageData: 'page' }) });
            await database.importTask.createMany({ data: [
                task('scheduled-old', { finishedAt: old, createdAt: old }),
                task('scheduled-batch-task', { batchId: 'scheduled-batch', finishedAt: old, createdAt: old }),
            ] });
            startImportCleanupScheduler();
            startImportCleanupScheduler();
            // 启动后只有待触发的首次处理；一分钟时执行并转成 6 小时周期定时器
            expect(vi.getTimerCount()).toBe(1);
            const taskRow = async () => database.importTask.findUniqueOrThrow({ where: { id: 'scheduled-old' } });
            expect((await taskRow()).readAt).toBeNull();
            await vi.advanceTimersByTimeAsync(60 * 1000);
            expect(vi.getTimerCount()).toBe(1);
            await vi.waitFor(async () => {
                expect((await taskRow()).readAt).not.toBeNull();
                expect((await database.importBatch.findUniqueOrThrow({ where: { id: 'scheduled-batch' } })).imageData).toBe('');
            });
            // 记录保留，不会被定时任务删除
            expect(await database.importTask.count()).toBe(2);
            expect(await database.importBatch.count()).toBe(1);
            await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
            expect(vi.getTimerCount()).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
