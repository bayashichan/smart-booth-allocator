import { getBoothGridBounds, getEntranceGridBounds, getObstacleGridBounds } from '@/utils/boothGeometry';
import { boothZoneFromText, matchKey } from '@/utils/csvParser';
import { distanceToNearestOutlet } from '@/utils/drawing';
import { Booth } from '@/types/layout';
import { isSizeMismatch } from './applicants';
import { placedSeats, SeatingDocument, toMm, waitingExhibitors } from './document';
import { intersects, isNearWall } from './space';
import { checkWishes, closeMenus, REACH, wishText } from './wishes';

/**
 * 配置の点検。
 *   error   そのままでは設営できない（重なり・はみ出し・番号の重複）
 *   warning 申込内容や希望と合っていない
 */
export interface Problem { level: 'error' | 'warning'; message: string }

/** 接しているだけの席を重なりとみなさないための余裕（マス） */
const TOUCH = 0.02;

const label = (b: Booth) => (b.isEmptySlot ? `${b.seatNumber || '番号なし'}（空席）` : [b.seatNumber, b.name].filter(Boolean).join(' '));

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
            if (distance !== Infinity && distance > REACH.power) {
                add('warning', `${label(b)} は電源が必要ですが、一番近いコンセントまで約${(distance / 1000).toFixed(1)}mあります`);
            }
        }
    }
    const powerUsers = seats.filter(({ b }) => !b.isEmptySlot && b.preferences.power).length;
    if (powerUsers && doc.outlets.length === 0) add('warning', `電源が必要な出展者が${powerUsers}人いますが、コンセントの位置が登録されていません`);

    const seatOf = (b: Booth | undefined, name: string) => (b ? label(b) : name);
    for (const { wish, state, a, b, detail } of checkWishes(doc)) {
        if (state === 'unmet') add('warning', `希望「${wishText(wish, r => seatOf(r === wish.a ? a : b, r.name))}」がまだです（${detail}）`);
    }
    for (const { a, b, genres, beside } of closeMenus(doc)) {
        if (beside) add('warning', `${label(a)} と ${label(b)} は隣どうしで、メニューが似ています（${genres.join('・')}）`);
    }

    const waiting = waitingExhibitors(doc);
    if (waiting.length) {
        add('warning', `席の決まっていない出展者が${waiting.length}人います（${waiting.slice(0, 10).map(b => b.name).join('、')}${waiting.length > 10 ? ' ほか' : ''}）`);
    }
    return problems;
};

/** 会場の大きさ。説明文で使う */
export const venueText = (doc: SeatingDocument) =>
    `${toMm(doc, doc.venue.cols) / 1000}m × ${toMm(doc, doc.venue.rows) / 1000}m`;
