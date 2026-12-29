import { ApplicantSnapshot, Booth, DimensionSettings } from '@/types/layout';
import { matchKey, parseBoothType, parseCategory, parseOptions, parseSize, parseWall } from '@/utils/csvParser';
import { emptySlotOf } from '@/utils/template';
import { getBoothSizeMm } from '@/utils/boothGeometry';

/**
 * 管理画面の「申込データ」と座席配置をつなぐ。
 *
 * 誰が出展するか・何を申し込んだかはシートが正、どこに座るか・席番号は配置が正。
 * 取り込み直しても配置は崩さず、画面で直した内容も、シート側が変わっていない限り残す。
 */

/** 管理画面のAPIが返す1件 */
export interface Applicant extends ApplicantSnapshot {
    key: string;
    seatNumber: string;
    /** 申込者が書いた備考・質問。配置データには保存しない */
    remarks: string;
    /**
     * 備考・スタッフメモに氏名で書かれている、ほかの申込者。
     * 氏名はここへ渡ってこない。GASが照らし合わせ、「どの文章の何文字目に、どの申込の人が出てくるか」だけを返す
     */
    mentions?: { key: string; field: 'remarks' | 'staffNote'; at: number }[];
}

type Content = Pick<Booth, 'name' | 'category' | 'boothType' | 'preferences' | 'chairs' | 'options' | 'note'>;

const contentOf = (a: ApplicantSnapshot): Content => {
    const options = [
        ...(a.extraStaff > 0 ? [`参加者追加${a.extraStaff}名`] : []),
        ...(parseOptions(a.equipment) ?? []),
    ];
    return {
        name: a.exhibitorName,
        category: parseCategory(a.category),
        boothType: parseBoothType(a.boothName),
        preferences: { wall: parseWall('', a.boothName), power: a.power },
        chairs: a.extraChairs > 0 ? a.extraChairs : undefined,
        options: options.length ? options : undefined,
        note: a.staffNote.trim() || undefined,
    };
};

const snapshotOf = (a: Applicant): ApplicantSnapshot => ({
    exhibitorName: a.exhibitorName, category: a.category, boothName: a.boothName, power: a.power,
    extraChairs: a.extraChairs, extraStaff: a.extraStaff, equipment: a.equipment, staffNote: a.staffNote,
    menuName: a.menuName?.trim() || undefined,
});

/** 申込をまだ席の決まっていない出展者にする */
export const boothFromApplicant = (a: Applicant): Booth => ({
    id: `app-${a.key}`,
    ...contentOf(a),
    size: parseSize(a.boothName),
    seatNumber: a.seatNumber || undefined,
    applicantKey: a.key,
    applicant: snapshotOf(a),
    x: 0, y: 0, rotation: 0, isPlaced: false,
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface SyncResult {
    booths: Booth[];
    /** 新しく申し込んだ人（未配置に入る） */
    added: string[];
    /** 申込データからいなくなった人（座っていた席は空席に戻る） */
    removed: string[];
    /** 申込内容が変わった人 */
    updated: string[];
    /** 出展メニューだけが変わった人。席の並びには出ないので、名前は挙げず人数だけ知らせる */
    menus: number;
}

export const hasSyncChanges = (r: SyncResult) => r.added.length + r.removed.length + r.updated.length + r.menus > 0;

/**
 * 申込データの内容を配置に反映する。
 *  - 新しい申込 → 未配置に追加
 *  - キャンセル → 席は空席に戻す。未配置なら外す
 *  - 内容の変更 → 変わった項目だけを直す（席の位置・番号・色はそのまま）
 *  - 本部・受付など、申込データから来ていないブースには触らない
 */
export const syncApplicants = (existing: Booth[], applicants: Applicant[]): SyncResult => {
    const waiting = new Map(applicants.map(a => [a.key, a]));
    const matched = new Map<string, Applicant>();
    const claim = (b: Booth, a: Applicant | undefined) => {
        if (!a) return;
        matched.set(b.id, a);
        waiting.delete(a.key);
    };

    for (const b of existing) {
        if (!b.isEmptySlot && b.applicantKey) claim(b, waiting.get(b.applicantKey));
    }
    // メールアドレスを直すとキーが変わる。別に作った配置を開いたときもキーが無い。出展名で引き当てる
    for (const b of existing) {
        if (b.isEmptySlot || matched.has(b.id)) continue;
        const name = matchKey(b.name);
        claim(b, [...waiting.values()].find(a => matchKey(a.exhibitorName) === name));
    }

    const added: string[] = [], removed: string[] = [], updated: string[] = [];
    let menus = 0;
    const usedIds = new Set(existing.map(b => b.id));
    const booths: Booth[] = [];

    for (const b of existing) {
        const a = matched.get(b.id);
        if (!a) {
            if (b.isEmptySlot || !b.applicantKey) { booths.push(b); continue; }
            removed.push(b.name);
            if (b.isPlaced !== false) booths.push(emptySlotOf(b));
            continue;
        }

        const next = contentOf(a);
        const snapshot = snapshotOf(a);
        if (same(b.applicant, snapshot)) {
            booths.push(b.applicantKey === a.key ? b : { ...b, applicantKey: a.key });
            continue;
        }

        const merged: Booth = { ...b, applicantKey: a.key, applicant: snapshot };
        if (b.applicant && same({ ...b.applicant, menuName: undefined }, { ...snapshot, menuName: undefined })) {
            menus++;
            booths.push(merged);
            continue;
        }
        // 前回の取り込みから、シート側で変わった項目だけを新しくする
        const before = b.applicant ? contentOf(b.applicant) : undefined;
        const patch = Object.fromEntries(
            Object.entries(next).filter(([k, v]) => !before || !same(before[k as keyof Content], v)),
        );
        Object.assign(merged, patch);
        if ('preferences' in patch) merged.preferences = { ...b.preferences, ...next.preferences };
        // 席の大きさは席のもの。まだ座っていない人だけ、申し込んだ大きさにそろえる
        if (b.isPlaced === false) {
            merged.size = parseSize(a.boothName);
            merged.sizeMm = undefined;
        }
        updated.push(a.exhibitorName);
        booths.push(merged);
    }

    for (const a of applicants) {
        if (!waiting.has(a.key)) continue;
        const b = boothFromApplicant(a);
        while (usedIds.has(b.id)) b.id += '-2';
        usedIds.add(b.id);
        added.push(a.exhibitorName);
        booths.push(b);
    }
    return { booths, added, removed, updated, menus };
};

/** 申し込んだブースと、座っている席の大きさが違うか */
export const isSizeMismatch = (b: Booth, dims: DimensionSettings): boolean => {
    if (b.isEmptySlot || b.isPlaced === false || !b.applicant) return false;
    const seat = getBoothSizeMm(b, dims);
    const applied = getBoothSizeMm({ ...b, size: parseSize(b.applicant.boothName), sizeMm: undefined }, dims);
    return seat.width !== applied.width;
};
