import { getBoothGridBounds, getEntranceGridBounds, getObstacleGridBounds, type GridRect } from '@/utils/boothGeometry';
import { boothZoneFromText, matchKey } from '@/utils/csvParser';
import { distanceToNearestOutlet } from '@/utils/drawing';
import { Booth } from '@/types/layout';
import { isSizeMismatch } from './applicants';
import { placedSeats, SeatingDocument, toMm, waitingExhibitors } from './document';

/**
 * 配置の点検。
 *   error   そのままでは設営できない（重なり・はみ出し・番号の重複）
 *   warning 申込内容や希望と合っていない
 */
export interface Problem { level: 'error' | 'warning'; message: string }

/** 接しているだけの席を重なりとみなさないための余裕（マス） */
const TOUCH = 0.02;
/** 壁からこの距離までにある席を、壁沿いとみなす (mm) */
const WALL_REACH_MM = 1500;
/** 電源が必要な席から、コンセントまでの目安 (mm) */
const POWER_REACH_MM = 5000;

const intersects = (a: GridRect, b: GridRect) =>
    a.x + TOUCH < b.x + b.w && b.x + TOUCH < a.x + a.w && a.y + TOUCH < b.y + b.h && b.y + TOUCH < a.y + a.h;

const label = (b: Booth) => (b.isEmptySlot ? `${b.seatNumber || '番号なし'}（空席）` : [b.seatNumber, b.name].filter(Boolean).join(' '));

export const isNearWall = (doc: SeatingDocument, b: Booth): boolean => {
    if (b.slotZone) return b.slotZone === 'wall';
    const r = getBoothGridBounds(b, doc.dimensions);
    const reach = WALL_REACH_MM / doc.dimensions.gridUnitMm;
    const { cols, rows } = doc.venue;
    return r.x < reach || r.y < reach || r.x + r.w > cols - reach || r.y + r.h > rows - reach
        || doc.obstacles.filter(o => o.type === 'wall').some(o => {
            const w = getObstacleGridBounds(o);
            return intersects({ x: r.x - reach, y: r.y - reach, w: r.w + reach * 2, h: r.h + reach * 2 }, w);
        });
};

export const checkLayout = (doc: SeatingDocument): Problem[] => {
    const problems: Problem[] = [];
    const add = (level: Problem['level'], message: string) => problems.push({ level, message });
    const seats = placedSeats(doc).map(b => ({ b, r: getBoothGridBounds(b, doc.dimensions) }));
    const { cols, rows } = doc.venue;

    seats.forEach(({ b, r }, i) => {
        if (r.x < -TOUCH || r.y < -TOUCH || r.x + r.w > cols + TOUCH || r.y + r.h > rows + TOUCH) {
            add('error', `${label(b)} が会場からはみ出しています`);
        }
        for (const other of seats.slice(i + 1)) {
            if (intersects(r, other.r)) add('error', `${label(b)} と ${label(other.b)} が重なっています`);
        }
        if (doc.obstacles.some(o => intersects(r, getObstacleGridBounds(o)))) add('error', `${label(b)} が柱・壁に重なっています`);
        if (doc.entrances.some(e => intersects(r, getEntranceGridBounds(e)))) add('error', `${label(b)} が入口をふさいでいます`);
    });

    const byNumber = new Map<string, Booth[]>();
    for (const { b } of seats) {
        const key = matchKey(b.seatNumber);
        if (key) byNumber.set(key, [...(byNumber.get(key) ?? []), b]);
        else if (!b.isEmptySlot) add('warning', `${b.name} の席に番号がありません`);
    }
    for (const list of byNumber.values()) {
        if (list.length > 1) add('error', `席番号 ${list[0].seatNumber} が${list.length}つあります（${list.map(b => b.name).join('、')}）`);
    }

    for (const { b } of seats) {
        if (b.isEmptySlot) continue;
        if (isSizeMismatch(b, doc.dimensions)) {
            add('warning', `${label(b)} は「${b.applicant!.boothName}」で申し込んでいますが、席の大きさが違います`);
        }
        const zone = boothZoneFromText(b.applicant?.boothName ?? b.boothType ?? '');
        if (zone === 'wall' && !isNearWall(doc, b)) add('warning', `${label(b)} は壁側の申込ですが、壁沿いではない席にいます`);
        if (b.preferences.power) {
            const distance = distanceToNearestOutlet(b, doc.outlets, doc.dimensions) * doc.dimensions.gridUnitMm;
            if (distance !== Infinity && distance > POWER_REACH_MM) {
                add('warning', `${label(b)} は電源が必要ですが、一番近いコンセントまで約${(distance / 1000).toFixed(1)}mあります`);
            }
        }
    }
    const powerUsers = seats.filter(({ b }) => !b.isEmptySlot && b.preferences.power).length;
    if (powerUsers && doc.outlets.length === 0) add('warning', `電源が必要な出展者が${powerUsers}人いますが、コンセントの位置が登録されていません`);

    const waiting = waitingExhibitors(doc);
    if (waiting.length) {
        add('warning', `席の決まっていない出展者が${waiting.length}人います（${waiting.slice(0, 10).map(b => b.name).join('、')}${waiting.length > 10 ? ' ほか' : ''}）`);
    }
    return problems;
};

/** 会場の大きさ。説明文で使う */
export const venueText = (doc: SeatingDocument) =>
    `${toMm(doc, doc.venue.cols) / 1000}m × ${toMm(doc, doc.venue.rows) / 1000}m`;
