import { Booth } from '@/types/layout';
import { getBoothGridBounds, getEntranceGridBounds, getObstacleGridBounds, type GridRect } from '@/utils/boothGeometry';
import { distanceToNearestOutlet } from '@/utils/drawing';
import type { SeatingDocument } from './document';

/** 席どうし・席と会場の位置関係。距離はすべて mm */

export type Space = Pick<SeatingDocument, 'venue' | 'obstacles' | 'entrances' | 'outlets' | 'dimensions'>;

/** 接しているだけの席を重なりとみなさないための余裕（マス） */
const TOUCH = 0.02;
/** 壁からこの距離までにある席を、壁沿いとみなす */
const WALL_REACH_MM = 1500;
/** 短い辺どうしのすき間がここまでなら、隣の席とみなす（通路は600mm以上） */
const NEXT_GAP_MM = 500;

export const intersects = (a: GridRect, b: GridRect) =>
    a.x + TOUCH < b.x + b.w && b.x + TOUCH < a.x + a.w && a.y + TOUCH < b.y + b.h && b.y + TOUCH < a.y + a.h;

export const isNearWall = (space: Space, b: Booth): boolean => {
    if (b.slotZone) return b.slotZone === 'wall';
    const r = getBoothGridBounds(b, space.dimensions);
    const reach = WALL_REACH_MM / space.dimensions.gridUnitMm;
    const { cols, rows } = space.venue;
    return r.x < reach || r.y < reach || r.x + r.w > cols - reach || r.y + r.h > rows - reach
        || space.obstacles.filter(o => o.type === 'wall').some(o => {
            const w = getObstacleGridBounds(o);
            return intersects({ x: r.x - reach, y: r.y - reach, w: r.w + reach * 2, h: r.h + reach * 2 }, w);
        });
};

const rectGap = (a: GridRect, b: GridRect) =>
    Math.hypot(Math.max(0, a.x - b.x - b.w, b.x - a.x - a.w), Math.max(0, a.y - b.y - b.h, b.y - a.y - a.h));

/** 席の短い辺の外側（隣の席が来るところ）。長い辺は、お客様側と出展者側なので隣には数えない */
const besides = (b: Booth, r: GridRect, reach: number): [GridRect, GridRect] =>
    b.rotation === 90 || b.rotation === 270
        ? [{ ...r, y: r.y - reach, h: reach }, { ...r, y: r.y + r.h, h: reach }]
        : [{ ...r, x: r.x - reach, w: reach }, { ...r, x: r.x + r.w, w: reach }];

export interface SeatMetrics {
    /** 席と席のすき間。接していれば 0 */
    gap: (i: number, j: number) => number;
    /** 隣どうしの席か（ロの字の角で接している席も含む） */
    beside: (i: number, j: number) => boolean;
    /** 片側に隣の席が無い、列の端の席か */
    isEnd: (i: number) => boolean;
    toOutlet: (i: number) => number;
    toEntrance: (i: number) => number;
    toCorner: (i: number) => number;
}

export const measureSeats = (space: Space, seats: Booth[]): SeatMetrics => {
    const u = space.dimensions.gridUnitMm;
    const n = seats.length;
    const rects = seats.map(b => getBoothGridBounds(b, space.dimensions));
    const gaps = new Float64Array(n * n);
    const next = new Uint8Array(n * n);
    const sides = seats.map((b, i) => besides(b, rects[i], NEXT_GAP_MM / u));
    const open = seats.map(() => 0);

    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) gaps[i * n + j] = gaps[j * n + i] = rectGap(rects[i], rects[j]) * u;
        for (const side of sides[i]) {
            let taken = false;
            for (let j = 0; j < n; j++) {
                if (j === i || !intersects(side, rects[j])) continue;
                taken = true;
                next[i * n + j] = next[j * n + i] = 1;
            }
            if (!taken) open[i]++;
        }
    }

    const { cols, rows } = space.venue;
    const entrances = space.entrances.map(getEntranceGridBounds);
    const corners = [[0, 0], [cols, 0], [0, rows], [cols, rows]].map(([x, y]) => ({ x, y, w: 0, h: 0 }));
    const nearest = (r: GridRect, to: GridRect[]) => (to.length ? Math.min(...to.map(t => rectGap(r, t))) * u : Infinity);
    return {
        gap: (i, j) => gaps[i * n + j],
        beside: (i, j) => next[i * n + j] === 1,
        isEnd: i => open[i] > 0,
        toOutlet: i => distanceToNearestOutlet(seats[i], space.outlets, space.dimensions) * u,
        toEntrance: i => nearest(rects[i], entrances),
        toCorner: i => nearest(rects[i], corners),
    };
};
