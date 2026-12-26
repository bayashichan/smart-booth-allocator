import { ImageResponse } from 'next/og';
import { Booth } from '@/types/layout';
import { getBoothGridBounds, getEntranceGridBounds, getObstacleGridBounds, type GridRect } from '@/utils/boothGeometry';
import { placedSeats, SeatingDocument, toMm } from './document';

/** AI に見せる確認用の図。席番号だけを書き、カテゴリは塗り色で分ける */
export const PREVIEW_COLORS: Record<string, { fill: string; label: string }> = {
    '占い・スピリチュアル': { fill: '#d9ccf5', label: '紫' },
    '物販':                 { fill: '#ffe08a', label: '黄' },
    'ボディケア・美容':     { fill: '#a9e3c4', label: '緑' },
    '飲食':                 { fill: '#ffc09f', label: 'オレンジ' },
    'ワークショップ':       { fill: '#a8d4ff', label: '青' },
    'その他':               { fill: '#dfe3e5', label: '灰' },
};

const LONG_SIDE = 1500;
const MARGIN = 36;

/** 出展者が座る側に引く太線 */
const chairEdge = (b: Booth) =>
    ({ 0: 'borderTop', 90: 'borderRight', 180: 'borderBottom', 270: 'borderLeft' } as const)[b.rotation] ?? 'borderTop';

export const renderPreview = async (doc: SeatingDocument): Promise<string> => {
    const { cols, rows } = doc.venue;
    const px = (LONG_SIDE - MARGIN * 2) / Math.max(cols, rows);
    const box = (r: GridRect) => ({
        position: 'absolute' as const, display: 'flex' as const,
        left: MARGIN + r.x * px, top: MARGIN + r.y * px, width: Math.max(2, r.w * px), height: Math.max(2, r.h * px),
    });
    // 目盛り: 5m ごと
    const step = 5000 / doc.dimensions.gridUnitMm;
    const ticks = (max: number) => Array.from({ length: Math.floor(max / step) + 1 }, (_, i) => i * step);

    const image = new ImageResponse((
        <div style={{ display: 'flex', position: 'relative', width: '100%', height: '100%', background: '#ffffff', color: '#20272b' }}>
            <div style={{ ...box({ x: 0, y: 0, w: cols, h: rows }), border: '3px solid #20272b' }} />
            {ticks(cols).map(t => (
                <div key={`x${t}`} style={{ position: 'absolute', display: 'flex', left: MARGIN + t * px, top: 8, fontSize: 16, color: '#566167' }}>{`${toMm(doc, t) / 1000}m`}</div>
            ))}
            {ticks(rows).slice(1).map(t => (
                <div key={`y${t}`} style={{ position: 'absolute', display: 'flex', left: 2, top: MARGIN + t * px - 8, fontSize: 14, color: '#566167' }}>{`${toMm(doc, t) / 1000}m`}</div>
            ))}
            {doc.obstacles.map(o => (
                <div key={o.id} style={{ ...box(getObstacleGridBounds(o)), background: o.type === 'void' ? '#eceff1' : '#607d8b' }} />
            ))}
            {doc.entrances.map(e => (
                <div key={e.id} style={{ ...box(getEntranceGridBounds(e)), background: '#99e2da', border: '2px solid #0d9488', alignItems: 'center', justifyContent: 'center', fontSize: 15 }}>IN</div>
            ))}
            {placedSeats(doc).map(b => {
                const r = getBoothGridBounds(b, doc.dimensions);
                const short = Math.min(r.w, r.h) * px;
                const number = b.seatNumber ?? '?';
                const fontSize = Math.max(8, Math.min(18, short * 0.5, (r.w * px * 1.5) / Math.max(1, number.length)));
                return (
                    <div key={b.id} style={{
                        ...box(r), alignItems: 'center', justifyContent: 'center', fontSize,
                        background: b.isEmptySlot ? '#ffffff' : (PREVIEW_COLORS[b.category] ?? PREVIEW_COLORS['その他']).fill,
                        border: `1px ${b.isEmptySlot ? 'dashed' : 'solid'} #334155`,
                        [chairEdge(b)]: '4px solid #334155',
                    }}>{number}</div>
                );
            })}
            {doc.outlets.map(o => (
                <div key={o.id} style={{
                    position: 'absolute', display: 'flex', left: MARGIN + o.x * px - 7, top: MARGIN + o.y * px - 7,
                    width: 14, height: 14, borderRadius: 7, background: '#d92d20', border: '2px solid #ffffff',
                }} />
            ))}
        </div>
    ), { width: Math.round(cols * px + MARGIN * 2), height: Math.round(rows * px + MARGIN * 2) });

    return Buffer.from(await image.arrayBuffer()).toString('base64');
};

export const PREVIEW_LEGEND = [
    '太い辺 = 出展者が座る側（お客様は反対側から来る）', '白い点線 = 空席', '灰青 = 柱・壁', 'IN = 入口', '赤い点 = コンセント',
    `塗り色 = カテゴリ（${Object.entries(PREVIEW_COLORS).map(([k, v]) => `${v.label}: ${k}`).join(' / ')}）`,
].join('。');
