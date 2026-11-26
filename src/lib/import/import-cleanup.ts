/**
 * 识别任务与多题批次的到期处理。
 *
 * 已保存的任务与全部入库的批次长期保留，作为导入历史，不再删除。记录超过保留期后只做三件事：
 * - 不再提示未读：把仍未读的记录标记为已读（原先靠删除记录让未读提示消失）；
 * - 清掉占空间的整页图：已保存任务入库时已清空图片并去掉识别结果里的配图，这里只清批次保存的
 *   整页图，清空后批次页不再显示每题缩略图；
 * - 删除已经没有任务的历史空批次。
 * 待校对、失败、执行中的任务，以及草稿、分题中、分题失败或仍有题未入库的批次不受影响。
 *
 * purgeImportTasks 不读图片等大字段：任务列表每次请求都会执行，定时任务也执行；
 * stripExpiredImportBatchImages 要读整页图，只在定时任务里执行。
 * 定时任务不依赖用户打开识别任务页：服务端启动后先处理一次，之后每 6 小时一次。
 */

import "server-only";

import type { Prisma } from "@prisma/client";
import { createLogger } from "@/lib/logger";
import { serializeWrite } from "@/lib/db-write-queue";
import { prisma } from "@/lib/prisma";
import { SAVED_IMPORT_TASK_RETENTION_DAYS } from "@/lib/import/import-task-types";

const logger = createLogger('import-cleanup');

const DAY_MS = 24 * 60 * 60 * 1000;
/** 定时处理的间隔：6 小时，与遥测清理一致 */
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 启动后先等一分钟，避开启动时的迁移与初始化 */
const FIRST_PURGE_DELAY_MS = 60 * 1000;
/** 清空整页图时每条语句处理的批次数：历史批次很多时分批提交，避免参数过多 */
const STRIP_BATCH_SIZE = 500;

const scheduler = globalThis as typeof globalThis & { __importCleanupStarted?: boolean };

/** 超过保留期的已开始批次：按批次自身的开始时间判断（finishedAt 记的是分题完成时间，不能用） */
function expiredBatches(cutoff: Date, userId?: string): Prisma.ImportBatchWhereInput {
    return {
        ...(userId ? { userId } : {}),
        status: 'started',
        OR: [
            { startedAt: { lt: cutoff } },
            { startedAt: null, createdAt: { lt: cutoff } },
        ],
    };
}

/**
 * 到期处理，userId 为空时处理所有用户（定时任务）；给出时只处理该用户（列表请求）。
 * 返回标记为已读的任务数与批次数。
 *
 * 任务按自身的结束时间判断保留期（finishedAt 为空时回退 updatedAt）：批次内的任务
 * 不再等整批处理完才到期。只有全部入库的批次才标记已读。
 */
export async function purgeImportTasks(now = new Date(), userId?: string): Promise<{ tasks: number; batches: number }> {
  const cutoff = new Date(now.getTime() - SAVED_IMPORT_TASK_RETENTION_DAYS * DAY_MS);
  const scope = userId ? { userId } : {};
  try {
    return await serializeWrite(async () => {
      // 到期的已保存任务保留为导入历史，只把仍未读的标记为已读
      const tasks = await prisma.importTask.updateMany({
        where: {
          ...scope,
          status: 'saved',
          readAt: null,
          OR: [
            { finishedAt: { lt: cutoff } },
            { finishedAt: null, updatedAt: { lt: cutoff } },
          ],
        },
        data: { readAt: now },
      });
      const expired = expiredBatches(cutoff, userId);
      // 旧版本按保留期删除任务后留下的空批次：已经没有任务，不再保留
      await prisma.importBatch.deleteMany({ where: { ...expired, tasks: { none: {} } } });
      const batches = await prisma.importBatch.updateMany({
        where: { ...expired, readAt: null, tasks: { every: { status: 'saved' } } },
        data: { readAt: now },
      });
      return { tasks: tasks.count, batches: batches.count };
    });
  } catch (error) {
    logger.warn({ error, userId }, 'Failed to process expired import records');
    return { tasks: 0, batches: 0 };
  }
}

/**
 * 清空到期批次的整页图，批次记录保留。只在定时任务里执行。
 * 先按不含图片的条件找出到期且全部入库的批次，再按编号清空：整页图只在这些批次里读取，
 * 未到期或仍有题未入库的批次不会被反复读取。
 */
export async function stripExpiredImportBatchImages(now = new Date()): Promise<{ batches: number }> {
  const cutoff = new Date(now.getTime() - SAVED_IMPORT_TASK_RETENTION_DAYS * DAY_MS);
  try {
    const expired = await prisma.importBatch.findMany({
      where: { ...expiredBatches(cutoff), tasks: { every: { status: 'saved' } } },
      select: { id: true },
    });
    let batches = 0;
    for (let start = 0; start < expired.length; start += STRIP_BATCH_SIZE) {
      const ids = expired.slice(start, start + STRIP_BATCH_SIZE).map((batch) => batch.id);
      const stripped = await serializeWrite(() => prisma.importBatch.updateMany({
        where: { id: { in: ids }, imageData: { not: '' } },
        data: { imageData: '' },
      }));
      batches += stripped.count;
    }
    return { batches };
  } catch (error) {
    logger.warn({ error }, 'Failed to strip expired import batch images');
    return { batches: 0 };
  }
}

/** 常驻进程中启动导入记录的定期处理：启动一分钟后一次，之后每 6 小时一次 */
export function startImportCleanupScheduler(): void {
  if (scheduler.__importCleanupStarted) return;
  scheduler.__importCleanupStarted = true;
  const run = () => {
    void purgeImportTasks().then(async (expired) => {
      const { batches: stripped } = await stripExpiredImportBatchImages();
      if (expired.tasks > 0 || expired.batches > 0 || stripped > 0) {
        logger.info({ ...expired, stripped }, 'Processed expired import records');
      }
    }).catch(() => undefined);
  };
  setTimeout(() => {
    run();
    setInterval(run, PURGE_INTERVAL_MS).unref();
  }, FIRST_PURGE_DELAY_MS).unref();
}
