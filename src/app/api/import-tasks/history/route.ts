import { NextResponse } from "next/server";
import { badRequest } from "@/lib/api-errors";
import { withUser } from "@/lib/api-handler";
import type { AuthenticatedContext } from "@/lib/api-handler";
import { IMPORT_HISTORY_CURSOR_PATTERN, listImportHistory } from "@/lib/import/import-history";

/**
 * GET /api/import-tasks/history?before=<游标>
 * 导入历史的下一页：当前用户的全部导入记录（含没处理完的），按创建时间倒序。
 * 已完成的记录长期保留，不随保留期删除
 */
export const GET = withUser(async (req: Request, { user }: AuthenticatedContext) => {
    const before = new URL(req.url).searchParams.get("before") ?? undefined;
    if (before !== undefined && !IMPORT_HISTORY_CURSOR_PATTERN.test(before)) return badRequest("Invalid history cursor");
    return NextResponse.json(await listImportHistory(user, before));
});
