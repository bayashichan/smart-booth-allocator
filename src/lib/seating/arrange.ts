import { Booth, WishKind } from '@/types/layout';
import { matchKey } from '@/utils/csvParser';
import { getBoothSizeMm } from '@/utils/boothGeometry';
import { AssignOptions, DEFAULT_ASSIGN_OPTIONS, emptySlotOf, fillSlot, seatTypeKey } from '@/utils/template';
import { isSizeMismatch } from './applicants';
import type { SeatingDocument } from './document';
import { menuSimilarity } from './genres';
import { isNearWall, measureSeats } from './space';
import { needsPartner, personFinder, REACH } from './wishes';

/**
 * 席の希望をかなえ、似たメニューを離すように、出展者どうしの席を入れ替える。
 *
 * 席の位置・番号・数は変えない。入れ替えるのは同じ席タイプ・同じ大きさの席の中だけなので、
 * 重なりや「申し込んだ大きさと違う席」は起きない。
 *
 * 「不満の点数」の合計が小さくなる入れ替えを探す（焼きなまし法）。乱数の種は固定で、同じ配置からは同じ結果になる。
 */

/** 点数の重み。大きいものほど優先して守る */
const COST = {
    /** 電源: コンセントから離れるほど。5mを超えると急に重くする */
    powerPerM: 4, powerFarPerM: 60,
    wall: 300,
    adjacent: 300, near: 160, apart: 300, place: 150,
    /** かなうまで、近づける（離す）ほど軽くする */
    perM: 15,
    /** まったく同じ系統の2人が隣どうし / 隣ではないが近い */
    sameBeside: 100, sameClose: 60,
    category: 10,
    /** もう座っている人を動かす。少しの改善のためには動かさない */
    move: 15, moveFresh: 1,
} as const;

const STEPS = 160_000;

export interface SeatMove { name: string; from?: string; to?: string }

export interface ArrangeInput extends AssignOptions {
    /** 動かしてよい席か。false の席は、座っている人も空席もそのまま */
    movable?: (seat: Booth) => boolean;
    /** 席を決めたばかりの配置か。true なら、動かす人数を気にしない */
    fresh?: boolean;
}

/** いつも同じ並びの乱数 (mulberry32) */
const seededRandom = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const arrangeSeats = (doc: SeatingDocument, input: Partial<ArrangeInput> = {}): { booths: Booth[]; moves: SeatMove[] } => {
    const opts = { ...DEFAULT_ASSIGN_OPTIONS, ...input };
    const seats = doc.booths.filter(b => b.isPlaced !== false);
    const n = seats.length;
    const m = measureSeats(doc, seats);
    const people = seats.flatMap((b, i) => (b.isEmptySlot ? [] : [i])); // 人は、はじめに座っていた席の番号で呼ぶ
    const unchanged = { booths: doc.booths, moves: [] };

    // ── 人どうしの関係。関係の種類ごとに「席sと席tにいるときの点数」の表を用意する ──
    const table = (cost: (s: number, t: number) => number) => {
        const out = new Float64Array(n * n);
        for (let s = 0; s < n; s++) for (let t = 0; t < n; t++) if (s !== t) out[s * n + t] = cost(s, t);
        return out;
    };
    const relations: { q: number; weight: number; cost: Float64Array }[][] = seats.map(() => []);
    const relate = (p: number, q: number, weight: number, cost: Float64Array) => {
        relations[p].push({ q, weight, cost });
        relations[q].push({ q: p, weight, cost });
    };
    const pairKey = (p: number, q: number) => (p < q ? p * n + q : q * n + p);
    const together = new Set<number>();
    const wantedNext: [number, number][] = [];
    const places: { p: number; kind: WishKind }[] = [];

    if (opts.followWishes) {
        const find = personFinder(seats);
        const index = new Map(seats.map((b, i) => [b.id, i]));
        const km = (mm: number) => (mm / 1000) * COST.perM;
        const tables: Partial<Record<WishKind, Float64Array>> = {};
        const make: Partial<Record<WishKind, () => Float64Array>> = {
            adjacent: () => table((s, t) => (m.beside(s, t) ? 0 : COST.adjacent + km(m.gap(s, t)))),
            near: () => table((s, t) => (m.gap(s, t) <= REACH.near ? 0 : COST.near + km(m.gap(s, t) - REACH.near))),
            apart: () => table((s, t) => (m.gap(s, t) >= REACH.apart ? 0 : COST.apart + km(REACH.apart - m.gap(s, t)))),
        };
        for (const wish of doc.wishes.list) {
            const a = find(wish.a), b = find(wish.b);
            if (!a) continue;
            const p = index.get(a.id)!;
            if (!needsPartner(wish.kind)) { places.push({ p, kind: wish.kind }); continue; }
            if (!b || a.id === b.id) continue;
            const q = index.get(b.id)!;
            relate(p, q, 1, tables[wish.kind] ??= make[wish.kind]!());
            if (wish.kind !== 'apart') together.add(pairKey(p, q));
            if (wish.kind === 'adjacent') wantedNext.push([p, q]);
        }
    }
    if (opts.separateMenus) {
        const sep = Math.max(1, doc.wishes.separateMm);
        const similar = menuSimilarity(seats, doc.wishes.looseGenres);
        const close = table((s, t) => {
            if (m.beside(s, t)) return COST.sameBeside;
            const short = 1 - m.gap(s, t) / sep;
            return short > 0 ? COST.sameClose * short * short : 0;
        });
        for (const [k, p] of people.entries()) {
            for (const q of people.slice(k + 1)) {
                if (together.has(pairKey(p, q)) || matchKey(seats[p].name) === matchKey(seats[q].name)) continue;
                const weight = similar(p, q);
                if (weight > 0) relate(p, q, weight, close);
            }
        }
    }
    if (!places.length && !relations.some(r => r.length)) return unchanged;

    // ── 入れ替えてよい席の組 ──
    const hasApplicants = seats.some(b => b.applicantKey);
    const groups = new Map<string, number[]>();
    const groupOf: (number[] | undefined)[] = seats.map((b, i) => {
        const locked = b.fixed || input.movable?.(b) === false
            // 本部・受付など、申込データに無いブースは、運営が決めた場所から動かさない
            || (hasApplicants && !b.isEmptySlot && !b.applicantKey)
            // 申し込んだ大きさと違う席にいるのは、人が決めた配置
            || isSizeMismatch(b, doc.dimensions);
        if (locked) return undefined;
        const { width, depth } = getBoothSizeMm(b, doc.dimensions);
        const key = `${b.slotType ?? seatTypeKey(b)}|${width}|${depth}`;
        const group = groups.get(key) ?? [];
        groups.set(key, group);
        group.push(i);
        return group;
    });
    const movable = seats.flatMap((b, i) => ((groupOf[i]?.length ?? 0) > 1 ? [i] : []));
    if (!movable.length) return unchanged;

    // ── 人と席の点数 ──
    const seatCost = new Float64Array(n * n);
    const wantsPlace = new Map<number, WishKind[]>();
    places.forEach(({ p, kind }) => wantsPlace.set(p, [...(wantsPlace.get(p) ?? []), kind]));
    const nearWall = seats.map(b => isNearWall(doc, b));
    const overshoot = (mm: number, reach: number) => (mm <= reach ? 0 : COST.place + (mm === Infinity ? 0 : ((mm - reach) / 1000) * COST.perM));
    for (const p of people) {
        const person = seats[p];
        for (let s = 0; s < n; s++) {
            let c = s === p ? 0 : opts.fresh ? COST.moveFresh : COST.move;
            if (opts.powerNearOutlet && person.preferences.power && doc.outlets.length) {
                const d = m.toOutlet(s);
                c += (Math.min(d, REACH.power) / 1000) * COST.powerPerM + (Math.max(0, d - REACH.power) / 1000) * COST.powerFarPerM;
            }
            if (opts.wallPreference && person.preferences.wall && !nearWall[s]) c += COST.wall;
            // カテゴリのまとまりは、はじめの並びを崩さないことで保つ
            if (opts.groupByCategory && !seats[s].isEmptySlot && seats[s].category !== person.category) c += COST.category;
            for (const kind of wantsPlace.get(p) ?? []) {
                if (kind === 'end') c += m.isEnd(s) ? 0 : COST.place;
                else if (kind === 'corner') c += overshoot(m.toCorner(s), REACH.corner);
                else if (kind === 'entrance') c += overshoot(m.toEntrance(s), REACH.entrance);
            }
            seatCost[p * n + s] = c;
        }
    }

    // ── 探す ──
    const at = Int32Array.from(seats, (b, i) => (b.isEmptySlot ? -1 : i)); // 席 → 人
    const seatOf = Int32Array.from(at);                                     // 人 → 席
    const costOf = (p: number) => {
        if (p < 0) return 0;
        const s = seatOf[p];
        let c = seatCost[p * n + s];
        for (const r of relations[p]) c += r.weight * r.cost[s * n + seatOf[r.q]];
        return c;
    };
    const swap = (s: number, t: number) => {
        const p = at[s], q = at[t];
        at[s] = q; at[t] = p;
        if (p >= 0) seatOf[p] = t;
        if (q >= 0) seatOf[q] = s;
    };
    /** 入れ替えて、点数の変化を返す。2人の間の点数は入れ替えても同じなので、二重に数えても差は変わらない */
    const trySwap = (s: number, t: number) => {
        const p = at[s], q = at[t];
        const before = costOf(p) + costOf(q);
        swap(s, t);
        return costOf(p) + costOf(q) - before;
    };

    const random = seededRandom(20260101);
    const pick = <T,>(list: T[]) => list[Math.floor(random() * list.length)];
    const beside = seats.map((_, s) => seats.flatMap((_b, t) => (m.beside(s, t) ? [t] : [])));
    let best = Int32Array.from(at), bestScore = 0, score = 0;
    const [hot, cold] = opts.fresh ? [60, 1] : [30, 1];
    for (let step = 0; step < STEPS; step++) {
        const heat = hot * (cold / hot) ** (step / STEPS);
        let s = pick(movable), t = -1;
        if (wantedNext.length && random() < 0.2) {
            // 隣の希望は当てずっぽうではなかなか当たらないので、相手の隣の席を直接ためす
            const [p, q] = pick(wantedNext);
            const [mover, partner] = random() < 0.5 ? [p, q] : [q, p];
            const group = groupOf[seatOf[mover]];
            const options = beside[seatOf[partner]].filter(x => group && groupOf[x] === group);
            if (options.length) { s = seatOf[mover]; t = pick(options); }
        }
        if (t < 0) t = pick(groupOf[s]!);
        if (s === t || (at[s] < 0 && at[t] < 0)) continue;
        const delta = trySwap(s, t);
        if (delta > 0 && random() >= Math.exp(-delta / heat)) { swap(s, t); continue; }
        score += delta;
        if (score < bestScore - 1e-6) { bestScore = score; best = Int32Array.from(at); }
    }

    // ── 最後に、良くなる入れ替えが無くなるまで総当たりで詰める ──
    best.forEach((p, s) => { at[s] = p; if (p >= 0) seatOf[p] = s; });
    for (let round = 0, better = true; better && round < 20; round++) {
        better = false;
        for (const group of groups.values()) {
            for (let i = 0; i < group.length; i++) {
                for (let j = i + 1; j < group.length; j++) {
                    const s = group[i], t = group[j];
                    if (at[s] < 0 && at[t] < 0) continue;
                    if (trySwap(s, t) < -1e-6) better = true; else swap(s, t);
                }
            }
        }
    }

    const next = new Map<string, Booth>();
    const moves: SeatMove[] = [];
    seats.forEach((seat, s) => {
        const p = at[s];
        if (p === (seat.isEmptySlot ? -1 : s)) return;
        const empty = emptySlotOf(seat);
        const filled = p < 0 ? empty : fillSlot(empty, seats[p], opts.keepSlotNumber);
        next.set(seat.id, filled);
        if (p >= 0) moves.push({ name: seats[p].name, from: seats[p].seatNumber, to: filled.seatNumber });
    });
    return { booths: doc.booths.map(b => next.get(b.id) ?? b), moves };
};
