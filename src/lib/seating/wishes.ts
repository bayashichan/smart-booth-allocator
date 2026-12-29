import { Booth, PersonRef, SeatingWishes, SeatWish, WishKind } from '@/types/layout';
import { matchKey } from '@/utils/csvParser';
import { seatTypeKey } from '@/utils/template';
import { type SeatingDocument } from './document';
import { menuSimilarity, sharedGenres } from './genres';
import { measureSeats, type SeatMetrics } from './space';

/** 席の希望（隣・近く・離す・端など）と、似たメニューの近さ */

export const WISH_LABEL: Record<WishKind, string> = {
    adjacent: '隣にする', near: '近くにする', apart: '離す', end: '列の端', corner: '会場の隅', entrance: '入口の近く',
};
export const needsPartner = (kind: WishKind) => kind === 'adjacent' || kind === 'near' || kind === 'apart';

/** ここまでなら希望どおりとみなす距離 (mm) */
export const REACH = {
    near: 3000,
    apart: 8000,
    corner: 6000,
    entrance: 6000,
    /** 電源が必要な席から、コンセントまでの目安 */
    power: 5000,
} as const;

const meters = (mm: number) => `${(mm / 1000).toFixed(1)}m`;

// ─── 人を指す ────────────────────────────────────────────────

export const refOf = (b: Booth): PersonRef => ({ ...(b.applicantKey ? { key: b.applicantKey } : {}), name: b.name });

/** 指している出展者を探す。キーを先に見て、無ければ出展名で引き当てる（メールアドレスを直すとキーが変わるため） */
export const personFinder = (booths: Booth[]) => {
    const people = booths.filter(b => !b.isEmptySlot);
    const byKey = new Map(people.filter(b => b.applicantKey).map(b => [b.applicantKey!, b]));
    const byName = new Map<string, Booth | null>();
    for (const b of people) {
        const k = matchKey(b.name);
        // 同じ出展名が2件あるときは、どちらか決められない
        byName.set(k, byName.has(k) ? null : b);
    }
    return (ref: PersonRef | undefined): Booth | undefined =>
        ref && ((ref.key && byKey.get(ref.key)) || byName.get(matchKey(ref.name)) || undefined);
};

export const samePerson = (a: PersonRef | undefined, b: PersonRef | undefined) =>
    !!a && !!b && (a.key && b.key ? a.key === b.key : matchKey(a.name) === matchKey(b.name));

const samePair = (a: SeatWish, b: Pick<SeatWish, 'a' | 'b'>) =>
    (samePerson(a.a, b.a) && (samePerson(a.b, b.b) || (!a.b && !b.b))) || (samePerson(a.a, b.b) && samePerson(a.b, b.a));

/** 同じ人・同じ相手の希望。相手のいる希望どうし、いない希望どうしで比べる */
export const findWish = (list: SeatWish[], wish: Pick<SeatWish, 'a' | 'b' | 'kind'>): SeatWish | undefined =>
    list.find(w => samePair(w, wish) && (needsPartner(wish.kind) || w.kind === wish.kind));

let serial = 0;
const newId = () => `w-${Date.now().toString(36)}${(serial++).toString(36)}`;

/** 希望を足す。同じ2人の希望がもうあれば、種類とメモを入れ替える（隣と「離す」が両方残らないように） */
export const addWish = (wishes: SeatingWishes, wish: Omit<SeatWish, 'id'>): SeatingWishes => {
    const same = findWish(wishes.list, wish);
    return {
        ...wishes,
        list: same
            ? wishes.list.map(w => (w === same ? { ...w, kind: wish.kind, note: wish.note ?? w.note } : w))
            : [...wishes.list, { ...wish, id: newId() }],
    };
};

export const removeWishes = (wishes: SeatingWishes, ids: string[]): SeatingWishes =>
    ({ ...wishes, list: wishes.list.filter(w => !ids.includes(w.id)) });

export const settle = (wishes: SeatingWishes, people: PersonRef[]): SeatingWishes => ({
    ...wishes,
    settled: [...wishes.settled, ...people.filter(p => !wishes.settled.some(s => samePerson(s, p)))],
});

// ─── かなっているか ──────────────────────────────────────────

/** ok = かなっている / unmet = まだ / waiting = 席が決まっていない / missing = 出展者がいない（キャンセルなど） */
export type WishState = 'ok' | 'unmet' | 'waiting' | 'missing';

export interface WishStatus { wish: SeatWish; state: WishState; a?: Booth; b?: Booth; detail: string }

/** その席・その2席で、希望がかなうか */
export const isMet = (kind: WishKind, m: SeatMetrics, i: number, j = -1): boolean => {
    switch (kind) {
        case 'adjacent': return m.beside(i, j);
        case 'near':     return m.gap(i, j) <= REACH.near;
        case 'apart':    return m.gap(i, j) >= REACH.apart;
        case 'end':      return m.isEnd(i);
        case 'corner':   return m.toCorner(i) <= REACH.corner;
        case 'entrance': return m.toEntrance(i) <= REACH.entrance;
    }
};

export const checkWishes = (doc: SeatingDocument): WishStatus[] => {
    if (!doc.wishes.list.length) return [];
    const find = personFinder(doc.booths);
    const seats = doc.booths.filter(b => b.isPlaced !== false);
    const index = new Map(seats.map((b, i) => [b.id, i]));
    const m = measureSeats(doc, seats);

    return doc.wishes.list.map((wish): WishStatus => {
        const a = find(wish.a), b = find(wish.b);
        const people = { wish, a, b };
        if (!a || (needsPartner(wish.kind) && !b)) {
            return { ...people, state: 'missing', detail: `${(a ? wish.b : wish.a)?.name ?? '相手'} が出展者にいません` };
        }
        const i = index.get(a.id), j = b && index.get(b.id);
        if (i === undefined || (b && j === undefined)) {
            return { ...people, state: 'waiting', detail: `${[i === undefined && a.name, b && j === undefined && b.name].filter(Boolean).join('、')} の席が決まっていません` };
        }
        if (isMet(wish.kind, m, i, j)) return { ...people, state: 'ok', detail: '' };

        const at = (n: number) => (n === Infinity ? '' : `いまは${meters(n)}`);
        const detail = {
            adjacent: () => `${meters(m.gap(i, j!))}離れています${slotType(a) !== slotType(b!)
                ? '。席の種類が違うので、席替えだけでは隣にできないことがあります。図面で席を動かしてください' : ''}`,
            near: () => `${meters(m.gap(i, j!))}離れています`,
            apart: () => (m.beside(i, j!) ? '隣どうしです' : `${meters(m.gap(i, j!))}しか離れていません`),
            end: () => '列の途中の席です',
            corner: () => `会場の隅ではありません（${at(m.toCorner(i))}）`,
            entrance: () => (doc.entrances.length ? `入口から離れています（${at(m.toEntrance(i))}）` : '入口の位置が登録されていません'),
        }[wish.kind]();
        return { ...people, state: 'unmet', detail };
    });
};

const slotType = (b: Booth) => b.slotType ?? seatTypeKey(b);

/** 「Aさん と Bさん を隣にする」のような1行 */
export const wishText = (w: Pick<SeatWish, 'a' | 'b' | 'kind'>, name: (r: PersonRef) => string = r => r.name): string =>
    needsPartner(w.kind) && w.b ? `${name(w.a)} と ${name(w.b)} を${WISH_LABEL[w.kind]}` : `${name(w.a)} を${WISH_LABEL[w.kind]}の席にする`;

// ─── 似たメニューの近さ ──────────────────────────────────────

/** これより似ていなければ、近くても知らせない（よくある系統が1つ重なるだけの2人まで挙げると、一覧が埋まる） */
const NOTABLE = 0.35;

export interface ClosePair { a: Booth; b: Booth; genres: string[]; gapMm: number; beside: boolean; similarity: number }

/** 似たメニューなのに近い2人。隣どうしが先、似ているほど先 */
export const closeMenus = (doc: SeatingDocument): ClosePair[] => {
    const seats = doc.booths.filter(b => b.isPlaced !== false && !b.isEmptySlot);
    const m = measureSeats(doc, seats);
    const { looseGenres, separateMm, list } = doc.wishes;
    const similar = menuSimilarity(seats, looseGenres);
    // 本人たちが隣・近くを希望しているなら、似ていてよい
    const together = list.filter(w => w.kind === 'adjacent' || w.kind === 'near');

    const pairs: ClosePair[] = [];
    for (let i = 0; i < seats.length; i++) {
        for (let j = i + 1; j < seats.length; j++) {
            const beside = m.beside(i, j), gapMm = m.gap(i, j);
            if (!beside && gapMm >= separateMm / 2) continue;
            const similarity = similar(i, j);
            const a = seats[i], b = seats[j];
            if (similarity < NOTABLE || matchKey(a.name) === matchKey(b.name)) continue;
            if (together.some(w => samePair(w, { a: refOf(a), b: refOf(b) }))) continue;
            pairs.push({ a, b, genres: sharedGenres(a, b, looseGenres), gapMm, beside, similarity });
        }
    }
    return pairs.sort((p, q) => Number(q.beside) - Number(p.beside) || q.similarity - p.similarity);
};

