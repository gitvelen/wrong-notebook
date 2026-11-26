/**
 * 导入历史：当前用户的全部导入记录，按创建时间倒序分页，没处理完的也列出。
 * 单独上传的识别任务不论状态都算一条；多题批次不论阶段（分题草稿、处理中、已完成）都算一条，
 * 批次里的题随批次显示。因此「识别任务」页列出的每一条都能在这里找到。
 * 已完成的记录长期保留，不随保留期删除（见 import-cleanup.ts）。
 */

import "server-only";

import type { User } from "@prisma/client";
import type { ImportBatchSummary } from "@/lib/import/import-batch-types";
import { batchSelect, toBatchSummary } from "@/lib/import/import-batches";
import { summarySelect, toSummary } from "@/lib/import/import-tasks";
import type { ImportHistoryPage, ImportTaskSummary } from "@/lib/import/import-task-types";
import { prisma } from "@/lib/prisma";

/** 每页条数，任务与批次合并计算 */
export const IMPORT_HISTORY_PAGE_SIZE = 30;
/**
 * 游标：上一页最后一条记录的创建时间（毫秒时间戳）与编号。
 * 必须带编号：批量上传会并发建出创建时间相同的多条记录，只按时间翻页会漏
 */
export const IMPORT_HISTORY_CURSOR_PATTERN = /^(\d{1,13})_([A-Za-z0-9-]{1,64})$/;

type HistoryEntry =
    | { kind: "task"; createdAt: Date; id: string; task: ImportTaskSummary }
    | { kind: "batch"; createdAt: Date; id: string; batch: ImportBatchSummary };

/**
 * 导入历史的下一页；before 为上一页返回的 next，省略时从最新记录开始。
 * 两类记录各多取一条，合并后多出第 31 条才说明还有更早的记录。
 */
export async function listImportHistory(user: Pick<User, "id">, before?: string): Promise<ImportHistoryPage> {
    const match = before ? IMPORT_HISTORY_CURSOR_PATTERN.exec(before) : null;
    const olderThan = match
        ? {
            OR: [
                { createdAt: { lt: new Date(Number(match[1])) } },
                { createdAt: new Date(Number(match[1])), id: { lt: match[2] } },
            ],
        }
        : {};
    const [tasks, batches] = await Promise.all([
        // 单独上传的任务不论状态：待校对、失败、执行中的也列出；批次内的题随批次显示，不单独列出
        prisma.importTask.findMany({
            where: { userId: user.id, batchId: null, ...olderThan },
            select: summarySelect,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: IMPORT_HISTORY_PAGE_SIZE + 1,
        }),
        // 多题批次不论阶段：待确认分题、分题中、处理中和已完成的都列出
        prisma.importBatch.findMany({
            where: { userId: user.id, ...olderThan },
            select: batchSelect,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: IMPORT_HISTORY_PAGE_SIZE + 1,
        }),
    ]);
    const entries: HistoryEntry[] = [
        ...tasks.map((task): HistoryEntry => ({ kind: "task", createdAt: task.createdAt, id: task.id, task: toSummary(task) })),
        ...batches.map((batch): HistoryEntry => ({ kind: "batch", createdAt: batch.createdAt, id: batch.id, batch: toBatchSummary(batch).summary })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    const page = entries.slice(0, IMPORT_HISTORY_PAGE_SIZE);
    const last = page[page.length - 1];
    return {
        tasks: page.flatMap((entry) => (entry.kind === "task" ? [entry.task] : [])),
        batches: page.flatMap((entry) => (entry.kind === "batch" ? [entry.batch] : [])),
        next: entries.length > IMPORT_HISTORY_PAGE_SIZE && last ? `${last.createdAt.getTime()}_${last.id}` : null,
    };
}
