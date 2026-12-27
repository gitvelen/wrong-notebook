#!/usr/bin/env node
/**
 * 每日数据备份：以管理员身份调用生产实例的导出接口（全部用户），剥离图片
 * （base64 数据 URL）后提交到 fork 的 data-backup 分支。备份在独立 worktree
 * 中提交，不影响 main 工作区；仅在数据变化时产生提交。云端语音缓存与错题本
 * 共享关系（含成员邮箱）也不进入备份，见 stripBackupImages。
 *
 * 用法：
 *   node scripts/git-backup.mjs [--no-push]   完整流程：导出 → 剥离 → 提交 → 推送
 *   node scripts/git-backup.mjs --transform   转换模式：stdin 读备份 JSON，剥离后写 stdout
 *
 * 环境变量（均可省略，默认为本机部署值）：
 *   BASE_URL              实例地址，默认 https://note.velen.ltd
 *   ADMIN_EMAIL           管理员邮箱，默认 admin@localhost
 *   ADMIN_PASSWORD_FILE   密码文件路径，默认 /opt/wrong-notebook/admin-password.txt
 *   WORKTREE              备份专用 git worktree，默认 /opt/wrong-notebook-git-backup
 *   BACKUP_BRANCH         备份分支，默认 data-backup
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

/** 备份文件在仓库中的路径（相对 worktree 根） */
const BACKUP_FILE = 'data-backup/backup.json';

/** 文本字段（如 SVG 配图）中内嵌的位图数据 URI；上游允许 SVG 内嵌 <image href="data:image/…;base64,…"> */
const EMBEDDED_IMAGE_URI = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\-_]+/gi;

/** 任意类型的 base64 数据 URI（图片、音频、字体等），用于剥离后的最后检查 */
const BASE64_DATA_URI = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/gi;

/** 返回文本中第一处 base64 数据 URI（如 data:audio/mpeg;base64,），没有则返回 null */
export function findBase64DataUri(text) {
    BASE64_DATA_URI.lastIndex = 0;
    return BASE64_DATA_URI.exec(text)?.[0] ?? null;
}

/**
 * 递归摘除任意字符串中内嵌的位图数据 URI，兜住上游在未列举位置新增的图片；
 * 已知字段由 stripBackupImages 按导入侧要求的值置空，这里只清其余位置。
 */
function stripEmbeddedImages(value) {
    if (typeof value === 'string') return value.replace(EMBEDDED_IMAGE_URI, '');
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) value[i] = stripEmbeddedImages(value[i]);
    } else if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) value[key] = stripEmbeddedImages(value[key]);
    }
    return value;
}

/**
 * 剥离备份对象中的图片数据，保持结构不变：
 * - 错题原图（originalImageUrl，base64 data URL）置空字符串
 * - 错题裁剪原配图与手动上传的清晰配图（figureImage、figureUploadImage）置 null，导入侧回退到 AI 重绘的 SVG
 * - 试卷题目与练习记录快照中的原题截图置 null（导入侧这两处可空）
 * - 试卷题目的来源错题原配图与上传配图快照（figureImage、figureUploadImage）置 null，同样回退到 SVG
 * - 试卷作答照片与切图（answerSheets[].image、crops[].image）置空字符串，导入侧跳过没有照片的页
 * - 识别导入任务/多题批次的整页图片（imageData）置空字符串
 * - 其余位置内嵌的位图数据 URI（如 SVG 配图里的 <image>）递归摘除
 * - exportedAt 清零：变更检测基于实际数据，避免每天生成仅时间戳不同的提交
 *
 * 以下内容整体不进入公开备份（只是可重建的附属数据，不影响题目）：
 * - 云端语音缓存（ttsSpeeches）：每条带裸 base64 音频，没有 data: 前缀，图片规则与保险都拦不住
 * - 错题本共享关系（notebookShares）：带成员邮箱与姓名，邮箱即登录账号；恢复后重新邀请
 */
export function stripBackupImages(backup) {
    const out = structuredClone(backup);
    out.exportedAt = '';
    if (Array.isArray(out.errorItems)) {
        for (const item of out.errorItems) {
            if (item && typeof item === 'object') {
                if ('originalImageUrl' in item) item.originalImageUrl = '';
                if ('figureImage' in item) item.figureImage = null;
                if ('figureUploadImage' in item) item.figureUploadImage = null;
            }
        }
    }
    for (const key of ['practiceRecords', 'examPapers']) {
        const rows = Array.isArray(out[key]) ? out[key] : [];
        const field = key === 'practiceRecords' ? rows : rows.flatMap((paper) => (paper && typeof paper === 'object' && Array.isArray(paper.questions)) ? paper.questions : []);
        for (const row of field) {
            if (row && typeof row === 'object') {
                if ('originalImageUrl' in row) row.originalImageUrl = null;
                if ('figureImage' in row) row.figureImage = null;
                if ('figureUploadImage' in row) row.figureUploadImage = null;
            }
        }
    }
    for (const paper of Array.isArray(out.examPapers) ? out.examPapers : []) {
        for (const sheet of (paper && typeof paper === 'object' && Array.isArray(paper.answerSheets)) ? paper.answerSheets : []) {
            if (!sheet || typeof sheet !== 'object') continue;
            if ('image' in sheet) sheet.image = '';
            for (const crop of Array.isArray(sheet.crops) ? sheet.crops : []) {
                if (crop && typeof crop === 'object' && 'image' in crop) crop.image = '';
            }
        }
    }
    for (const key of ['importTasks', 'importBatches']) {
        if (!Array.isArray(out[key])) continue;
        for (const row of out[key]) {
            if (row && typeof row === 'object' && 'imageData' in row) row.imageData = '';
        }
    }
    out.ttsSpeeches = [];
    out.notebookShares = [];
    return stripEmbeddedImages(out);
}

/** 汇总响应中的 Set-Cookie 为请求用的 Cookie 头 */
function cookiesOf(response) {
    return response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .filter(Boolean)
        .join('; ');
}

/** 以管理员身份登录并导出全部用户数据 */
async function exportAllData({ baseUrl, email, password }) {
    const csrfRes = await fetch(new URL('/api/auth/csrf', baseUrl));
    if (!csrfRes.ok) throw new Error(`获取 CSRF 令牌失败（HTTP ${csrfRes.status}）`);
    const { csrfToken } = await csrfRes.json();

    const loginRes = await fetch(new URL('/api/auth/callback/credentials', baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookiesOf(csrfRes) },
        body: new URLSearchParams({ csrfToken, email, password, callbackUrl: baseUrl, json: 'true' }),
        redirect: 'manual',
    });
    const cookie = [cookiesOf(csrfRes), cookiesOf(loginRes)].filter(Boolean).join('; ');

    const exportRes = await fetch(new URL('/api/export?all=true', baseUrl), { headers: { cookie } });
    if (exportRes.status === 401) throw new Error('登录失败：请检查管理员邮箱与密码');
    if (!exportRes.ok) throw new Error(`导出失败（HTTP ${exportRes.status}）`);
    return exportRes.json();
}

/** 在 worktree 中执行 git 命令，非零退出即抛错 */
function git(worktree, args) {
    const result = spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} 失败：${(result.stderr || result.stdout).trim()}`);
    }
    return result;
}

async function main() {
    const argv = process.argv.slice(2);
    if (argv.includes('--transform')) {
        const input = JSON.parse(readFileSync(0, 'utf8'));
        process.stdout.write(`${JSON.stringify(stripBackupImages(input), null, 2)}\n`);
        return;
    }

    const log = (message) => console.log(`[git-backup] ${message}`);
    const baseUrl = process.env.BASE_URL ?? 'https://note.velen.ltd';
    const email = process.env.ADMIN_EMAIL ?? 'admin@localhost';
    const passwordFile = process.env.ADMIN_PASSWORD_FILE ?? '/opt/wrong-notebook/admin-password.txt';
    const worktree = process.env.WORKTREE ?? '/opt/wrong-notebook-git-backup';
    const branch = process.env.BACKUP_BRANCH ?? 'data-backup';

    // 安全检查：worktree 必须位于备份分支，防止误写 main
    const currentBranch = git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
    if (currentBranch !== branch) {
        throw new Error(`worktree ${worktree} 当前在 ${currentBranch} 分支，预期 ${branch}，中止`);
    }

    log(`从 ${baseUrl} 导出全部用户数据…`);
    const password = (await readFile(passwordFile, 'utf8')).trim();
    const backup = await exportAllData({ baseUrl, email, password });

    const target = `${worktree}/${BACKUP_FILE}`;
    const serialized = JSON.stringify(stripBackupImages(backup), null, 2);
    // 保险：上游格式升版若新增图片或其他 base64 媒体字段，这里直接失败而不是把它们提交进公开仓库
    const leaked = findBase64DataUri(serialized);
    if (leaked) {
        throw new Error(`剥离后仍检测到 base64 数据 URI（${leaked}）：备份格式可能有新增图片或媒体字段，请更新 stripBackupImages`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${serialized}\n`);
    log(`剥离图片后的备份已写入 ${target}`);

    git(worktree, ['add', '--', BACKUP_FILE]);
    const hasChange = spawnSync('git', ['-C', worktree, 'diff', '--cached', '--quiet']).status !== 0;
    if (!hasChange) {
        log('数据无变化，无需提交');
        return;
    }

    const date = new Date().toISOString().slice(0, 10);
    git(worktree, ['commit', '-m', `chore: 数据备份 ${date}`, '--', BACKUP_FILE]);
    log('已创建提交');

    if (argv.includes('--no-push')) {
        log('按 --no-push 跳过推送');
        return;
    }
    git(worktree, ['push', 'github', branch]);
    log(`已推送到 github/${branch}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    main().catch((error) => {
        console.error(`[git-backup] 失败：${error instanceof Error ? error.message : error}`);
        process.exit(1);
    });
}
