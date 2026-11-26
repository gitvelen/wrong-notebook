"use client";

import { useEffect, useState } from "react";
import { History, Loader2 } from "lucide-react";
import { ImportBatchCard } from "@/components/import-batch/import-batch-card";
import { ImportTaskCard } from "@/components/import-tasks/import-task-card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { useLanguage } from "@/contexts/LanguageContext";
import { getAnalysisErrorMessage } from "@/lib/question/analysis-error";
import { toast } from "@/lib/feedback";
import { frontendLogger } from "@/lib/frontend-logger";
import { fetchImportHistory } from "@/lib/import/import-task-client";
import type { ImportBatchSummary } from "@/lib/import/import-batch-types";
import type { ImportHistoryPage, ImportTaskSummary } from "@/lib/import/import-task-types";
import { useImportTaskActions } from "@/lib/hooks/use-import-task-actions";
import { usePageTitle } from "@/lib/page-title";

type HistoryEntry =
    | { kind: "task"; id: string; createdAt: string; task: ImportTaskSummary }
    | { kind: "batch"; id: string; createdAt: string; batch: ImportBatchSummary };

/** 一页里的任务与批次按创建时间倒序排在一起（与接口的排序一致） */
function toEntries(page: ImportHistoryPage): HistoryEntry[] {
    return [
        ...page.batches.map((batch): HistoryEntry => ({ kind: "batch", id: batch.id, createdAt: batch.createdAt, batch })),
        ...page.tasks.map((task): HistoryEntry => ({ kind: "task", id: task.id, createdAt: task.createdAt, task })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/** 导入历史：全部导入记录（含没处理完的），按时间倒序；点「加载更多」看更早的记录 */
export default function ImportHistoryPage() {
    const { t } = useLanguage();
    usePageTitle(t.importTasks.history);
    const [entries, setEntries] = useState<HistoryEntry[]>([]);
    const [next, setNext] = useState<string | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [loadingMore, setLoadingMore] = useState(false);
    // 重试或丢弃后回到第一页重新加载
    const actions = useImportTaskActions(() => setAttempt((current) => current + 1));

    // 首次请求放到 effect 的下一次 tick，与识别任务列表一致；attempt 变化时重新加载
    useEffect(() => {
        let cancelled = false;
        const timer = setTimeout(() => {
            fetchImportHistory()
                .then((page) => {
                    if (cancelled) return;
                    setEntries(toEntries(page));
                    setNext(page.next);
                    setFailed(false);
                })
                .catch((error: unknown) => {
                    frontendLogger.error('[ImportHistory]', 'Failed to load import history', { error });
                    if (!cancelled) setFailed(true);
                })
                .finally(() => {
                    if (!cancelled) setLoaded(true);
                });
        }, 0);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [attempt]);

    const retry = () => {
        setLoaded(false);
        setAttempt((current) => current + 1);
    };

    /** 追加更早的一页；失败时保留已加载的内容 */
    const loadMore = async () => {
        if (!next || loadingMore) return;
        setLoadingMore(true);
        try {
            const earlier = await fetchImportHistory(next);
            setEntries((current) => [...current, ...toEntries(earlier)]);
            setNext(earlier.next);
        } catch (error) {
            frontendLogger.warn('[ImportHistory]', 'Failed to load earlier import history', { error });
            toast.error(getAnalysisErrorMessage(error, t));
        } finally {
            setLoadingMore(false);
        }
    };

    return (
        <main className="mx-auto max-w-3xl space-y-4 px-4 py-6 md:px-8 md:py-8">
            <PageHeader backHref="/import-tasks" title={t.importTasks.history} description={t.importTasks.historyDescription} />
            {!loaded ? (
                <PageLoading />
            ) : failed ? (
                <EmptyState icon={History} title={t.importTasks.historyLoadFailed} action={<Button onClick={retry}>{t.importTasks.retry}</Button>} />
            ) : entries.length === 0 ? (
                <EmptyState icon={History} title={t.importTasks.historyEmpty} />
            ) : (
                <>
                    <ul className="space-y-3" data-testid="import-history">
                        {entries.map((entry) => (
                            <li key={`${entry.kind}-${entry.id}`} data-testid="import-history-entry" data-kind={entry.kind}>
                                {entry.kind === "batch"
                                    ? <ImportBatchCard batch={entry.batch} />
                                    : (
                                        <ImportTaskCard
                                            task={entry.task}
                                            onReview={() => actions.openReview(entry.task)}
                                            onViewItem={() => actions.viewItem(entry.task)}
                                            onRetry={() => void actions.retry(entry.task)}
                                            onDiscard={() => void actions.discard(entry.task)}
                                        />
                                    )}
                            </li>
                        ))}
                    </ul>
                    {next && (
                        <div className="flex justify-center">
                            <Button type="button" variant="outline" onClick={() => void loadMore()} disabled={loadingMore} data-testid="import-history-more">
                                {loadingMore && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                {t.importTasks.historyLoadMore}
                            </Button>
                        </div>
                    )}
                </>
            )}
        </main>
    );
}
