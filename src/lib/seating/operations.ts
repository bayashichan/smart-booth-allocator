import { Booth, SeatingWishes, WishKind } from '@/types/layout';
import { getBoothSizeMm } from '@/utils/boothGeometry';
import { matchKey } from '@/utils/csvParser';
import {
    AssignOptions, assignSlots, ChairSide, DEFAULT_ASSIGN_OPTIONS, DEFAULT_TEMPLATE_OPTIONS, defaultPlacement, emptySlotOf,
    exhibitorOf, fillSlot, generateFromLines, generateTemplate, groupSeatTypes, SeatLine, seatTypeKey, SlotPlacement, TemplateOptions,
} from '@/utils/template';
import { Applicant, syncApplicants } from './applicants';
import { ArrangeInput, arrangeSeats, SeatMove } from './arrange';
import { findExhibitor, findSeat, placedSeats, SeatingDocument, SeatingInputError, toGrid } from './document';
import { cleanGenres, genresOf } from './genres';
import { addWish, checkWishes, needsPartner, refOf, removeWishes, settle, wishText } from './wishes';

/**
 * 配置への操作。どれも元の配置は変えず、新しい配置と、何をしたかの短い説明を返す。
 * 途中で1つでも出来ないものがあれば例外にし、半端に反映しない。
 */
export interface Change { doc: SeatingDocument; summary: string }

const venueOf = (doc: SeatingDocument) => ({ ...doc.venue, obstacles: doc.obstacles, entrances: doc.entrances });
const withBooths = (doc: SeatingDocument, booths: Booth[]): SeatingDocument => ({ ...doc, booths });
const names = (list: string[], max = 10) => list.slice(0, max).join('、') + (list.length > max ? ` ほか${list.length - max}件` : '');

// ─── 会場 ────────────────────────────────────────────────────

export interface RectMm { x_mm: number; y_mm: number; width_mm: number; depth_mm: number }

export interface VenueInput {
    width_mm?: number;
    depth_mm?: number;
    obstacles?: (RectMm & { type?: 'column' | 'wall' | 'void' })[];
    entrances?: (RectMm & { label?: string; enter_from?: 'top' | 'right' | 'bottom' | 'left' })[];
    outlets?: { x_mm: number; y_mm: number; label?: string }[];
}

export const setVenue = (doc: SeatingDocument, input: VenueInput): Change => {
    const g = (mm: number) => toGrid(doc, mm);
    const next = { ...doc };
    const done: string[] = [];
    const id = (kind: string, i: number) => `${kind}-${Date.now().toString(36)}-${i}`;

    if (input.width_mm !== undefined || input.depth_mm !== undefined) {
        const size = (mm: number | undefined, now: number) => (mm === undefined ? now : Math.min(500, Math.max(1, Math.round(g(mm)))));
        next.venue = { cols: size(input.width_mm, doc.venue.cols), rows: size(input.depth_mm, doc.venue.rows) };
        const m = (cells: number) => (cells * doc.dimensions.gridUnitMm) / 1000;
        done.push(`会場を ${m(next.venue.cols)}m × ${m(next.venue.rows)}m に`);
    }
    if (input.obstacles) {
        next.obstacles = input.obstacles.map((o, i) => ({
            id: id('obs', i), x: g(o.x_mm), y: g(o.y_mm), width: g(o.width_mm), height: g(o.depth_mm), rotation: 0, type: o.type ?? 'column',
        }));
        done.push(`柱・壁を${next.obstacles.length}か所に`);
    }
    if (input.entrances) {
        // 入口は「左上を中心に回る長方形」で持つので、どの辺から入るかに合わせて左上と幅・奥行を置き直す
        next.entrances = input.entrances.map((e, i) => {
            const x = g(e.x_mm), y = g(e.y_mm), w = g(e.width_mm), h = g(e.depth_mm);
            const base = { id: id('ent', i), label: e.label };
            switch (e.enter_from) {
                case 'right':  return { ...base, x: x + w, y, width: h, height: w, rotation: 90 };
                case 'bottom': return { ...base, x: x + w, y: y + h, width: w, height: h, rotation: 180 };
                case 'left':   return { ...base, x, y: y + h, width: h, height: w, rotation: 270 };
                default:       return { ...base, x, y, width: w, height: h, rotation: 0 };
            }
        });
        done.push(`入口を${next.entrances.length}か所に`);
    }
    if (input.outlets) {
        next.outlets = input.outlets.map((o, i) => ({ id: id('out', i), x: g(o.x_mm), y: g(o.y_mm), label: o.label }));
        done.push(`コンセントを${next.outlets.length}か所に`);
    }
    if (!done.length) throw new SeatingInputError('変える項目がありません');
    return { doc: next, summary: `${done.join('、')}しました` };
};

// ─── 出展者 ──────────────────────────────────────────────────

export const syncFromSheet = (doc: SeatingDocument, applicants: Applicant[]): Change => {
    const r = syncApplicants(doc.booths, applicants);
    const parts = [
        r.added.length && `追加${r.added.length}件（${names(r.added)}）`,
        r.removed.length && `取り消し${r.removed.length}件（${names(r.removed)}）`,
        r.updated.length && `内容の変更${r.updated.length}件（${names(r.updated)}）`,
        r.menus && `出展メニューの更新${r.menus}件`,
    ].filter(Boolean);
    return {
        doc: withBooths(doc, r.booths),
        summary: parts.length ? `申込データを反映しました: ${parts.join('、')}` : '申込データに変わったところはありません',
    };
};

// ─── 席をつくる ──────────────────────────────────────────────

/**
 * 席の決まっていない人を空席に入れ、そのあと希望と似たメニューに合わせて入れ替える。
 * 入れ替えるのはいま席を決めた人どうしだけで、もう座っている人は動かさない。画面からも同じものを使う。
 */
export const assignWaiting = (doc: SeatingDocument, options?: Partial<AssignOptions>) => {
    const opts = { ...DEFAULT_ASSIGN_OPTIONS, ...options };
    const seated = new Set(placedSeats(doc).filter(b => !b.isEmptySlot).map(b => b.id));
    const a = assignSlots(doc.booths, doc.outlets, doc.dimensions, opts);
    const { booths } = arrangeSeats(withBooths(doc, a.booths), { ...opts, fresh: true, movable: b => !seated.has(b.id) });
    return { booths, assigned: a.assigned, left: a.left };
};

/** 席をつくったあとの割り当て。希望がどれだけかなったかも伝える */
const assignInto = (doc: SeatingDocument, options?: Partial<AssignOptions>) => {
    const a = assignWaiting(doc, options);
    const next = withBooths(doc, a.booths);
    const { ok, total } = wishScore(next);
    return { doc: next, assigned: a.assigned, left: a.left, wishes: total ? `。席の希望は${total}件中${ok}件かなっています` : '' };
};

export const wishScore = (doc: SeatingDocument) => {
    const list = checkWishes(doc).filter(s => s.state !== 'missing');
    return { ok: list.filter(s => s.state === 'ok').length, total: list.length };
};

const requireExhibitors = (doc: SeatingDocument) => {
    if (!doc.booths.some(b => !b.isEmptySlot)) {
        throw new SeatingInputError('出展者がまだ取り込まれていません。先に申込データを反映してください');
    }
};

/** 席タイプを名前から探す。知らない名前は黙って捨てずに断る */
const typeFinder = (doc: SeatingDocument) => {
    const types = groupSeatTypes(doc.booths, doc.dimensions);
    return (name: string) => {
        const hit = types.find(t => matchKey(t.key) === matchKey(name));
        if (!hit) throw new SeatingInputError(`席タイプ「${name}」はありません。使えるのは ${types.map(t => t.key).join('、')} です`);
        return hit;
    };
};

const resolvePlacements = (doc: SeatingDocument, wanted: Record<string, SlotPlacement> = {}) => {
    const find = typeFinder(doc);
    return Object.fromEntries(Object.entries(wanted).map(([name, zone]) => [find(name).key, zone]));
};

export const seatTypesOf = (doc: SeatingDocument) =>
    groupSeatTypes(doc.booths, doc.dimensions).map(g => ({ ...g, defaultPlacement: defaultPlacement(g) }));

export const createFromTemplate = (
    doc: SeatingDocument, template: Partial<TemplateOptions>, assign: boolean, assignOptions?: Partial<AssignOptions>,
): Change => {
    requireExhibitors(doc);
    const r = generateTemplate(doc.booths, venueOf(doc), doc.dimensions, {
        ...DEFAULT_TEMPLATE_OPTIONS, ...template, placements: resolvePlacements(doc, template.placements),
    });
    let summary = `席を作りました（壁沿い${r.wallSlots}席、ロの字の島${r.islandCount}つ・${r.islandSlots}席）`;
    if (r.overflow) summary += `。会場に入りきらない席が${r.overflow}あります。通路を狭めるか、島の形を変えてください`;
    if (!assign) return { doc: withBooths(doc, r.booths), summary };
    const a = assignInto(withBooths(doc, r.booths), assignOptions);
    return { doc: a.doc, summary: `${summary}。${a.assigned}人を割り当て、${a.left}人が未配置です${a.wishes}` };
};

export interface LineInput {
    x_mm: number; y_mm: number; count: number; chairs_side: ChairSide; type?: string; group?: string; zone?: SlotPlacement;
}

export const createFromLines = (
    doc: SeatingDocument, lines: LineInput[], assign: boolean, assignOptions?: Partial<AssignOptions>,
): Change => {
    requireExhibitors(doc);
    const find = typeFinder(doc);
    const r = generateFromLines(doc.booths, venueOf(doc), doc.dimensions, lines.map((l): SeatLine => ({
        xMm: l.x_mm, yMm: l.y_mm, count: l.count, chairs: l.chairs_side,
        type: l.type && find(l.type).key, group: l.group, zone: l.zone,
    })));
    let summary = `席を${r.placed}席作りました`;
    if (r.moved) summary += `。重なり・はみ出しのあった${r.moved}席は近くへずらしました`;
    if (r.skipped) summary += `。出展者の数より多い${r.skipped}席は作っていません`;
    if (r.overflow) summary += `。${r.overflow}席が図に無く、未配置のままです`;
    if (!assign) return { doc: withBooths(doc, r.booths), summary };
    const a = assignInto(withBooths(doc, r.booths), assignOptions);
    return { doc: a.doc, summary: `${summary}。${a.assigned}人を割り当て、${a.left}人が未配置です${a.wishes}` };
};

export const autoAssign = (doc: SeatingDocument, options?: Partial<AssignOptions>): Change => {
    const a = assignInto(doc, options);
    return { doc: a.doc, summary: `${a.assigned}人を空席に割り当て、${a.left}人が未配置です${a.wishes}` };
};

// ─── 希望とメニューの系統 ────────────────────────────────────

const withWishes = (doc: SeatingDocument, wishes: SeatingWishes): SeatingDocument => ({ ...doc, wishes });

export interface WishInput { kind: WishKind; exhibitor: string; partner?: string; note?: string }

export const setWishes = (
    doc: SeatingDocument, input: { add?: WishInput[]; remove?: string[]; noActionNeeded?: string[]; separateMm?: number },
): Change => {
    let wishes = doc.wishes;
    const done: string[] = [];
    if (input.remove?.length) {
        const known = new Set(wishes.list.map(w => w.id));
        const unknown = input.remove.filter(id => !known.has(id));
        if (unknown.length) throw new SeatingInputError(`希望 ${unknown.join('、')} はありません。list_seating_needs の id を渡してください`);
        wishes = removeWishes(wishes, input.remove);
        done.push(`希望を${input.remove.length}件取り消し`);
    }
    const added = (input.add ?? []).map(w => {
        const a = findExhibitor(doc, w.exhibitor);
        const b = w.partner ? findExhibitor(doc, w.partner) : undefined;
        if (needsPartner(w.kind) && !b) throw new SeatingInputError(`${a.name} の希望に、相手（partner）がありません`);
        if (a.id === b?.id) throw new SeatingInputError(`${a.name} の相手が本人になっています`);
        const wish = { kind: w.kind, a: refOf(a), b: needsPartner(w.kind) && b ? refOf(b) : undefined, note: w.note?.trim().slice(0, 200) || undefined };
        wishes = addWish(wishes, wish);
        return wishText(wish);
    });
    if (added.length) done.push(`希望を登録（${names(added, 20)}）`);
    if (input.noActionNeeded?.length) {
        const people = input.noActionNeeded.map(n => findExhibitor(doc, n));
        wishes = settle(wishes, people.map(refOf));
        done.push(`${names(people.map(b => b.name))} は対応不要に`);
    }
    if (input.separateMm !== undefined) {
        wishes = { ...wishes, separateMm: input.separateMm };
        done.push(`似たメニューを離す距離を${input.separateMm / 1000}mに`);
    }
    if (!done.length) throw new SeatingInputError('変える項目がありません');
    return { doc: withWishes(doc, wishes), summary: `${done.join('、')}しました` };
};

/** 系統を決める。genres が null なら、自動の読み取りに戻す */
export const setGenres = (
    doc: SeatingDocument, input: { items?: { exhibitor: string; genres: string[] | null }[]; looseGenres?: string[] },
): Change => {
    const done: string[] = [];
    const changed = (input.items ?? []).map(({ exhibitor, genres }) => {
        const next: Booth = { ...findExhibitor(doc, exhibitor), genres: genres ? cleanGenres(genres) : undefined };
        done.push(`${next.name}=${genresOf(next).join('・') || 'なし'}`);
        return next;
    });
    let summary = done.length ? `メニューの系統を決めました: ${names(done, 20)}` : '';
    let next = withBooths(doc, replace(doc.booths, ...changed));
    if (input.looseGenres) {
        const looseGenres = cleanGenres(input.looseGenres);
        next = withWishes(next, { ...next.wishes, looseGenres });
        summary += `${summary && '。'}離さなくてよい系統: ${looseGenres.join('・') || 'なし'}`;
    }
    if (!summary) throw new SeatingInputError('変える項目がありません');
    return { doc: next, summary };
};

/** もう座っている人も含めて、希望と似たメニューに合わせて席を入れ替える。keep の席は動かさない */
export const arrangeByWishes = (
    doc: SeatingDocument, options: Partial<ArrangeInput> = {}, keep: string[] = [],
): Change & { moves: SeatMove[] } => {
    const kept = new Set(keep.map(number => findSeat(doc, number).id));
    const { booths, moves } = arrangeSeats(doc, { ...options, movable: b => !kept.has(b.id) });
    const next = withBooths(doc, booths);
    const before = wishScore(doc), after = wishScore(next);
    const score = after.total ? `席の希望は${after.total}件中${after.ok}件かなっています${after.ok !== before.ok ? `（前は${before.ok}件）` : ''}` : '';
    return {
        doc: next, moves,
        summary: moves.length
            ? [`${moves.length}人の席を替えました（${names(moves.map(v => `${v.name} ${v.from ?? '番号なし'}→${v.to ?? '番号なし'}`), 20)}）`, score].filter(Boolean).join('。')
            : ['入れ替えで良くなるところはありません', score].filter(Boolean).join('。'),
    };
};

// ─── 席を1つずつ直す ─────────────────────────────────────────

const replace = (booths: Booth[], ...changed: Booth[]) => {
    const map = new Map(changed.map(b => [b.id, b]));
    return booths.map(b => map.get(b.id) ?? b);
};

const sameSize = (doc: SeatingDocument, a: Booth, b: Booth) => {
    const p = getBoothSizeMm(a, doc.dimensions), q = getBoothSizeMm(b, doc.dimensions);
    return p.width === q.width && p.depth === q.depth;
};

/**
 * 出展者を指定の席へ。いま別の席にいれば、元の席は空席になる。
 * 先に座っていた人は未配置に戻す（入れ替えたいときは swapSeats）。
 */
export const assignExhibitors = (
    doc: SeatingDocument, moves: { exhibitor: string; seat: string }[], allowSizeMismatch = false,
): Change => {
    let next = doc;
    const done: string[] = [];
    for (const move of moves) {
        const person = findExhibitor(next, move.exhibitor);
        const seat = findSeat(next, move.seat);
        if (person.id === seat.id) continue;
        if (!allowSizeMismatch && !sameSize(next, person, seat)) {
            throw new SeatingInputError(
                `${person.name}（${seatTypeKey(person)}）と席 ${seat.seatNumber}（${seatTypeKey(seat)}）は大きさが違います。それでも置くなら allow_size_mismatch を付けてください`);
        }
        const bumped = seat.isEmptySlot ? [] : [exhibitorOf(seat)];
        const target = fillSlot(emptySlotOf(seat), person, true);
        const rest = person.isPlaced === false
            ? next.booths.filter(b => b.id !== person.id)
            : replace(next.booths, emptySlotOf(person));
        next = withBooths(next, [...replace(rest, target), ...bumped]);
        done.push(`${person.name}→${seat.seatNumber}${bumped.length ? `（${seat.name} は未配置に）` : ''}`);
    }
    return { doc: next, summary: done.length ? `席を決めました: ${names(done, 20)}` : '変わったところはありません' };
};

/** 2つの席の中身を入れ替える。片方が空席なら、移動になる */
export const swapSeats = (doc: SeatingDocument, pairs: { a: string; b: string }[], allowSizeMismatch = false): Change => {
    let next = doc;
    const done: string[] = [];
    for (const pair of pairs) {
        const a = findSeat(next, pair.a), b = findSeat(next, pair.b);
        if (a.id === b.id) throw new SeatingInputError(`席 ${pair.a} 同士は入れ替えられません`);
        if (!allowSizeMismatch && !sameSize(next, a, b)) {
            throw new SeatingInputError(
                `席 ${a.seatNumber}（${seatTypeKey(a)}）と ${b.seatNumber}（${seatTypeKey(b)}）は大きさが違います。それでも入れ替えるなら allow_size_mismatch を付けてください`);
        }
        const put = (seat: Booth, person: Booth) => (person.isEmptySlot ? emptySlotOf(seat) : fillSlot(emptySlotOf(seat), person, true));
        next = withBooths(next, replace(next.booths, put(a, b), put(b, a)));
        done.push(`${a.seatNumber}⇔${b.seatNumber}`);
    }
    return { doc: next, summary: `席を入れ替えました: ${names(done, 20)}` };
};

export const vacateSeats = (doc: SeatingDocument, seats: string[]): Change => {
    let next = doc;
    const done: string[] = [];
    for (const number of seats) {
        const seat = findSeat(next, number);
        if (seat.isEmptySlot) continue;
        next = withBooths(next, [...replace(next.booths, emptySlotOf(seat)), exhibitorOf(seat)]);
        done.push(`${seat.seatNumber} ${seat.name}`);
    }
    return { doc: next, summary: done.length ? `空席に戻しました: ${names(done)}` : 'もともと空席です' };
};

const ROTATION: Record<ChairSide, Booth['rotation']> = { up: 0, right: 90, down: 180, left: 270 };
export const chairSideOf = (b: Booth): ChairSide =>
    (Object.keys(ROTATION) as ChairSide[]).find(side => ROTATION[side] === b.rotation) ?? 'up';

export const moveSeats = (
    doc: SeatingDocument, moves: { seat: string; x_mm?: number; y_mm?: number; chairs_side?: ChairSide }[],
): Change => {
    const changed = moves.map(m => {
        const seat = findSeat(doc, m.seat);
        return {
            ...seat,
            x: m.x_mm === undefined ? seat.x : toGrid(doc, m.x_mm),
            y: m.y_mm === undefined ? seat.y : toGrid(doc, m.y_mm),
            rotation: m.chairs_side ? ROTATION[m.chairs_side] : seat.rotation,
            // 動かしたあとの場所で壁沿いかどうかを見直せるよう、作ったときの区分は外す
            slotZone: m.x_mm === undefined && m.y_mm === undefined ? seat.slotZone : undefined,
        };
    });
    return { doc: withBooths(doc, replace(doc.booths, ...changed)), summary: `席を動かしました: ${names(changed.map(b => b.seatNumber ?? ''), 20)}` };
};

export const renumberSeats = (doc: SeatingDocument, items: { seat: string; new_number: string }[]): Change => {
    // A-01→A-02、A-02→A-01 のような入れ替えができるよう、先に全部の席を見つけてから付け直す
    const changed = items.map(i => {
        const seatNumber = i.new_number.trim();
        if (!seatNumber || seatNumber.length > 20) throw new SeatingInputError(`席番号「${i.new_number}」は使えません（1〜20文字）`);
        return { ...findSeat(doc, i.seat), seatNumber };
    });
    const next = withBooths(doc, replace(doc.booths, ...changed));
    const used = new Set<string>();
    for (const b of placedSeats(next)) {
        const key = matchKey(b.seatNumber);
        if (key && used.has(key)) throw new SeatingInputError(`席番号「${b.seatNumber}」が重なります`);
        used.add(key);
    }
    return { doc: next, summary: `席番号を直しました: ${names(items.map(i => `${i.seat}→${i.new_number}`), 20)}` };
};

export const addSeats = (
    doc: SeatingDocument, seats: { number: string; x_mm: number; y_mm: number; chairs_side: ChairSide; type: string }[],
): Change => {
    const find = typeFinder(doc);
    const used = new Set(placedSeats(doc).map(b => matchKey(b.seatNumber)));
    const added = seats.map((s, i): Booth => {
        const type = find(s.type);
        const key = matchKey(s.number);
        if (!key || used.has(key)) throw new SeatingInputError(`席番号「${s.number}」は空か、すでに使われています`);
        used.add(key);
        return {
            id: `slot-${Date.now().toString(36)}-add${i}`, name: '空き', seatNumber: s.number.trim(), size: type.size, sizeMm: type.sizeMm,
            boothType: type.key, category: 'その他', preferences: { wall: false }, isEmptySlot: true,
            x: toGrid(doc, s.x_mm), y: toGrid(doc, s.y_mm), rotation: ROTATION[s.chairs_side], isPlaced: true,
        };
    });
    return { doc: withBooths(doc, [...doc.booths, ...added]), summary: `空席を足しました: ${names(added.map(b => b.seatNumber!), 20)}` };
};

export const removeSeats = (doc: SeatingDocument, seats: string[]): Change => {
    const targets = seats.map(number => findSeat(doc, number));
    const seated = targets.filter(b => !b.isEmptySlot);
    if (seated.length) throw new SeatingInputError(`${seated.map(b => `${b.seatNumber} ${b.name}`).join('、')} が座っています。先に空席に戻してください`);
    const ids = new Set(targets.map(b => b.id));
    return { doc: withBooths(doc, doc.booths.filter(b => !ids.has(b.id))), summary: `空席を外しました: ${names(targets.map(b => b.seatNumber!), 20)}` };
};
