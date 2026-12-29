import { Booth, DimensionSettings, Entrance, Obstacle, Outlet } from '@/types/layout';
import {
    getBoothSizeMm,
    getEntranceGridBounds,
    getObstacleGridBounds,
    rectsOverlap,
    type GridRect,
} from '@/utils/boothGeometry';
import { distanceToNearestOutlet } from '@/utils/drawing';
import { naturalCompare } from '@/utils/layoutAlgorithm';
import { boothZoneFromText, parseSize } from '@/utils/csvParser';

/**
 * 配置テンプレート。
 *   1. シートの出展者を「席タイプ」ごとに数える
 *   2. 数に合わせて、空席の枠（壁沿い＋ロの字の島）を会場に並べる
 *   3. あとから（または自動で）誰をどの席に置くか割り当てる
 */

export type SlotPlacement = 'wall' | 'island';

export interface SeatTypeGroup {
    key: string;        // 席タイプ（ボディケアブース大 / 1テーブル など）
    count: number;      // 必要な席数
    widthMm: number;
    depthMm: number;
    size: Booth['size'];
    sizeMm?: Booth['sizeMm'];
    wallPreferred: number; // 壁側希望の人数
    power: number;         // 電源が必要な人数
}

export interface TemplateOptions {
    /** ロの字の上下の辺に並べる卓数（基本卓の幅で換算） */
    islandCols: number;
    /** ロの字の左右の辺に並べる卓数 */
    islandRows: number;
    /** 通路幅 (mm)。島と島、島と壁沿い席の間 */
    aisleMm: number;
    /** 壁沿い席の背面（壁とテーブルの間・椅子のスペース）(mm) */
    wallGapMm: number;
    /** ロの字の内側（出展者が座る側）の最小幅 (mm) */
    innerMinMm: number;
    /** 席タイプごとの置き場所 */
    placements: Record<string, SlotPlacement>;
    /** 席タイプごとに足す予備の空席 */
    spare: number;
}

export const DEFAULT_TEMPLATE_OPTIONS: TemplateOptions = {
    islandCols: 3,
    islandRows: 1,
    aisleMm: 1800,
    wallGapMm: 900,
    innerMinMm: 1200,
    placements: {},
    spare: 0,
};

/** 席タイプのキー。シートの表記があればそれ、無ければ大きさから作る */
export const seatTypeKey = (b: Booth): string =>
    b.boothType
    ?? (b.sizeMm ? `${b.sizeMm.width}×${b.sizeMm.depth}mm` : `${b.size}テーブル`);

/** 席から離れた、未配置の出展者。大きさは座っていた席ではなく、申し込んだものに戻す */
const toWaiting = (b: Booth): Booth => ({
    ...b, isPlaced: false, slotZone: undefined, slotType: undefined, fixed: undefined,
    ...(b.applicant ? { size: parseSize(b.applicant.boothName), sizeMm: undefined } : {}),
});

/** 出展者（空席ではないブース）を席タイプごとに数える */
export const groupSeatTypes = (booths: Booth[], dims: DimensionSettings): SeatTypeGroup[] => {
    const map = new Map<string, SeatTypeGroup>();
    for (const b of booths) {
        if (b.isEmptySlot) continue;
        const key = seatTypeKey(b);
        const g = map.get(key);
        if (g) {
            g.count++;
            if (b.preferences.wall) g.wallPreferred++;
            if (b.preferences.power) g.power++;
            continue;
        }
        const wanted = toWaiting(b);
        const { width, depth } = getBoothSizeMm(wanted, dims);
        map.set(key, {
            key, count: 1, widthMm: width, depthMm: depth, size: wanted.size, sizeMm: wanted.sizeMm,
            wallPreferred: b.preferences.wall ? 1 : 0,
            power: b.preferences.power ? 1 : 0,
        });
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
};

/** 置き場所の初期値。タイプ名の「壁側／内側」を優先し、無ければボディケア系や壁側希望が多いタイプを壁沿いにする */
export const defaultPlacement = (g: SeatTypeGroup): SlotPlacement => {
    // 申込タイプに「壁側」「内側」が書かれていればそれに従う
    const zone = boothZoneFromText(g.key);
    if (zone) return zone;
    return /ボディケア|施術|マッサージ/.test(g.key) || g.wallPreferred * 2 > g.count ? 'wall' : 'island';
};

interface Venue {
    cols: number;
    rows: number;
    obstacles: Obstacle[];
    entrances: Entrance[];
}

type Placed = { x: number; y: number; w: number; h: number; rotation: Booth['rotation'] };

/** 列番号から A, B, ..., Z, AA ... を作る */
const letter = (n: number): string => {
    let s = '';
    let i = n;
    while (i >= 0) { s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26) - 1; }
    return s;
};

export interface TemplateResult {
    booths: Booth[];
    wallSlots: number;
    islandCount: number;
    islandSlots: number;
    /** 会場に入りきらず未配置になった席の数 */
    overflow: number;
}

/**
 * テンプレートで空席を作る。既存の空席は捨て、出展者は全員未配置に戻す
 * （割り当ては assignSlots で行う）。
 */
export const generateTemplate = (
    booths: Booth[],
    venue: Venue,
    dims: DimensionSettings,
    opts: TemplateOptions,
): TemplateResult => {
    const u = dims.gridUnitMm;
    const g = (mm: number) => mm / u;
    const groups = groupSeatTypes(booths, dims);

    // ── 置けない場所: 壁・柱・入口（入口の前は通路ぶん空ける） ──
    const aisle = g(opts.aisleMm);
    const blocked: GridRect[] = [
        ...venue.obstacles.map(getObstacleGridBounds),
        ...venue.entrances.map(e => {
            const r = getEntranceGridBounds(e);
            return { x: r.x - aisle / 2, y: r.y - aisle / 2, w: r.w + aisle, h: r.h + aisle };
        }),
    ];
    const taken: GridRect[] = [];
    const EPS = 1e-6;
    const isFree = (r: GridRect) =>
        r.x >= -EPS && r.y >= -EPS && r.x + r.w <= venue.cols + EPS && r.y + r.h <= venue.rows + EPS
        && !blocked.some(o => rectsOverlap(r, o))
        && !taken.some(o => rectsOverlap(r, o));

    const slots: Booth[] = [];
    let serial = 0;
    const makeSlot = (group: SeatTypeGroup, p: Placed, zone: SlotPlacement, seatNumber: string): Booth => ({
        id: `slot-${Date.now().toString(36)}-${serial++}`,
        name: '空き',
        seatNumber,
        size: group.size,
        sizeMm: group.sizeMm,
        boothType: group.key,
        category: 'その他',
        preferences: { wall: zone === 'wall' },
        isEmptySlot: true,
        slotZone: zone,
        x: p.x, y: p.y, rotation: p.rotation, isPlaced: true,
    });

    // 予備を含めた必要数（タイプごと）
    const need = new Map(groups.map(gr => [gr.key, gr.count + Math.max(0, Math.round(opts.spare))]));
    const placementOf = (gr: SeatTypeGroup) => opts.placements[gr.key] ?? defaultPlacement(gr);

    // ── 1. 壁沿い ────────────────────────────────────────────────
    const wallGap = g(opts.wallGapMm);
    const wallGroups = groups.filter(gr => placementOf(gr) === 'wall');
    const maxDepth = Math.max(0, ...wallGroups.map(gr => g(gr.depthMm)));
    // 角は左右の列のために空けておく
    const corner = wallGap + maxDepth;
    let wallCount = 0;
    const wallOverflow: SeatTypeGroup[] = [];

    /**
     * 辺に沿って席を並べる。向きは「背中（椅子側）が壁」になるようにする。
     *   上辺: 0° / 右辺: 90° / 下辺: 180° / 左辺: 270°
     */
    type Side = 'top' | 'right' | 'bottom' | 'left';
    const sides: Side[] = ['top', 'right', 'bottom', 'left'];
    const cursor: Record<Side, number> = { top: corner, right: corner, bottom: venue.cols - corner, left: venue.rows - corner };
    const STEP = 0.5;

    const tryPlaceOnWall = (gr: SeatTypeGroup): Placed | null => {
        const W = g(gr.widthMm), D = g(gr.depthMm);
        for (const side of sides) {
            while (true) {
                let p: Placed;
                if (side === 'top') {
                    if (cursor.top + W > venue.cols - corner + EPS) break;
                    p = { x: cursor.top, y: wallGap, w: W, h: D, rotation: 0 };
                } else if (side === 'right') {
                    if (cursor.right + W > venue.rows - corner + EPS) break;
                    p = { x: venue.cols - wallGap - D, y: cursor.right, w: D, h: W, rotation: 90 };
                } else if (side === 'bottom') {
                    if (cursor.bottom - W < corner - EPS) break;
                    p = { x: cursor.bottom - W, y: venue.rows - wallGap - D, w: W, h: D, rotation: 180 };
                } else {
                    if (cursor.left - W < corner - EPS) break;
                    p = { x: wallGap, y: cursor.left - W, w: D, h: W, rotation: 270 };
                }
                if (isFree(p)) {
                    if (side === 'top' || side === 'right') cursor[side] += W; else cursor[side] -= W;
                    return p;
                }
                // ふさがっていたら少しずらして探す
                if (side === 'top' || side === 'right') cursor[side] += STEP; else cursor[side] -= STEP;
            }
        }
        return null;
    };

    for (const gr of wallGroups) {
        let n = need.get(gr.key) ?? 0;
        while (n > 0) {
            const p = tryPlaceOnWall(gr);
            if (!p) break;
            taken.push(p);
            slots.push(makeSlot(gr, p, 'wall', `A-${String(++wallCount).padStart(2, '0')}`));
            n--;
        }
        need.set(gr.key, n);
        if (n > 0) wallOverflow.push(gr); // 壁に入りきらない分は島へ
    }

    // ── 2. ロの字の島 ───────────────────────────────────────────
    // 壁沿い席がある辺は、その前に通路を空けた内側だけを使う
    const inset = (wallCount > 0 ? corner : 0) + aisle;
    const zone = { x: inset, y: inset, w: venue.cols - inset * 2, h: venue.rows - inset * 2 };

    let islandIndex = 0;
    let islandSlots = 0;
    const islandGroups = [...groups.filter(gr => placementOf(gr) === 'island'), ...wallOverflow];

    for (const gr of islandGroups) {
        let n = need.get(gr.key) ?? 0;
        if (n <= 0) continue;
        const W = g(gr.widthMm), D = g(gr.depthMm);
        // 卓数は基本卓の幅で換算する（半テーブルなら倍の数を並べる）
        const k = Math.max(1, Math.round(opts.islandCols * dims.baseTableWidthMm / gr.widthMm));
        const m = Math.max(0, Math.round(opts.islandRows * dims.baseTableWidthMm / gr.widthMm));
        let kk = k;
        // 左右の列が重ならないよう、横幅は奥行2つ＋内側の幅を確保する
        while (kk * W < 2 * D + g(opts.innerMinMm) && kk < 50) kk++;
        const innerH = Math.max(m * W, g(opts.innerMinMm));
        const IW = kk * W;
        const IH = 2 * D + innerH;

        // 島の中の席の並び（時計回り）。背中（椅子側）が内側を向く。
        const ring: Placed[] = [];
        for (let i = 0; i < kk; i++) ring.push({ x: i * W, y: 0, w: W, h: D, rotation: 180 });
        for (let j = 0; j < m; j++) ring.push({ x: IW - D, y: D + j * W, w: D, h: W, rotation: 270 });
        for (let i = kk - 1; i >= 0; i--) ring.push({ x: i * W, y: D + innerH, w: W, h: D, rotation: 0 });
        for (let j = m - 1; j >= 0; j--) ring.push({ x: 0, y: D + j * W, w: D, h: W, rotation: 90 });

        // 島を会場の中央寄せで敷き詰める
        const nx = Math.max(1, Math.floor((zone.w + aisle) / (IW + aisle)));
        const ny = Math.max(1, Math.floor((zone.h + aisle) / (IH + aisle)));
        const offX = zone.x + Math.max(0, (zone.w - (nx * IW + (nx - 1) * aisle)) / 2);
        const offY = zone.y + Math.max(0, (zone.h - (ny * IH + (ny - 1) * aisle)) / 2);

        for (let row = 0; row < ny && n > 0; row++) {
            for (let col = 0; col < nx && n > 0; col++) {
                const ox = Math.round((offX + col * (IW + aisle)) * 2) / 2;
                const oy = Math.round((offY + row * (IH + aisle)) * 2) / 2;
                const foot = { x: ox, y: oy, w: IW, h: IH };
                if (!isFree(foot)) continue;
                const prefix = letter(1 + islandIndex);
                islandIndex++;
                taken.push(foot);
                let seat = 0;
                for (const r of ring) {
                    if (n <= 0) break;
                    const p = { ...r, x: ox + r.x, y: oy + r.y };
                    slots.push(makeSlot(gr, p, 'island', `${prefix}-${String(++seat).padStart(2, '0')}`));
                    islandSlots++;
                    n--;
                }
            }
        }
        need.set(gr.key, n);
    }

    // ── 3. 入りきらなかった分は未配置の空席にする ─────────────────
    let overflow = 0;
    for (const gr of groups) {
        const n = need.get(gr.key) ?? 0;
        for (let i = 0; i < n; i++) {
            overflow++;
            slots.push({ ...makeSlot(gr, { x: 0, y: 0, w: 0, h: 0, rotation: 0 }, 'island', `X-${String(overflow).padStart(2, '0')}`), isPlaced: false });
        }
    }

    // 出展者は全員未配置に戻す（席番号はテンプレートの番号を使うので外さない）
    const exhibitors = booths
        .filter(b => !b.isEmptySlot)
        .map(toWaiting);

    return {
        booths: [...slots, ...exhibitors],
        wallSlots: wallCount,
        islandCount: islandIndex,
        islandSlots,
        overflow,
    };
};

/** 出展者の中身（位置・大きさ以外）を空席に移す */
export const fillSlot = (slot: Booth, ex: Booth, keepSlotNumber: boolean): Booth => ({
    ...slot,
    applicantKey: ex.applicantKey,
    applicant: ex.applicant,
    name: ex.name,
    seatNumber: keepSlotNumber ? slot.seatNumber : (ex.seatNumber ?? slot.seatNumber),
    category: ex.category,
    preferences: ex.preferences,
    chairs: ex.chairs,
    options: ex.options,
    note: ex.note,
    menu: ex.menu,
    genres: ex.genres,
    fixed: undefined,
    color: ex.color,
    strokeColor: ex.strokeColor,
    fillColor: ex.fillColor,
    textColor: ex.textColor,
    fontSize: ex.fontSize,
    boothType: ex.boothType ?? slot.boothType,
    slotType: slot.slotType ?? slot.boothType,
    isEmptySlot: false,
});

/** 1人を指定の空席に割り当てる */
export const assignToSlot = (booths: Booth[], slotId: string, exhibitorId: string, keepSlotNumber = true): Booth[] => {
    const ex = booths.find(b => b.id === exhibitorId);
    const slot = booths.find(b => b.id === slotId);
    if (!ex || !slot) return booths;
    return booths
        .filter(b => b.id !== exhibitorId)
        .map(b => (b.id === slotId ? fillSlot(slot, ex, keepSlotNumber) : b));
};

/** 席から出展者を外した、空席 */
export const emptySlotOf = (b: Booth): Booth => ({
    ...b, name: '空き', category: 'その他', chairs: undefined, options: undefined, note: undefined,
    menu: undefined, genres: undefined, fixed: undefined,
    color: undefined, strokeColor: undefined, fillColor: undefined, textColor: undefined,
    applicantKey: undefined, applicant: undefined, boothType: b.slotType ?? b.boothType, slotType: undefined,
    preferences: { wall: b.slotZone === 'wall' }, isEmptySlot: true,
});

let exhibitorSerial = 0;

/** 席から外した、未配置の出展者 */
export const exhibitorOf = (b: Booth): Booth => ({
    ...toWaiting(b), id: `ex-${Date.now().toString(36)}-${exhibitorSerial++}`, isEmptySlot: false,
});

/** 席を空席に戻す。座っていた出展者は未配置トレイへ */
export const vacateSlot = (booths: Booth[], slotId: string): Booth[] => {
    const b = booths.find(x => x.id === slotId);
    if (!b || b.isEmptySlot) return booths;
    return [...booths.map(x => (x.id === slotId ? emptySlotOf(b) : x)), exhibitorOf(b)];
};

/**
 * 2つの席の中身を入れ替える。位置と大きさは席のもの。相手が未配置の人なら、その人を座らせて、いまの人を未配置に戻す。
 * 席番号は、テンプレートでつくった席なら席に残し、シートの番号で取り込んだブースなら人に付いていく。
 */
export const swapOccupants = (booths: Booth[], aId: string, bId: string): Booth[] => {
    const a = booths.find(b => b.id === aId), b = booths.find(x => x.id === bId);
    if (!a || !b || a === b || (a.isPlaced === false && b.isPlaced === false)) return booths;
    if (a.isPlaced === false) return swapOccupants(booths, bId, aId);
    const put = (seat: Booth, person: Booth) => (person.isEmptySlot
        ? emptySlotOf(seat)
        : fillSlot(emptySlotOf(seat), person, !!(seat.isEmptySlot || seat.slotZone || seat.slotType)));
    if (b.isPlaced === false) {
        const next = booths.filter(x => x !== b).map(x => (x === a ? put(a, b) : x));
        return a.isEmptySlot ? next : [...next, exhibitorOf(a)];
    }
    return booths.map(x => (x === a ? put(a, b) : x === b ? put(b, a) : x));
};

export interface AssignOptions {
    /** 同じカテゴリを隣り合わせにまとめる */
    groupByCategory: boolean;
    /** 電源が必要な人をコンセントの近くに */
    powerNearOutlet: boolean;
    /** 壁側希望の人を壁沿い席に */
    wallPreference: boolean;
    /** 席番号は席（テンプレート）の番号を使う */
    keepSlotNumber: boolean;
    /** 隣・近く・離すなどの希望に合わせる */
    followWishes: boolean;
    /** 似たメニューの人どうしを離す */
    separateMenus: boolean;
    /** カテゴリの並び順（AI の指示で変えられる） */
    categoryOrder?: string[];
}

export const DEFAULT_ASSIGN_OPTIONS: AssignOptions = {
    groupByCategory: true,
    powerNearOutlet: true,
    wallPreference: true,
    keepSlotNumber: true,
    followWishes: true,
    separateMenus: true,
};

/**
 * 未配置の出展者を、同じ席タイプの空席へ自動で割り当てる。
 * 優先順: 電源が必要な人 → コンセントに近い席 / 壁側希望 → 壁沿い席 / 残りはカテゴリ順に並べて埋める。
 */
export const assignSlots = (
    booths: Booth[],
    outlets: Outlet[],
    dims: DimensionSettings,
    opts: AssignOptions = DEFAULT_ASSIGN_OPTIONS,
): { booths: Booth[]; assigned: number; left: number } => {
    let result = [...booths];
    let assigned = 0;
    const waiting = booths.filter(b => !b.isEmptySlot && b.isPlaced === false);
    const byType = new Map<string, Booth[]>();
    waiting.forEach(b => {
        const k = seatTypeKey(b);
        byType.set(k, [...(byType.get(k) ?? []), b]);
    });

    const catRank = (c: string) => {
        const i = opts.categoryOrder?.indexOf(c) ?? -1;
        return i >= 0 ? i : 999;
    };

    for (const [type, people] of byType) {
        const free = () => result
            .filter(b => b.isEmptySlot && b.isPlaced !== false && seatTypeKey(b) === type)
            .sort((a, b) => naturalCompare(a.seatNumber ?? '', b.seatNumber ?? ''));
        const remaining = [...people];
        const take = (ex: Booth, slot: Booth) => {
            result = assignToSlot(result, slot.id, ex.id, opts.keepSlotNumber);
            remaining.splice(remaining.indexOf(ex), 1);
            assigned++;
        };

        if (opts.powerNearOutlet && outlets.length > 0) {
            for (const ex of people.filter(p => p.preferences.power)) {
                const slots = free();
                if (!slots.length) break;
                const best = slots.reduce((a, b) =>
                    distanceToNearestOutlet(b, outlets, dims) < distanceToNearestOutlet(a, outlets, dims) ? b : a);
                take(ex, best);
            }
        }
        if (opts.wallPreference) {
            for (const ex of remaining.filter(p => p.preferences.wall)) {
                const slot = free().find(s => s.slotZone === 'wall');
                if (!slot) break;
                take(ex, slot);
            }
        }
        const ordered = [...remaining].sort((a, b) => {
            if (opts.groupByCategory) {
                const r = catRank(a.category) - catRank(b.category) || a.category.localeCompare(b.category, 'ja');
                if (r) return r;
            }
            return naturalCompare(a.seatNumber ?? a.name, b.seatNumber ?? b.name);
        });
        for (const ex of ordered) {
            const slot = free()[0];
            if (!slot) break;
            take(ex, slot);
        }
    }

    const left = result.filter(b => !b.isEmptySlot && b.isPlaced === false).length;
    return { booths: result, assigned, left };
};

/**
 * AI の自由配置などで重なった・はみ出したブースを、近くの空いている場所へずらす。
 * 位置が決まっているもの（問題の無いもの）から順に確定させる。
 */
export const repairLayout = (
    booths: Booth[],
    venue: Venue,
    dims: DimensionSettings,
): { booths: Booth[]; moved: number; failed: number } => {
    const blocked: GridRect[] = [
        ...venue.obstacles.map(getObstacleGridBounds),
        ...venue.entrances.map(getEntranceGridBounds),
    ];
    const taken: GridRect[] = [];
    const bounds = (b: Booth): GridRect => {
        const { width, depth } = getBoothSizeMm(b, dims);
        const swapped = b.rotation === 90 || b.rotation === 270;
        const w = (swapped ? depth : width) / dims.gridUnitMm;
        const h = (swapped ? width : depth) / dims.gridUnitMm;
        return { x: b.x, y: b.y, w, h };
    };
    const ok = (r: GridRect) =>
        r.x >= 0 && r.y >= 0 && r.x + r.w <= venue.cols + 1e-6 && r.y + r.h <= venue.rows + 1e-6
        && !blocked.some(o => rectsOverlap(r, o)) && !taken.some(o => rectsOverlap(r, o));

    let moved = 0, failed = 0;
    const placed = booths.filter(b => b.isPlaced !== false);
    const fine: Booth[] = [];
    const bad: Booth[] = [];
    // まず問題の無いものを確定（他と重なっていないもの）
    for (const b of placed) {
        const r = bounds(b);
        if (ok(r)) { taken.push(r); fine.push(b); } else bad.push(b);
    }
    const fixed = new Map<string, Booth>();
    for (const b of bad) {
        const r0 = bounds(b);
        let found: GridRect | null = null;
        const maxR = Math.max(venue.cols, venue.rows);
        for (let rad = 0.5; rad <= maxR && !found; rad += 0.5) {
            for (let dx = -rad; dx <= rad && !found; dx += 0.5) {
                for (const dy of [-rad, rad]) {
                    const c = { ...r0, x: Math.round((r0.x + dx) * 2) / 2, y: Math.round((r0.y + dy) * 2) / 2 };
                    if (ok(c)) { found = c; break; }
                }
            }
            for (let dy = -rad + 0.5; dy <= rad - 0.5 && !found; dy += 0.5) {
                for (const dx of [-rad, rad]) {
                    const c = { ...r0, x: Math.round((r0.x + dx) * 2) / 2, y: Math.round((r0.y + dy) * 2) / 2 };
                    if (ok(c)) { found = c; break; }
                }
            }
        }
        if (found) {
            taken.push(found);
            fixed.set(b.id, { ...b, x: found.x, y: found.y });
            moved++;
        } else {
            fixed.set(b.id, { ...b, isPlaced: false });
            failed++;
        }
    }
    return { booths: booths.map(b => fixed.get(b.id) ?? b), moved, failed };
};

// ─────────────────────────────────────────────────────────────
// メモ・ラフ図から読み取った「席の列」で空席を作る
// ─────────────────────────────────────────────────────────────

/** 出展者が座る側（椅子のある側）。来場者は反対側から来る */
export type ChairSide = 'up' | 'right' | 'down' | 'left';

/** 一直線に並ぶ席のまとまり。椅子が上下なら右へ、左右なら下へ並べる */
export interface SeatLine {
    /** 最初の席の左上 (mm, 会場の左上が原点) */
    xMm: number;
    yMm: number;
    count: number;
    chairs: ChairSide;
    /** 席タイプの名前（シートの表記）。空なら残っているタイプから選ぶ */
    type?: string;
    /** 席番号の頭文字。同じ島の列は同じにする */
    group?: string;
    zone?: SlotPlacement;
}

export interface LinesResult {
    booths: Booth[];
    placed: number;
    /** 会場に置けず未配置になった空席 */
    overflow: number;
    /** 図には席があったが、席タイプの数が足りず作らなかった数 */
    skipped: number;
    moved: number;
}

const ROT: Record<ChairSide, Booth['rotation']> = { up: 0, right: 90, down: 180, left: 270 };

export const generateFromLines = (
    booths: Booth[],
    venue: Venue,
    dims: DimensionSettings,
    lines: SeatLine[],
    spare = 0,
): LinesResult => {
    const u = dims.gridUnitMm;
    const g = (mm: number) => mm / u;
    const groups = groupSeatTypes(booths, dims);
    const need = new Map(groups.map(gr => [gr.key, gr.count + Math.max(0, Math.round(spare))]));
    const wallBand = g(1500);

    const pickGroup = (wanted: string | undefined, zone: SlotPlacement): SeatTypeGroup | undefined => {
        const left = groups.filter(gr => (need.get(gr.key) ?? 0) > 0);
        if (!left.length) return undefined;
        const w = (wanted ?? '').trim();
        if (w) {
            const hit = left.find(gr => gr.key === w)
                ?? left.find(gr => gr.key.includes(w) || w.includes(gr.key));
            if (hit) return hit;
        }
        return left.find(gr => defaultPlacement(gr) === zone) ?? left[0];
    };

    const slots: Booth[] = [];
    const counters = new Map<string, number>();
    let serial = 0, skipped = 0, autoGroup = 0;

    for (const line of lines) {
        const horizontal = line.chairs === 'up' || line.chairs === 'down';
        const rotation = ROT[line.chairs] ?? 0;
        // 始点だけ 1/4 マスにそろえ、あとは席の幅ずつ足す（席ごとに丸めると隣とわずかに重なる）
        let cx = Math.round(g(line.xMm) * 4) / 4, cy = Math.round(g(line.yMm) * 4) / 4;
        const prefix = (line.group || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3) || letter(autoGroup++);
        const n = Math.max(0, Math.min(200, Math.round(line.count)));
        for (let i = 0; i < n; i++) {
            // 壁から 1.5m 以内の席は壁沿いとみなす
            const nearWall = cx < wallBand || cy < wallBand
                || cx + 1 > venue.cols - wallBand || cy + 1 > venue.rows - wallBand;
            const zone: SlotPlacement = line.zone ?? (nearWall ? 'wall' : 'island');
            const gr = pickGroup(line.type, zone);
            if (!gr) { skipped += n - i; break; }
            need.set(gr.key, (need.get(gr.key) ?? 0) - 1);
            const W = g(gr.widthMm);
            const no = (counters.get(prefix) ?? 0) + 1;
            counters.set(prefix, no);
            slots.push({
                id: `slot-${Date.now().toString(36)}-${serial++}`,
                name: '空き',
                seatNumber: `${prefix}-${String(no).padStart(2, '0')}`,
                size: gr.size,
                sizeMm: gr.sizeMm,
                boothType: gr.key,
                category: 'その他',
                preferences: { wall: zone === 'wall' },
                isEmptySlot: true,
                slotZone: zone,
                x: cx,
                y: cy,
                rotation,
                isPlaced: true,
            });
            if (horizontal) cx += W; else cy += W;
        }
    }

    // 図に無かった分は未配置の空席にする
    let overflow = 0;
    for (const gr of groups) {
        const n = need.get(gr.key) ?? 0;
        for (let i = 0; i < n - Math.max(0, Math.round(spare)); i++) {
            overflow++;
            slots.push({
                id: `slot-${Date.now().toString(36)}-${serial++}`,
                name: '空き', seatNumber: `X-${String(overflow).padStart(2, '0')}`,
                size: gr.size, sizeMm: gr.sizeMm, boothType: gr.key, category: 'その他',
                preferences: { wall: false }, isEmptySlot: true, slotZone: 'island',
                x: 0, y: 0, rotation: 0, isPlaced: false,
            });
        }
    }

    // 重なり・はみ出し・柱との重なりを直す
    const repaired = repairLayout(slots, venue, dims);
    overflow += repaired.failed;

    const exhibitors = booths.filter(b => !b.isEmptySlot).map(toWaiting);
    return {
        booths: [...repaired.booths, ...exhibitors],
        placed: repaired.booths.filter(b => b.isPlaced !== false).length,
        overflow,
        skipped,
        moved: repaired.moved,
    };
};
