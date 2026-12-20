import { Booth, BoothListConfig, DimensionSettings, DrawingMode, DrawingSettings, Outlet } from '@/types/layout';
import { getBoothGridBounds } from '@/utils/boothGeometry';
import { naturalCompare } from '@/utils/layoutAlgorithm';

/**
 * 文字幅のおおよその見積り。全角は 1em、半角は 0.56em として計算する。
 * Konva と SVG の両方で同じ枠サイズを使うための近似。
 */
export const measureTextWidth = (text: string, fontSize: number) =>
    [...text].reduce((w, ch) => w + (/[\x00-\xff]/.test(ch) ? 0.56 : 1) * fontSize, 0);

/**
 * ブース矩形を、グループ内（回転前）の座標で返す。
 * 案内図では椅子スペースの分だけ奥行を足した長方形にする。
 * 位置（テーブルの場所）は動かさないので、位置関係は正確なまま。
 */
export const getDisplayRect = (
    base: { x: number; y: number; w: number; h: number },
    drawingMode: DrawingMode,
    drawing: DrawingSettings,
    chairPx: number,
) => {
    if (drawingMode !== 'customer' || chairPx <= 0) return base;
    switch (drawing.chairSide) {
        case 'front': return { ...base, h: base.h + chairPx };
        case 'both':  return { ...base, y: base.y - chairPx, h: base.h + chairPx * 2 };
        default:      return { ...base, y: base.y - chairPx, h: base.h + chairPx };
    }
};

/**
 * スタッフ用図面に描く椅子の位置（グループ内・回転前の座標）。
 * テーブルの奥側（向き0度で上側）に、幅に合わせて等間隔に並べる。
 */
export const getChairMarks = (
    rect: { x: number; y: number; w: number; h: number },
    chairs: number,
    chairPx: number,
) => {
    if (!chairs || chairs <= 0) return [];
    const size = Math.min(chairPx, rect.w / Math.max(1, chairs) * 0.8);
    const slot = rect.w / chairs;
    return Array.from({ length: chairs }, (_, i) => ({
        x: rect.x + slot * i + (slot - size) / 2,
        y: rect.y - size - 2,
        size,
    }));
};

/** ブースの1行説明（スタッフ用） */
export const staffDetail = (b: Booth): string => {
    const parts: string[] = [];
    if (b.preferences.power) parts.push('⚡電源');
    if (b.chairs !== undefined) parts.push(`椅子${b.chairs}`);
    if (b.options?.length) parts.push(b.options.join('・'));
    if (b.note) parts.push(`※${b.note}`);
    return parts.join(' / ');
};

export const boothLabel = (b: Booth) => b.seatNumber || b.name;

/** 一覧表の行 */
export interface ListRow { key: string; number: string; text: string; boothId?: string }

export const buildListRows = (booths: Booth[], drawingMode: DrawingMode, outlets: Outlet[]): { rows: ListRow[]; summary: string[] } => {
    const shown = drawingMode === 'staff' ? booths : booths.filter(b => !b.isEmptySlot);
    const sorted = [...shown].sort((a, b) => naturalCompare(a.seatNumber ?? a.name, b.seatNumber ?? b.name));
    const rows = sorted.map(b => ({
        key: b.id,
        boothId: b.id,
        number: b.seatNumber ?? '',
        text: b.isEmptySlot ? '（空き）' : drawingMode === 'staff'
            ? [b.name, staffDetail(b)].filter(Boolean).join('  ')
            : b.name,
    }));
    if (drawingMode !== 'staff') return { rows, summary: [] };

    booths = booths.filter(b => !b.isEmptySlot);
    const empty = shown.length - booths.length;
    const chairs = booths.reduce((s, b) => s + (b.chairs ?? 0), 0);
    const power  = booths.filter(b => b.preferences.power).length;
    const optionCounts = new Map<string, number>();
    booths.forEach(b => b.options?.forEach(o => optionCounts.set(o, (optionCounts.get(o) ?? 0) + 1)));
    const summary = [
        `ブース ${booths.length}${empty ? `（空席 ${empty}）` : ''}  /  椅子 合計${chairs}脚`,
        `電源が必要 ${power}ブース  /  コンセント ${outlets.length}か所`,
        ...[...optionCounts.entries()].map(([k, v]) => `${k} × ${v}`),
    ];
    return { rows, summary };
};

/** 一覧表の大きさ。描画（Konva）と SVG 出力で共有する */
export const getListLayout = (rows: ListRow[], summary: string[], cfg: BoothListConfig) => {
    const fs     = cfg.fontSize;
    const pad    = Math.round(fs * 0.9);
    const rowH   = Math.round(fs * 1.6);
    const titleH = cfg.title ? Math.round(fs * 2) : 0;
    const sumH   = summary.length ? summary.length * rowH + Math.round(fs * 0.6) : 0;
    const columns = Math.max(1, Math.min(8, Math.round(cfg.columns) || 1));
    const perCol = Math.max(1, Math.ceil(rows.length / columns));
    const numW   = rows.reduce((m, r) => Math.max(m, measureTextWidth(r.number, fs)), 0);
    const textW  = rows.reduce((m, r) => Math.max(m, measureTextWidth(r.text, fs)), 0);
    const gap    = Math.round(fs * 0.7);
    const swatch = Math.round(fs * 0.9);
    const colW   = swatch + gap + (numW ? numW + gap : 0) + Math.min(textW, fs * 40) + gap * 2;
    const sumW   = summary.reduce((m, s) => Math.max(m, measureTextWidth(s, fs)), 0);
    const titleW = cfg.title ? measureTextWidth(cfg.title, fs * 1.1) : 0;
    return {
        fs, pad, rowH, titleH, sumH, columns, perCol, numW, gap, swatch, colW,
        width:  Math.max(pad * 2 + colW * Math.min(columns, Math.max(1, rows.length)), pad * 2 + sumW, pad * 2 + titleW),
        height: pad * 2 + titleH + sumH + perCol * rowH,
    };
};

/** 一覧表の各行の位置 */
export const listRowPos = (L: ReturnType<typeof getListLayout>, i: number) => ({
    x: L.pad + Math.floor(i / L.perCol) * L.colW,
    y: L.pad + L.titleH + L.sumH + (i % L.perCol) * L.rowH,
});

/** グリッド座標の距離（ブースの中心からコンセントまで） */
export const distanceToNearestOutlet = (b: Booth, outlets: Outlet[], dims: DimensionSettings): number => {
    if (outlets.length === 0) return Infinity;
    const g = getBoothGridBounds(b, dims);
    const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
    return Math.min(...outlets.map(o => Math.hypot(o.x - cx, o.y - cy)));
};
