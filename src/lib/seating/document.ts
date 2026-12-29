import {
    Booth, DEFAULT_DIMENSIONS, DEFAULT_WISHES, DimensionSettings, Entrance, Outlet, SaveFile, SeatingWishes, VenueSize,
} from '@/types/layout';
import { getBoothGridBounds } from '@/utils/boothGeometry';
import { matchKey } from '@/utils/csvParser';

/** 欠けている項目を既定値で埋めた配置データ。色や凡例などは読まずにそのまま持ち回る */
export type SeatingDocument = SaveFile & {
    venue: VenueSize;
    dimensions: DimensionSettings;
    entrances: Entrance[];
    outlets: Outlet[];
    wishes: SeatingWishes;
};

export const DEFAULT_VENUE: VenueSize = { cols: 50, rows: 50 };

export const toDocument = (file: SaveFile | null | undefined, title = ''): SeatingDocument => ({
    version: 5,
    title: title || undefined,
    ...file,
    savedAt: file?.savedAt ?? new Date().toISOString(),
    booths: file?.booths ?? [],
    obstacles: file?.obstacles ?? [],
    textLabels: file?.textLabels ?? [],
    entrances: file?.entrances ?? [],
    outlets: file?.outlets ?? [],
    venue: file?.venue ?? DEFAULT_VENUE,
    dimensions: { ...DEFAULT_DIMENSIONS, ...file?.dimensions },
    wishes: { ...DEFAULT_WISHES, ...file?.wishes },
});

/** 画面とAIの両方に、そのまま見せてよいエラー */
export class SeatingInputError extends Error {}

/** 図面に置かれている席（空席も含む） */
export const placedSeats = (doc: SeatingDocument) => doc.booths.filter(b => b.isPlaced !== false);
/** まだ席の決まっていない出展者 */
export const waitingExhibitors = (doc: SeatingDocument) => doc.booths.filter(b => b.isPlaced === false && !b.isEmptySlot);

export const toMm = (doc: SeatingDocument, grid: number) => Math.round(grid * doc.dimensions.gridUnitMm);
export const toGrid = (doc: SeatingDocument, mm: number) => mm / doc.dimensions.gridUnitMm;

/** 席の占める範囲 (mm) */
export const seatRectMm = (doc: SeatingDocument, b: Booth) => {
    const r = getBoothGridBounds(b, doc.dimensions);
    return { x_mm: toMm(doc, r.x), y_mm: toMm(doc, r.y), width_mm: toMm(doc, r.w), depth_mm: toMm(doc, r.h) };
};

/** 席番号から席を探す。「Ａ－01」「a 01」のような書き方の違いは同じとみなす */
export const findSeat = (doc: SeatingDocument, number: string): Booth => {
    const wanted = matchKey(number);
    const hits = placedSeats(doc).filter(b => b.seatNumber && matchKey(b.seatNumber) === wanted);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new SeatingInputError(`席番号「${number}」が${hits.length}つあります。先に番号を直してください`);
    throw new SeatingInputError(`席番号「${number}」はありません`);
};

/** 出展名（または申込のキー）から出展者を探す。一部だけの名前は、1人に決まるときだけ受け付ける */
export const findExhibitor = (doc: SeatingDocument, name: string): Booth => {
    const people = doc.booths.filter(b => !b.isEmptySlot);
    const byKey = people.find(b => b.applicantKey === name);
    if (byKey) return byKey;

    const wanted = matchKey(name);
    if (!wanted) throw new SeatingInputError('出展者の名前が空です');
    const exact = people.filter(b => matchKey(b.name) === wanted);
    const hits = exact.length ? exact : people.filter(b => matchKey(b.name).includes(wanted));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
        throw new SeatingInputError(
            `「${name}」に当てはまる出展者が${hits.length}人います: ${hits.slice(0, 8).map(b => b.name).join('、')}。名前を最後まで書くか、key で指定してください`);
    }
    throw new SeatingInputError(`出展者「${name}」は見つかりません`);
};
