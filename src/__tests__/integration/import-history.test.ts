// @vitest-environment node
/**
 * 导入历史（真实 SQLite）：单题任务与多题批次（含没处理完的）合并后按创建时间倒序分页，不重不漏；
 * 「识别任务」页列出的每一条都在其中；只能看到自己的记录
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    prisma: undefined as PrismaClient | undefined,
    session: { user: { id: 'user-1', email: 'history@example.com', role: 'user' }, expires: '2099-01-01' } as {
        user: { id: string; email: string; role: string };
        expires: string;
    },
}));

vi.mock('@/lib/prisma', () => ({ get prisma() { return mocks.prisma; } }));
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => mocks.session) }));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/ai', () => ({ getAIService: () => ({}) }));
vi.mock('@/lib/ai/tag-service', () => ({ getNotebookCandidateTags: vi.fn(async () => undefined) }));
vi.mock('@/lib/mastery', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/mastery')>()),
    scheduleMasteryEvaluation: vi.fn(),
}));

import { GET as LIST } from '@/app/api/import-tasks/route';
import { GET as HISTORY } from '@/app/api/import-tasks/history/route';
import { IMPORT_HISTORY_PAGE_SIZE } from '@/lib/import/import-history';

/** 用例里用到的历史页字段 */
interface Page {
    tasks: Array<{ id: string; status: string; createdAt: string; errorItemId: string | null }>;
    batches: Array<{ id: string; phase: string; createdAt: string; counts: { total: number; saved: number } }>;
    next: string | null;
}

let database: PrismaClient;
let directory: string;
const BASE = Date.parse('2026-11-01T00:00:00.000Z');

/** 请求导入历史，返回状态码与解析后的页面 */
async function history(before?: string): Promise<{ status: number; page: Page }> {
    const response = await HISTORY(new Request(`http://localhost/api/import-tasks/history${before ? `?before=${encodeURIComponent(before)}` : ''}`));
    return { status: response.status, page: await response.json() as Page };
}
const at = (offset: number) => new Date(BASE + offset);

/** 建一条已保存的单题任务 */
function savedTask(id: string, createdAt: Date, overrides: Partial<Prisma.ImportTaskUncheckedCreateInput> = {}): Prisma.ImportTaskUncheckedCreateInput {
    return { id, userId: 'user-1', mode: 'auto', status: 'saved', imageData: '', finishedAt: createdAt, createdAt, ...overrides };
}
/** 建一个已开始的批次 */
function startedBatch(id: string, createdAt: Date, overrides: Partial<Prisma.ImportBatchUncheckedCreateInput> = {}): Prisma.ImportBatchUncheckedCreateInput {
    return { id, userId: 'user-1', source: 'text', splitter: 'local', status: 'started', mode: 'auto', startedAt: createdAt, createdAt, ...overrides };
}

/** 把一页里的任务与批次按创建时间、编号倒序合并成编号列表（与历史页的排法一致） */
function idsOf(page: Page): string[] {
    return [
        ...page.tasks.map((task) => ({ id: task.id, at: Date.parse(task.createdAt) })),
        ...page.batches.map((batch) => ({ id: batch.id, at: Date.parse(batch.createdAt) })),
    ].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).map((entry) => entry.id);
}

beforeAll(async () => {
    // 只使用系统临时数据库，不接触开发或生产数据
    directory = mkdtempSync(join(tmpdir(), 'wrong-notebook-import-history-test-'));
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
    mocks.session = { user: { id: 'user-1', email: 'history@example.com', role: 'user' }, expires: '2099-01-01' };
    await database.importTask.deleteMany();
    await database.importBatch.deleteMany();
    await database.user.deleteMany();
    await database.user.createMany({ data: [
        { id: 'user-1', email: 'history@example.com', password: 'test-only' },
        { id: 'user-2', email: 'other@example.com', password: 'test-only' },
    ] });
}, 30000);

afterAll(async () => {
    await database?.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('导入历史', () => {
    it('没有已完成的导入时为空页', async () => {
        expect((await history()).page).toEqual({ tasks: [], batches: [], next: null });
    });

    it('单题任务与批次合并后按创建时间倒序分页，不重不漏', async () => {
        // 20 个单题任务与 20 个批次交错创建，共 40 条：任务占奇数秒，批次占偶数秒
        await database.importTask.createMany({ data: Array.from({ length: 20 }, (_, index) => savedTask(`t${String(index).padStart(2, '0')}`, at((2 * index + 1) * 1000))) });
        await database.importBatch.createMany({ data: Array.from({ length: 20 }, (_, index) => startedBatch(`b${String(index).padStart(2, '0')}`, at(2 * index * 1000))) });
        /** 创建时间从晚到早的编号：第 39 秒到第 0 秒，奇数秒是任务，偶数秒是批次 */
        const expected = Array.from({ length: 40 }, (_, second) => second).reverse()
            .map((second) => (second % 2 ? 't' : 'b') + String(Math.floor(second / 2)).padStart(2, '0'));

        const { status, page: first } = await history();
        expect(status).toBe(200);
        expect(idsOf(first)).toEqual(expected.slice(0, IMPORT_HISTORY_PAGE_SIZE));
        // 第一页最后一条是批次 b05（第 10 秒）
        expect(first.next).toBe(`${BASE + 10_000}_b05`);

        const { page: second } = await history(first.next ?? '');
        expect(idsOf(second)).toEqual(expected.slice(IMPORT_HISTORY_PAGE_SIZE));
        expect(second.next).toBeNull();
    });

    it('创建时间相同的记录靠编号分先后，翻页时不会漏掉或重复', async () => {
        // 29 条较新的任务，其后有 3 条创建时间完全相同的记录（两个任务夹一个批次）：页边界正好落在这一毫秒里
        const tied = at(1000);
        await database.importBatch.create({ data: startedBatch('tie-b', tied) });
        await database.importTask.createMany({ data: [
            ...Array.from({ length: 29 }, (_, index) => savedTask(`new-${String(index).padStart(2, '0')}`, at(1000 * (index + 2)))),
            savedTask('tie-a', tied),
            savedTask('tie-c', tied),
        ] });

        const { page: first } = await history();
        expect(idsOf(first)).toHaveLength(IMPORT_HISTORY_PAGE_SIZE);
        // 同一毫秒里编号大的排在前：页边界落在 tie-c 之后
        expect(idsOf(first).at(-1)).toBe('tie-c');
        expect(first.next).toBe(`${BASE + 1000}_tie-c`);
        const { page: second } = await history(first.next ?? '');
        expect(second.tasks.map((task) => task.id)).toEqual(['tie-a']);
        expect(second.batches.map((batch) => batch.id)).toEqual(['tie-b']);
        expect(second.next).toBeNull();
    });

    it('没处理完的导入也列出，各自带着原状态：待校对、失败、执行中的任务，各阶段的批次；批次内的题随批次显示', async () => {
        await database.importBatch.createMany({ data: [
            startedBatch('batch-done', at(4000)),
            startedBatch('batch-open', at(3000), { mode: 'review' }),
            startedBatch('batch-draft', at(2000), { status: 'draft', startedAt: null }),
            startedBatch('batch-split-failed', at(1600), { status: 'failed' }),
            startedBatch('batch-splitting', at(1500), { status: 'splitting' }),
        ] });
        await database.importTask.createMany({ data: [
            savedTask('in-done-batch', at(4000), { batchId: 'batch-done' }),
            savedTask('in-open-batch', at(3000), { batchId: 'batch-open' }),
            savedTask('pending-in-open-batch', at(3000), { batchId: 'batch-open', status: 'review', finishedAt: null }),
            savedTask('standalone-saved', at(1000)),
            savedTask('standalone-review', at(1000), { status: 'review', finishedAt: null }),
            savedTask('standalone-failed', at(1000), { status: 'failed' }),
            savedTask('standalone-analyzing', at(1000), { status: 'analyzing', finishedAt: null }),
        ] });

        const { page } = await history();
        expect(page.batches.map((batch) => [batch.id, batch.phase])).toEqual([
            ['batch-done', 'done'], ['batch-open', 'attention'], ['batch-draft', 'draft'], ['batch-split-failed', 'failed'], ['batch-splitting', 'splitting'],
        ]);
        expect(page.batches[0].counts).toMatchObject({ total: 1, saved: 1 });
        // 同一毫秒的四条任务按编号倒序；批次里的题不单独列出
        expect(page.tasks.map((task) => [task.id, task.status])).toEqual([
            ['standalone-saved', 'saved'], ['standalone-review', 'review'], ['standalone-failed', 'failed'], ['standalone-analyzing', 'analyzing'],
        ]);
        expect(page.next).toBeNull();

        // 「识别任务」页列出的每一条都在导入历史里
        const list = await (await LIST()).json() as { tasks: Array<{ id: string }>; batches: Array<{ id: string }> };
        const historyIds = new Set([...page.tasks.map((task) => task.id), ...page.batches.map((batch) => batch.id)]);
        expect(list.tasks.filter((task) => !historyIds.has(task.id))).toEqual([]);
        expect(list.batches.filter((batch) => !historyIds.has(batch.id))).toEqual([]);
    });

    it('已保存任务的错题之后被删除，记录仍在，只是不再指向错题', async () => {
        const item = await database.errorItem.create({ data: { userId: 'user-1', questionText: '之后被删除的题', originalImageUrl: '' } });
        await database.importTask.createMany({ data: [
            savedTask('was-linked', at(2000), { errorItemId: item.id }),
            savedTask('unlinked', at(1000)),
        ] });
        await database.errorItem.delete({ where: { id: item.id } });

        const { page } = await history();
        expect(page.tasks.map((task) => [task.id, task.status, task.errorItemId])).toEqual([['was-linked', 'saved', null], ['unlinked', 'saved', null]]);
        expect(page.next).toBeNull();
    });

    it('只能看到自己的记录', async () => {
        await database.importTask.createMany({ data: [
            savedTask('mine', at(2000)),
            savedTask('theirs', at(3000), { userId: 'user-2' }),
        ] });
        await database.importBatch.createMany({ data: [
            startedBatch('my-batch', at(1000)),
            startedBatch('their-batch', at(4000), { userId: 'user-2' }),
        ] });
        expect(idsOf((await history()).page)).toEqual(['mine', 'my-batch']);

        mocks.session = { user: { id: 'user-2', email: 'other@example.com', role: 'user' }, expires: '2099-01-01' };
        expect(idsOf((await history()).page)).toEqual(['their-batch', 'theirs']);
    });

    it('游标格式不对时返回 400', async () => {
        expect((await history('not-a-cursor')).status).toBe(400);
        expect((await history(`${BASE}_`)).status).toBe(400);
    });
});
