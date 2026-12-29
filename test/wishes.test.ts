import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Applicant } from '../src/lib/seating/applicants';
import { hasSyncChanges, syncApplicants } from '../src/lib/seating/applicants';
import { checkLayout } from '../src/lib/seating/check';
import { placedSeats, SeatingInputError, toDocument, type SeatingDocument } from '../src/lib/seating/document';
import { genresOf, groupByGenre, guessGenres, menuSimilarity } from '../src/lib/seating/genres';
import * as op from '../src/lib/seating/operations';
import { powerHints, readRemarks } from '../src/lib/seating/remarks';
import { checkWishes, closeMenus, wishText } from '../src/lib/seating/wishes';
import { buildBooths, guessMapping, mergeBooths, parseCsvText } from '../src/utils/csvParser';
import { swapOccupants } from '../src/utils/template';
import { applicant } from './fixtures';

const docOf = (applicants: Applicant[]) => op.syncFromSheet(toDocument(null), applicants).doc;
const person = (doc: SeatingDocument, name: string) => doc.booths.find(b => b.name === name)!;
const seatNo = (doc: SeatingDocument, name: string) => person(doc, name).seatNumber!;
const states = (doc: SeatingDocument) => checkWishes(doc).map(s => s.state);

/** 半テーブル24人。手相が6人、タロットが6人、続けて申し込んでいる */
const FORTUNE = Array.from({ length: 24 }, (_, i) => applicant(`p${i}`, `店${String(i + 1).padStart(2, '0')}`, {
    menuName: i < 6 ? '手相鑑定 10分1000円' : i < 12 ? 'タロット占い 15分1500円' : undefined,
}));

// ─── メニューの系統 ──────────────────────────────────────────

test('系統: メニューの文章から読み取り、出展名も手がかりにする', () => {
    assert.deepEqual(guessGenres('手相・タロット鑑定　20分'), ['手相', 'タロット']);
    assert.deepEqual(guessGenres('算命学で読む今年の運勢'), ['算命学']);
    assert.deepEqual(guessGenres('タロットカードリーディング'), ['タロット']);
    assert.deepEqual(guessGenres('ルノルマンカードリーディング'), ['ルノルマンカード']);
    assert.deepEqual(guessGenres('ＴＡＲＯＴ'), ['タロット']);
    assert.deepEqual(guessGenres('手 相 鑑 定'), ['手相']);
    // 大まかな系統は、ほかに何も読み取れなかったときだけ
    assert.deepEqual(guessGenres('レイキヒーリング'), ['レイキ']);
    assert.deepEqual(guessGenres('光のヒーリング'), ['ヒーリング']);
    assert.deepEqual(guessGenres('焼き芋'), []);

    const doc = docOf([applicant('a', '手相の館', { menuName: '総合鑑定 20分' })]);
    assert.deepEqual(genresOf(person(doc, '手相の館')), ['手相']);
});

test('系統: 人が決めたものは自動の読み取りより優先し、席替えや取り込み直しでも残る', () => {
    let doc = op.createFromTemplate(docOf(FORTUNE), {}, true).doc;
    doc = op.setGenres(doc, { items: [{ exhibitor: '店01', genres: ['算命学', ' 算命学 ', ''] }], looseGenres: ['タロット'] }).doc;
    assert.deepEqual(genresOf(person(doc, '店01')), ['算命学']);

    doc = op.swapSeats(doc, [{ a: seatNo(doc, '店01'), b: seatNo(doc, '店20') }]).doc;
    doc = op.syncFromSheet(doc, FORTUNE.map(a => (a.key === 'p0' ? { ...a, menuName: '新しいメニュー' } : a))).doc;
    assert.deepEqual(genresOf(person(doc, '店01')), ['算命学']);
    assert.deepEqual(genresOf(person(doc, '店20')), []);

    const { groups, unknown } = groupByGenre(doc.booths);
    assert.deepEqual(groups.map(g => [g.name, g.people.length]), [['タロット', 6], ['手相', 5], ['算命学', 1]]);
    assert.equal(unknown.length, 12);

    doc = op.setGenres(doc, { items: [{ exhibitor: '店01', genres: null }] }).doc;
    assert.equal(person(doc, '店01').genres, undefined);
});

test('系統: 同じものだけの2人は1、一部だけ重なる2人はそれより小さく、離さない系統は数えない', () => {
    const people = docOf([
        applicant('a', 'A', { menuName: '手相' }), applicant('b', 'B', { menuName: '手相' }),
        applicant('c', 'C', { menuName: '手相・タロット・数秘' }), applicant('d', 'D', { menuName: '整体' }),
    ]).booths;
    const similar = menuSimilarity(people);
    assert.equal(similar(0, 1), 1);
    assert.ok(similar(0, 2) > 0.4 && similar(0, 2) < 0.8);
    assert.equal(similar(0, 3), 0);
    assert.equal(menuSimilarity(people, ['手相'])(0, 1), 0);
});

test('同期: 出展メニューだけの変更は人数だけ伝え、席も手直しも変えない', () => {
    const before = FORTUNE.map(a => ({ ...a, menuName: undefined }));
    const doc = op.createFromTemplate(docOf(before), {}, true).doc;
    const r = syncApplicants(doc.booths, FORTUNE);
    assert.deepEqual([r.menus, r.updated, r.added, r.removed], [12, [], [], []]);
    assert.ok(hasSyncChanges(r));
    assert.equal(hasSyncChanges(syncApplicants(r.booths, FORTUNE)), false);
    assert.match(op.syncFromSheet(doc, FORTUNE).summary, /出展メニューの更新12件/);
    // 申込データにメニューが付いてこない間（GASを更新する前）は、何も変わらない
    assert.equal(hasSyncChanges(syncApplicants(doc.booths, before)), false);
});

// ─── 備考を読む ──────────────────────────────────────────────

const remarksOf = (applicants: Applicant[], doc = docOf(applicants)) =>
    new Map(readRemarks(doc.booths, applicants, doc.wishes).map(n =>
        [n.person.name, n.suggestions.map(s => (s.b ? `${s.kind}:${s.b.name}` : s.kind))]));

test('備考: 隣・近く・離す・場所の希望と、相手を読み取る', () => {
    const got = remarksOf([
        applicant('a', '星のしずく ☆ ゆりか', { remarks: '「月あかり堂」さんと隣の席を希望します。よろしくお願いいたします。' }),
        applicant('b', '月あかり堂', { remarks: '可能であれば、ゆりかさんの近くでお願いします' }),
        applicant('c', '花音', { staffNote: '月あかり堂とは席を離してほしいとのこと' }),
        applicant('d', 'ひだまり工房', { remarks: '席の希望があります。\n・花音さん\nと同じテーブルでお願いします' }),
        applicant('e', 'そよかぜ', { remarks: '人が多いところが苦手なので、端の席だと助かります' }),
        applicant('f', 'みちしるべ', { remarks: '当日は欠席の場合があります。搬入口の場所を教えてください' }),
        applicant('g', 'こもれび', { remarks: '席は近くになるようお願いします。\nひだまり工房\nそよかぜ' }),
    ]);
    assert.deepEqual(Object.fromEntries(got), {
        '星のしずく ☆ ゆりか': ['adjacent:月あかり堂'],
        '月あかり堂': ['near:星のしずく ☆ ゆりか'],
        '花音': ['apart:月あかり堂'],
        'ひだまり工房': ['adjacent:花音'],
        'そよかぜ': ['end'],
        'こもれび': ['near:ひだまり工房', 'near:そよかぜ'],
    });
});

test('備考: 「離す」「離れた」「離して」のどれでも、離す希望として拾う', () => {
    const got = remarksOf([
        applicant('a', '月あかり堂'),
        applicant('b', '花音', { staffNote: '月あかり堂さんと席を離す' }),
        applicant('c', 'みどり', { remarks: '月あかり堂さんから離れた席でお願いします' }),
        applicant('d', 'ふたば', { remarks: '月あかり堂さんとは離してください' }),
    ]);
    assert.deepEqual([...got.values()], [['apart:月あかり堂'], ['apart:月あかり堂'], ['apart:月あかり堂']]);
});

test('備考: 出展名の中のありふれた言葉では、その人のことだとみなさない', () => {
    const got = remarksOf([
        applicant('a', '心が元気になる花音'),
        applicant('b', 'かなで'),
        applicant('c', 'みどり', { remarks: '隣が通路だと助かります。人数が変更になるかもしれません' }),
        applicant('d', 'ふたば', { remarks: 'かなでさんの隣を希望します' }),
    ]);
    assert.deepEqual(Object.fromEntries(got), { 'みどり': [], 'ふたば': ['adjacent:かなで'] });
});

test('備考: 紹介者と相手が別の人なら、紹介者を相手とみなさない', () => {
    const got = remarksOf([
        applicant('a', '月あかり堂'),
        applicant('b', '花音', { remarks: '月あかり堂さんの紹介です。できれば隣だと心強いです' }),
        applicant('c', 'みどり', { remarks: '月あかり堂さんの紹介です。まだ申し込んでいない見本様の隣を希望します' }),
        applicant('d', 'ふたば', { remarks: '今回も2ブース繋げての出展でお願いします' }),
    ]);
    assert.deepEqual(Object.fromEntries(got), { '花音': ['adjacent:月あかり堂'], 'みどり': [], 'ふたば': [] });
});

test('備考: 氏名で書かれた相手は、GASが教えてくれた位置から分かる。読めない希望も一覧には残す', () => {
    const remarks = '見本花子さんの隣を希望します。だれかさんの近くも希望です';
    const got = remarksOf([
        applicant('a', '店A', { remarks, mentions: [{ key: 'b', field: 'remarks', at: 0 }] }),
        applicant('b', '店B'),
        applicant('c', '店C', { remarks: '昨年と同じ方の隣がいいです' }),
    ]);
    assert.deepEqual(Object.fromEntries(got), { '店A': ['adjacent:店B'], '店C': [] });
});

test('備考: 同じ出展名で2件申し込んだ人は、隣どうしの候補にする', () => {
    const applicants = [applicant('a', 'ふたば'), applicant('b', 'ふたば'), applicant('c', 'みどり')];
    const doc = docOf(applicants);
    const [note] = readRemarks(doc.booths, applicants, doc.wishes);
    assert.deepEqual([note.person.key, note.suggestions], ['a', [{ kind: 'adjacent', b: { key: 'b', name: 'ふたば' } }]]);
});

test('備考: 登録済み・対応不要にした人は済みになり、同じ候補は出さない', () => {
    const applicants = [
        applicant('a', '月あかり堂', { remarks: '花音さんの隣を希望' }), applicant('b', '花音'),
        applicant('c', 'そよかぜ', { remarks: '席はどこでも大丈夫です' }),
    ];
    let doc = docOf(applicants);
    doc = op.setWishes(doc, { add: [{ kind: 'adjacent', exhibitor: '月あかり堂', partner: '花音' }], noActionNeeded: ['そよかぜ'] }).doc;
    const notes = readRemarks(doc.booths, applicants, doc.wishes);
    assert.deepEqual(notes.map(n => [n.person.name, n.done, n.suggestions.length]), [['月あかり堂', true, 0], ['そよかぜ', true, 0]]);
});

test('備考: 電源のオプションが無いのに、電源の話を書いている人を挙げる', () => {
    const applicants = [
        applicant('a', '店A', { staffNote: '当日コンセント使用あるかも' }), applicant('b', '店B', { power: true, remarks: 'コンセントを使います' }), applicant('c', '店C'),
    ];
    assert.deepEqual(powerHints(docOf(applicants).booths, applicants).map(h => h.person.name), ['店A']);
});

// ─── 希望の登録 ──────────────────────────────────────────────

test('希望: 同じ2人の希望は1つにまとまり、本人どうし・相手なしは断る', () => {
    let doc = docOf(FORTUNE);
    doc = op.setWishes(doc, { add: [{ kind: 'near', exhibitor: '店01', partner: '店02' }, { kind: 'end', exhibitor: '店01' }] }).doc;
    doc = op.setWishes(doc, { add: [{ kind: 'adjacent', exhibitor: '店02', partner: '店01' }] }).doc;
    assert.deepEqual(doc.wishes.list.map(w => wishText(w)), ['店01 と 店02 を隣にする', '店01 を列の端の席にする']);

    assert.throws(() => op.setWishes(doc, { add: [{ kind: 'near', exhibitor: '店01' }] }), SeatingInputError);
    assert.throws(() => op.setWishes(doc, { add: [{ kind: 'near', exhibitor: '店01', partner: '店01' }] }), SeatingInputError);
    assert.throws(() => op.setWishes(doc, { remove: ['知らないid'] }), SeatingInputError);

    doc = op.setWishes(doc, { remove: [doc.wishes.list[0].id] }).doc;
    assert.deepEqual(doc.wishes.list.map(w => w.kind), ['end']);
});

test('希望: 未配置・キャンセルは「まだ」と区別し、申込のキーが変わっても同じ人を指す', () => {
    let doc = op.setWishes(docOf(FORTUNE), { add: [{ kind: 'near', exhibitor: '店01', partner: '店02' }] }).doc;
    assert.deepEqual(states(doc), ['waiting']);
    doc = op.syncFromSheet(doc, FORTUNE.map(a => (a.key === 'p0' ? { ...a, key: 'renewed' } : a))).doc;
    assert.deepEqual(states(doc), ['waiting']);
    doc = op.syncFromSheet(doc, FORTUNE.filter(a => a.key !== 'p1')).doc;
    assert.deepEqual(states(doc), ['missing']);
});

// ─── 席への反映 ──────────────────────────────────────────────

const WISHES: op.WishInput[] = [
    { kind: 'adjacent', exhibitor: '店01', partner: '店20' }, { kind: 'adjacent', exhibitor: '店20', partner: '店13' },
    { kind: 'near', exhibitor: '店07', partner: '店15' }, { kind: 'apart', exhibitor: '店14', partner: '店16' }, { kind: 'end', exhibitor: '店18' },
];

test('席をつくるとき: 希望がかない、同じ系統の人は隣どうしにならない', () => {
    const doc = op.setWishes(docOf(FORTUNE), { add: WISHES }).doc;
    const plain = op.createFromTemplate(doc, {}, true, { followWishes: false, separateMenus: false }).doc;
    assert.ok(closeMenus(plain).some(p => p.beside));

    const r = op.createFromTemplate(doc, {}, true);
    assert.deepEqual(states(r.doc), ['ok', 'ok', 'ok', 'ok', 'ok']);
    assert.match(r.summary, /席の希望は5件中5件かなっています/);
    assert.equal(closeMenus(r.doc).filter(p => p.beside).length, 0);
    assert.deepEqual(checkLayout(r.doc).filter(p => p.level === 'error'), []);
    assert.equal(new Set(placedSeats(r.doc).map(b => b.name)).size, 24);
});

test('席替え: 座ったあとからでも希望に合わせられ、2回目は何も動かない', () => {
    let doc = op.createFromTemplate(docOf(FORTUNE), {}, true, { separateMenus: false }).doc;
    doc = op.setWishes(doc, { add: WISHES }).doc;
    const spots = placedSeats(doc).map(b => [b.id, b.seatNumber, b.x, b.y, b.size]);

    const r = op.arrangeByWishes(doc);
    assert.ok(r.moves.length > 0);
    assert.deepEqual(states(r.doc), ['ok', 'ok', 'ok', 'ok', 'ok']);
    assert.deepEqual(placedSeats(r.doc).map(b => [b.id, b.seatNumber, b.x, b.y, b.size]), spots, '席そのものは変わらない');
    assert.deepEqual(r.doc.booths.map(b => b.name).sort(), doc.booths.map(b => b.name).sort());
    // 申込のキーと内容も一緒に動く（ずれると、シートへ別の人の番号を書いてしまう）
    for (const b of r.doc.booths) assert.equal(b.applicant?.exhibitorName, b.name);

    assert.deepEqual(op.arrangeByWishes(r.doc).moves, []);
});

test('席替え: 動かさない席・大きさの違う席・申込に無い本部は、そのまま', () => {
    const wide = applicant('wide', '広い店', { boothName: '内側1テーブル（標準2名）' });
    let doc = op.createFromTemplate(docOf([...FORTUNE, wide]), {}, true, { separateMenus: false }).doc;
    const hq = placedSeats(doc)[3];
    doc = { ...doc, booths: doc.booths.map(b => (b.id === hq.id ? { ...b, name: '本部', applicantKey: undefined, applicant: undefined }
        : b.name === '店05' ? { ...b, fixed: true } : b)) };
    const kept = seatNo(doc, '店09');
    const before = new Map(doc.booths.map(b => [b.name, b.seatNumber]));

    const r = op.arrangeByWishes(doc, {}, [kept]);
    assert.ok(r.moves.length > 0);
    for (const name of ['本部', '店05', '店09', '広い店']) assert.equal(seatNo(r.doc, name), before.get(name), name);
    assert.equal(person(r.doc, '店05').fixed, true);
});

test('空席への自動割り当て: もう座っている人は動かさない', () => {
    let doc = op.createFromTemplate(docOf(FORTUNE), {}, true, { separateMenus: false }).doc;
    doc = op.vacateSeats(doc, ['店01', '店08', '店14'].map(n => seatNo(doc, n))).doc;
    doc = op.setWishes(doc, { add: [{ kind: 'adjacent', exhibitor: '店01', partner: '店20' }] }).doc;
    const before = new Map(placedSeats(doc).filter(b => !b.isEmptySlot).map(b => [b.name, b.seatNumber]));
    const r = op.autoAssign(doc);
    for (const [name, seat] of before) assert.equal(seatNo(r.doc, name), seat);
    assert.equal(placedSeats(r.doc).filter(b => b.isEmptySlot).length, 0);
});

test('点検: かなっていない希望と、隣どうしの似たメニューを知らせる', () => {
    let doc = op.createFromTemplate(docOf(FORTUNE), {}, true, { separateMenus: false }).doc;
    doc = op.setWishes(doc, { add: [{ kind: 'adjacent', exhibitor: '店01', partner: '店24' }] }).doc;
    const warnings = checkLayout(doc).map(p => p.message).join('\n');
    assert.match(warnings, /希望「\S+ 店01 と \S+ 店24 を隣にする」がまだです（[\d.]+m離れています）/);
    assert.match(warnings, /は隣どうしで、メニューが似ています（手相）/);
    // 本人たちが隣を希望しているなら、似ていてもよい
    const pair = closeMenus(doc).find(p => p.beside)!;
    const wished = op.setWishes(doc, { add: [{ kind: 'adjacent', exhibitor: pair.a.name, partner: pair.b.name }] }).doc;
    assert.equal(closeMenus(wished).length, closeMenus(doc).length - 1);
});

// ─── 画面からの操作 ──────────────────────────────────────────

test('出展者を入れ替え: 申込との紐づけと系統も一緒に動き、テンプレートの席番号は席に残る', () => {
    let doc = op.createFromTemplate(docOf(FORTUNE), {}, true).doc;
    doc = op.setGenres(doc, { items: [{ exhibitor: '店01', genres: ['易'] }] }).doc;
    doc = { ...doc, booths: doc.booths.map(b => (b.name === '店01' ? { ...b, fixed: true } : b)) };
    const a = person(doc, '店01'), b = person(doc, '店02');
    const swapped = swapOccupants(doc.booths, a.id, b.id);
    const at = (list: typeof swapped, id: string) => list.find(x => x.id === id)!;
    assert.deepEqual([at(swapped, a.id).name, at(swapped, a.id).seatNumber, at(swapped, a.id).applicantKey, at(swapped, a.id).fixed],
        ['店02', a.seatNumber, 'p1', undefined]);
    assert.deepEqual([at(swapped, b.id).applicantKey, at(swapped, b.id).applicant?.exhibitorName, at(swapped, b.id).genres], ['p0', '店01', ['易']]);

    // 空席が相手なら移動、未配置の人が相手なら交代
    const vacated = op.vacateSeats(doc, [b.seatNumber!]).doc.booths;
    const moved = swapOccupants(vacated, a.id, b.id);
    assert.deepEqual([at(moved, a.id).isEmptySlot, at(moved, b.id).name], [true, '店01']);
    const waiting = vacated.find(x => x.name === '店02')!;
    const replaced = swapOccupants(vacated, a.id, waiting.id);
    assert.equal(at(replaced, a.id).name, '店02');
    assert.deepEqual(replaced.filter(x => x.isPlaced === false).map(x => x.name), ['店01']);
    assert.equal(replaced.filter(x => !x.isEmptySlot).length, 24);
});

test('出展者を入れ替え: シートの番号で取り込んだブースは、番号が人に付いていく', () => {
    const base = { size: 1 as const, category: 'その他' as const, preferences: { wall: false }, y: 0, rotation: 0 as const, isPlaced: true };
    const swapped = swapOccupants([{ ...base, id: 'x', name: 'X', seatNumber: '1', x: 0 }, { ...base, id: 'y', name: 'Y', seatNumber: '2', x: 5 }], 'x', 'y');
    assert.deepEqual(swapped.map(b => [b.id, b.name, b.seatNumber, b.x]), [['x', 'Y', '2', 0], ['y', 'X', '1', 5]]);
});

test('シートの取り込み: 出展メニューの列を読み、系統の手直しは取り込み直しても残る', () => {
    const sheet = parseCsvText('出展名,出展メニュー,備考\n月あかり堂,手相 10分,端の席を希望\n花音,整体,');
    const booths = buildBooths(sheet.rows, guessMapping(sheet));
    assert.deepEqual(booths.map(b => genresOf(b)), [['手相'], ['整体・ほぐし']]);
    const merged = mergeBooths(booths.map(b => (b.name === '花音' ? { ...b, genres: ['リンパ'] } : b)), booths).booths;
    assert.deepEqual(merged.map(b => genresOf(b)), [['手相'], ['リンパ']]);
    // 管理画面の外では、備考はスタッフメモとして取り込まれている
    const doc = toDocument({ ...toDocument(null), booths });
    assert.deepEqual(readRemarks(doc.booths, null, doc.wishes).map(n => n.suggestions), [[{ kind: 'end' }]]);
});
