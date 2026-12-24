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

/**
 * 案内図用の長方形（会場座標・グリッド単位・軸に平行）を、ブースどうしが重ならないように求める。
 *
 * 1. テーブルに椅子スペースを足す方向（向き0°で奥側＝上）へ伸ばす
 * 2. 伸ばす先に別のテーブルがあれば、その手前で止める。向かい合って両方が伸びるなら間を半分ずつ使う
 * 3. それでも重なる分（ロの字の角など）は、後から処理するブースの伸びを縮める
 * 4. 最後に四方を少し内側に寄せ、隣どうしの線がくっつかないようにする
 */
export const computeGuideRects = (
    booths: Booth[],
    dims: DimensionSettings,
    drawing: DrawingSettings,
    gapGrid = 0.12,
    blockers: { x: number; y: number; w: number; h: number }[] = [],
): Map<string, { x: number; y: number; w: number; h: number }> => {
    type R = { x: number; y: number; w: number; h: number };
    type Dir = 'up' | 'down' | 'left' | 'right';
    const c = Math.max(0, drawing.chairDepthMm / dims.gridUnitMm);
    const tables = booths.map(b => ({ b, t: getBoothGridBounds(b, dims) as R }));
    // 柱・壁なども、伸ばした先にあれば手前で止める（向かい合わない障害物として扱う）
    const solid = blockers.map((r, i) => ({ b: { id: `__blk${i}`, rotation: 0 } as Booth, t: r as R, isBlocker: true }));

    const backDir = (rot: number): Dir => (({ 0: 'up', 90: 'right', 180: 'down', 270: 'left' } as Record<number, Dir>)[((rot % 360) + 360) % 360] ?? 'up');
    const opposite: Record<Dir, Dir> = { up: 'down', down: 'up', left: 'right', right: 'left' };
    const dirsOf = (b: Booth): Dir[] => {
        const back = backDir(b.rotation ?? 0);
        return drawing.chairSide === 'front' ? [opposite[back]] : drawing.chairSide === 'both' ? [back, opposite[back]] : [back];
    };
    const EPS = 1e-6;
    const overlap1 = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 - EPS && b0 < a1 - EPS;
    const extend = (t: R, d: Dir, e: number): R =>
        d === 'up' ? { x: t.x, y: t.y - e, w: t.w, h: t.h + e }
        : d === 'down' ? { x: t.x, y: t.y, w: t.w, h: t.h + e }
        : d === 'left' ? { x: t.x - e, y: t.y, w: t.w + e, h: t.h }
        : { x: t.x, y: t.y, w: t.w + e, h: t.h };
    const hit = (a: R, b: R) => overlap1(a.x, a.x + a.w, b.x, b.x + b.w) && overlap1(a.y, a.y + a.h, b.y, b.y + b.h);

    // 2. 他のテーブルとの距離で伸びを決める
    const ext = new Map<string, Partial<Record<Dir, number>>>();
    for (const { b, t } of tables) {
        const m: Partial<Record<Dir, number>> = {};
        for (const d of dirsOf(b)) {
            let e = c;
            for (const o of [...tables, ...solid]) {
                if (o.b.id === b.id) continue;
                const u = o.t;
                let gap = Infinity;
                if (d === 'up' && overlap1(t.x, t.x + t.w, u.x, u.x + u.w) && u.y + u.h <= t.y + EPS) gap = t.y - (u.y + u.h);
                if (d === 'down' && overlap1(t.x, t.x + t.w, u.x, u.x + u.w) && u.y >= t.y + t.h - EPS) gap = u.y - (t.y + t.h);
                if (d === 'left' && overlap1(t.y, t.y + t.h, u.y, u.y + u.h) && u.x + u.w <= t.x + EPS) gap = t.x - (u.x + u.w);
                if (d === 'right' && overlap1(t.y, t.y + t.h, u.y, u.y + u.h) && u.x >= t.x + t.w - EPS) gap = u.x - (t.x + t.w);
                if (gap === Infinity) continue;
                const facing = !('isBlocker' in o) && dirsOf(o.b).includes(opposite[d]);
                e = Math.min(e, Math.max(0, facing ? gap / 2 : gap));
            }
            m[d] = e;
        }
        ext.set(b.id, m);
    }

    // 3. 残った重なりは後から処理する方を縮める（横向きの列を後回しにする）
    const order = [...tables].sort((a, b) => {
        const sa = a.b.rotation === 90 || a.b.rotation === 270 ? 1 : 0;
        const sb = b.b.rotation === 90 || b.b.rotation === 270 ? 1 : 0;
        return sa - sb;
    });
    const done: R[] = [];
    const result = new Map<string, R>();
    const tableRects = [...tables.map(x => x.t), ...blockers];
    for (const { b, t } of order) {
        let r = t;
        for (const d of dirsOf(b)) {
            let e = ext.get(b.id)?.[d] ?? 0;
            // 少しずつ縮めて、確定済みの長方形・他のテーブルと重ならない長さにする
            while (e > EPS) {
                const cand = extend(r, d, e);
                if (!done.some(o => hit(cand, o)) && !tableRects.some(o => o !== t && hit(cand, o))) break;
                e = Math.max(0, e - 0.05);
            }
            r = extend(r, d, e);
        }
        done.push(r);
        result.set(b.id, r);
    }

    // 4. 線どうしがくっつかないよう少し内側へ
    for (const [id, r] of result) {
        const g = Math.min(gapGrid, r.w / 4, r.h / 4);
        result.set(id, { x: r.x + g / 2, y: r.y + g / 2, w: r.w - g, h: r.h - g });
    }
    return result;
};

/**
 * スタッフ用図面の椅子マーク（会場座標・グリッド単位）。
 * テーブルの奥側（向き0°で上）に並べ、ほかのテーブル・椅子と重なるものは小さくするか省く。
 */
export const computeChairMarks = (
    booths: Booth[],
    dims: DimensionSettings,
    chairMm: number,
    blockers: { x: number; y: number; w: number; h: number }[] = [],
): Map<string, { x: number; y: number; size: number }[]> => {
    type R = { x: number; y: number; w: number; h: number };
    const EPS = 1e-6;
    const hit = (a: R, b: R) => a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
    const tables = booths.map(b => ({ b, t: getBoothGridBounds(b, dims) as R }));
    const solid: R[] = [...tables.map(x => x.t), ...blockers];
    const placed: R[] = [];
    const out = new Map<string, { x: number; y: number; size: number }[]>();
    const gap = 0.06;
    for (const { b, t } of tables) {
        const n = Math.max(0, Math.min(20, b.chairs ?? 0));
        if (!n) continue;
        const rot = (((b.rotation ?? 0) % 360) + 360) % 360;
        const horizontal = rot === 0 || rot === 180; // 椅子が上下に並ぶ
        const along = horizontal ? t.w : t.h;
        const slot = along / n;
        const marks: { x: number; y: number; size: number }[] = [];
        for (let i = 0; i < n; i++) {
            for (const scale of [1, 0.7, 0.5]) {
                const size = Math.min(chairMm / dims.gridUnitMm, slot * 0.8) * scale;
                const offAlong = slot * i + (slot - size) / 2;
                let r: R;
                if (rot === 0)        r = { x: t.x + offAlong, y: t.y - gap - size, w: size, h: size };
                else if (rot === 180) r = { x: t.x + offAlong, y: t.y + t.h + gap, w: size, h: size };
                else if (rot === 90)  r = { x: t.x + t.w + gap, y: t.y + offAlong, w: size, h: size };
                else                  r = { x: t.x - gap - size, y: t.y + offAlong, w: size, h: size };
                if (!solid.some(s => hit(r, s)) && !placed.some(s => hit(r, s))) {
                    placed.push(r);
                    marks.push({ x: r.x, y: r.y, size });
                    break;
                }
            }
        }
        out.set(b.id, marks);
    }
    return out;
};
