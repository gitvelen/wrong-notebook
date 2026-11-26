import { describe, expect, it } from 'vitest';
import { stripDraftImages, stripTaskFigures } from '@/lib/import/import-slim';

describe('stripTaskFigures', () => {
    it('去掉识别结果里的配图，其余字段原样保留', () => {
        const raw = JSON.stringify({
            questionText: '求解方程 x + 2 = 5', answerText: 'x = 3', hasFigure: true,
            figureSvg: '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>', figureImage: 'data:image/png;base64,QUJD',
        });
        expect(JSON.parse(stripTaskFigures(raw) ?? 'null')).toEqual({
            questionText: '求解方程 x + 2 = 5', answerText: 'x = 3', hasFigure: true, figureSvg: null, figureImage: null,
        });
    });

    it('本来没有配图时只补上空的配图字段', () => {
        expect(JSON.parse(stripTaskFigures('{"questionText":"题干"}') ?? 'null')).toEqual({ questionText: '题干', figureSvg: null, figureImage: null });
    });

    it('为空或不是 JSON 对象时原样返回', () => {
        expect(stripTaskFigures(null)).toBeNull();
        expect(stripTaskFigures('')).toBe('');
        expect(stripTaskFigures('not json')).toBe('not json');
        expect(stripTaskFigures('[1,2]')).toBe('[1,2]');
    });
});

describe('stripDraftImages', () => {
    it('各题的原图置 null，题干等其余字段保留', () => {
        const raw = JSON.stringify({
            items: [{ key: 'a', text: '第一题', image: 'data:image/png;base64,QUJD' }, { key: 'b', text: '第二题' }],
            ignored: [],
            warnings: [],
        });
        expect(JSON.parse(stripDraftImages(raw) ?? 'null')).toEqual({
            items: [{ key: 'a', text: '第一题', image: null }, { key: 'b', text: '第二题' }],
            ignored: [],
            warnings: [],
        });
    });

    it('没有原图、为空或不是带题目列表的 JSON 对象时返回 null（调用方不写库）', () => {
        expect(stripDraftImages(JSON.stringify({ items: [{ key: 'a', text: '第一题' }] }))).toBeNull();
        expect(stripDraftImages(null)).toBeNull();
        expect(stripDraftImages('')).toBeNull();
        expect(stripDraftImages('not json')).toBeNull();
        expect(stripDraftImages('{"items":"x"}')).toBeNull();
    });
});
