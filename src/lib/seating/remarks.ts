import { Booth, PersonRef, SeatingWishes, WishKind } from '@/types/layout';
import { matchKey } from '@/utils/csvParser';
import type { Applicant } from './applicants';
import { findWish, needsPartner, refOf, samePerson } from './wishes';

/**
 * 備考・スタッフメモから、席の希望を拾う。
 *
 * 文章を読み違えることがあるので、ここで出すのは候補だけ。登録するかどうかは人（または AI）が決める。
 */

export interface Suggestion { kind: WishKind; b?: PersonRef }

export interface RemarkNote {
    person: PersonRef;
    seat?: string;
    /** 書かれていること。備考とスタッフメモ */
    texts: { source: '備考' | 'スタッフメモ'; text: string }[];
    suggestions: Suggestion[];
    /** 登録済みの希望があるか、対応不要と決めたか */
    done: boolean;
}

/** 席の話をしていそうな言葉。「出席」「欠席」は席の話ではない */
const SEAT_TALK = /(?<![出欠])席|隣|となり|近く|近い|そば|離[しすせれ]|同じ(テーブル|ブース|島)|一緒の(テーブル|ブース|島)|シェア|並び|並んで|[繋つ]な?げて|付近|隅|(?<![先極])端(?![末数的])|(?<!搬)入口|入り口/;
const POWER_TALK = /電源|コンセント|延長コード/;

/** 相手のいる希望。「近くのブース（可能であれば隣）」は、強いほう（隣）を採る */
const PAIR_RULES: [WishKind, RegExp][] = [
    ['apart', /離[しすせれ]|はなして|はなれ|遠く/],
    ['adjacent', /隣|となり|同じ(テーブル|ブース)|一緒の(テーブル|ブース)|シェア|並び|並んで|繋げ|つなげ/],
    ['near', /近く|近い|そば|付近|同じ島|一緒の島/],
];
const PLACE_RULES: [WishKind, RegExp][] = [
    ['end', /端(?!数|末)|はしっこ|角の/],
    ['corner', /隅/],
    ['entrance', /(?<!搬)(入口|入り口)(の|に)?(近|付近|そば|側)/],
];

const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const RUNS = /[\p{Script=Han}々]+|[\p{Script=Katakana}ー]+|\p{Script=Hiragana}+|[a-z0-9]+/gu;
/** 「元気になる」の「になる」のような、どの文章にも出てくる短いひらがな。名前の手がかりにしない */
const OKURIGANA = /^\p{Script=Hiragana}{1,3}$/u;

/**
 * 文の中に出てくる出展者を探す関数を作る。
 * 「月あかりの花子さん」（出展名は「月あかり堂」）のように名前の一部だけで書かれるので、
 * その人の出展名にしか出てこない言葉があれば、その人とみなす。
 */
const nameFinder = (people: Booth[]) => {
    const names = people.map(b => squash(b.name));
    const words = people.map((b, i) => {
        const parts = b.name.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).map(squash);
        const short = parts.filter(p => /^[\p{Script=Han}々]{2}$/u.test(p));
        const long = [names[i], ...parts, ...parts.flatMap(p => p.match(RUNS) ?? []).filter(p => !OKURIGANA.test(p))].filter(p => p.length >= 3);
        return [...new Set([...long, ...short])]
            .filter(w => names.every((n, j) => j === i || n === names[i] || !n.includes(w)));
    });
    return (sentence: string): Booth[] => {
        const s = squash(sentence);
        return people.filter((_, i) => words[i].some(w => s.includes(w)));
    };
};

interface Sentence { text: string; from: number; to: number }

const sentencesOf = (text: string): Sentence[] =>
    [...text.matchAll(/[^。！!？?\r\n]+/g)].map(m => ({ text: m[0], from: m.index, to: m.index + m[0].length }));

const pairKind = (s: string) => PAIR_RULES.find(([, re]) => re.test(s))?.[0];

/** 1つの文章から候補を拾う。相手の名前と「隣に」が別の文に分かれていることも多い */
const readText = (text: string, mentioned: (s: Sentence) => Booth[]): Suggestion[] => {
    const found: Suggestion[] = [];
    let lastKind: WishKind | undefined;
    let pending: Booth[] = [];
    for (const s of sentencesOf(text)) {
        const people = mentioned(s);
        const kind = pairKind(s.text);
        if (kind) {
            // 前の文の人（「○○さんの紹介です。隣だと助かります」）を相手とみなすのは、この文に別の人が出てこないときだけ
            const who = people.length ? people : /さん|さま|様/.test(s.text) ? [] : pending;
            who.forEach(b => found.push({ kind, b: refOf(b) }));
            // 「席は近くに。・Aさん ・Bさん」のように、あとに名前が並ぶことがある
            lastKind = kind;
            pending = [];
        } else if (people.length) {
            if (lastKind) people.forEach(b => found.push({ kind: lastKind!, b: refOf(b) }));
            else pending = people;
        }
        for (const [place, re] of PLACE_RULES) if (re.test(s.text)) found.push({ kind: place });
    }
    return found;
};

type Source = { person: Booth; remarks: string; staffNote: string; mentions: Applicant['mentions'] };

const sourcesOf = (booths: Booth[], applicants: Applicant[] | null): Source[] => {
    const byKey = new Map((applicants ?? []).map(a => [a.key, a]));
    return booths.filter(b => !b.isEmptySlot).map(person => {
        const a = person.applicantKey ? byKey.get(person.applicantKey) : undefined;
        return { person, remarks: a?.remarks ?? '', staffNote: a?.staffNote || person.note || '', mentions: a?.mentions };
    });
};

/** 席の希望が書かれていそうな備考・メモの一覧。まだ決めていないものが先 */
export const readRemarks = (booths: Booth[], applicants: Applicant[] | null, wishes: SeatingWishes): RemarkNote[] => {
    const sources = sourcesOf(booths, applicants);
    const people = sources.map(s => s.person);
    const find = nameFinder(people);
    const byKey = new Map(people.filter(b => b.applicantKey).map(b => [b.applicantKey!, b]));
    const sameName = new Map<string, Booth[]>();
    people.forEach(b => sameName.set(matchKey(b.name), [...(sameName.get(matchKey(b.name)) ?? []), b]));

    const notes: RemarkNote[] = [];
    for (const { person, remarks, staffNote, mentions } of sources) {
        const suggestions: Suggestion[] = [];
        const texts: RemarkNote['texts'] = [];
        for (const [source, field, text] of [['備考', 'remarks', remarks], ['スタッフメモ', 'staffNote', staffNote]] as const) {
            if (!SEAT_TALK.test(text)) continue;
            texts.push({ source, text });
            suggestions.push(...readText(text, s => {
                // 氏名で書かれた相手は、GASが氏名と照らし合わせて「どこに誰が出てくるか」だけを教えてくれる
                const byRealName = (mentions ?? []).filter(m => m.field === field && m.at >= s.from && m.at < s.to)
                    .map(m => byKey.get(m.key)).filter((b): b is Booth => !!b);
                return [...new Set([...byRealName, ...find(s.text)])].filter(b => b.id !== person.id);
            }));
        }
        // 2ブースをつなげて使う人は、同じ出展名で2件申し込んでいる
        const twins = sameName.get(matchKey(person.name))!;
        const i = twins.indexOf(person);
        const other = twins[i + 1] ?? (texts.length ? twins[i - 1] : undefined);
        if (other?.applicantKey) suggestions.push({ kind: 'adjacent', b: refOf(other) });

        if (!texts.length && !suggestions.length) continue;
        const me = refOf(person);
        const unique = suggestions.filter((s, i) =>
            suggestions.findIndex(t => t.kind === s.kind && (needsPartner(s.kind) ? samePerson(t.b, s.b) : true)) === i);
        const left = unique.filter(s => !findWish(wishes.list, { a: me, ...s }));
        notes.push({
            person: me, seat: person.isPlaced === false ? undefined : person.seatNumber, texts, suggestions: left,
            // 候補を全部登録したか、候補の無い文章を読んで本人の希望を登録したなら済み
            done: wishes.settled.some(p => samePerson(p, me))
                || (!left.length && (unique.length > 0 || wishes.list.some(w => samePerson(w.a, me)))),
        });
    }
    return notes.sort((a, b) => Number(a.done) - Number(b.done));
};

/** 電源のオプションは無いのに、備考やメモに電源のことが書かれている人 */
export const powerHints = (booths: Booth[], applicants: Applicant[] | null) =>
    sourcesOf(booths, applicants).filter(s => !s.person.preferences.power)
        .map(s => ({ person: s.person, text: [s.remarks, s.staffNote].filter(t => POWER_TALK.test(t)).join('\n') }))
        .filter(h => h.text);
