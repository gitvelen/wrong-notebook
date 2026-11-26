/**
 * 导入记录的瘦身。
 *
 * 已保存的识别任务与已开始的批次长期保留为导入历史，入库或开始解析后不再使用的大字段在这里去掉，
 * 其余文字原样保留（任务结果里的题干用于列表摘要）。纯函数，不依赖数据库。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 识别结果去掉配图（内嵌 base64，单条可达数百 KB）。
 * 入库后任务结果只用于列表摘要，配图在错题里已有副本；不是 JSON 对象时原样返回。
 */
export function stripTaskFigures(raw: string | null): string | null {
    if (!raw) return raw;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return raw;
    }
    if (!isRecord(parsed)) return raw;
    return JSON.stringify({ ...parsed, figureSvg: null, figureImage: null });
}

/**
 * 分题草稿各题的题目原图置 null：批次开始解析后原图已复制进各题任务，草稿里不再使用。
 * 草稿里没有原图、为空或不是带题目列表的 JSON 对象时返回 null，调用方据此不写库。
 */
export function stripDraftImages(raw: string | null): string | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.items)) return null;
    const hasImage = (item: unknown): item is Record<string, unknown> => isRecord(item) && !!item.image;
    const items: unknown[] = parsed.items;
    if (!items.some(hasImage)) return null;
    return JSON.stringify({
        ...parsed,
        items: items.map((item) => (hasImage(item) ? { ...item, image: null } : item)),
    });
}
