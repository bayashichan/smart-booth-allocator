import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncApplicants } from '../src/lib/seating/applicants';
import { checkLayout } from '../src/lib/seating/check';
import { placedSeats, SeatingInputError, toDocument, waitingExhibitors, type SeatingDocument } from '../src/lib/seating/document';
import * as op from '../src/lib/seating/operations';
import { APPLICANTS, applicant } from './fixtures';

const errorsOf = (doc: SeatingDocument) => checkLayout(doc).filter(p => p.level === 'error').map(p => p.message);
const seatOf = (doc: SeatingDocument, name: string) => doc.booths.find(b => b.name === name);
const synced = () => op.syncFromSheet(toDocument(null), APPLICANTS).doc;
const seated = () => op.createFromTemplate(synced(), {}, true).doc;

// ─── 申込データとの同期 ──────────────────────────────────────

test('同期: 初回は全員が未配置で入り、2回目は何も変わらない', () => {
    const first = syncApplicants([], APPLICANTS);
    assert.equal(first.added.length, 18);
    assert.ok(first.booths.every(b => b.isPlaced === false && b.applicantKey));

    const again = syncApplicants(first.booths, APPLICANTS);
    assert.deepEqual([again.added, again.removed, again.updated], [[], [], []]);
    assert.deepEqual(again.booths, first.booths);
});

test('同期: 席を決めたあとの追加・取り消し・変更で、ほかの人の席は動かない', () => {
    const doc = seated();
    const before = new Map(placedSeats(doc).map(b => [b.name, b.seatNumber]));
    const cancelledSeat = before.get('占いの店1');

    const next = APPLICANTS.filter(a => a.key !== 'half0')
        .map(a => (a.key === 'full1' ? { ...a, power: true } : a))
        .concat(applicant('new', '新しい店'));
    const r = op.syncFromSheet(doc, next);

    assert.match(r.summary, /追加1件（新しい店）.*取り消し1件（占いの店1）.*内容の変更1件（物販の店2）/);
    assert.equal(placedSeats(r.doc).length, placedSeats(doc).length);
    assert.equal(placedSeats(r.doc).find(b => b.seatNumber === cancelledSeat)?.isEmptySlot, true);
    assert.equal(seatOf(r.doc, '物販の店2')?.preferences.power, true);
    assert.deepEqual(waitingExhibitors(r.doc).map(b => b.name), ['新しい店']);
    for (const b of placedSeats(r.doc)) if (!b.isEmptySlot) assert.equal(b.seatNumber, before.get(b.name));
});

test('同期: 画面で直した内容は、シートの同じ項目が変わるまで残る', () => {
    const doc = synced();
    const booths = doc.booths.map(b => (b.applicantKey === 'half0' ? { ...b, name: '直した名前', note: '受付のそば' } : b));

    const power = syncApplicants(booths, APPLICANTS.map(a => (a.key === 'half0' ? { ...a, power: true } : a)));
    const kept = power.booths.find(b => b.applicantKey === 'half0')!;
    assert.deepEqual([kept.name, kept.note, kept.preferences.power], ['直した名前', '受付のそば', true]);

    const renamed = syncApplicants(power.booths, APPLICANTS.map(a => (a.key === 'half0' ? { ...a, power: true, exhibitorName: 'シートの新しい名前' } : a)));
    assert.equal(renamed.booths.find(b => b.applicantKey === 'half0')!.name, 'シートの新しい名前');
});

test('同期: キーが変わっても出展名で同じ人とみなし、申込に無い本部などは消さない', () => {
    const doc = seated();
    const hq = { ...doc.booths[0], id: 'hq', name: '本部', applicantKey: undefined, applicant: undefined, isEmptySlot: undefined };
    const seat = seatOf(doc, '占いの店1')!.seatNumber;
    const r = syncApplicants([...doc.booths, hq], APPLICANTS.map(a => (a.key === 'half0' ? { ...a, key: 'changed' } : a)));
    assert.deepEqual([r.added, r.removed], [[], []]);
    assert.equal(r.booths.find(b => b.applicantKey === 'changed')?.seatNumber, seat);
    assert.ok(r.booths.some(b => b.id === 'hq'));
});

// ─── 席をつくる・直す ────────────────────────────────────────

test('自動作成: 全員が座り、重なり・はみ出し・番号の重複が無い。壁側の人は壁沿いに', () => {
    const doc = seated();
    assert.equal(waitingExhibitors(doc).length, 0);
    assert.deepEqual(errorsOf(doc), []);
    assert.equal(checkLayout(doc).filter(p => p.message.includes('壁沿いではない')).length, 0);
});

test('自動作成: 柱と入口をよけ、狭い会場では入りきらない人数を伝える', () => {
    const venue = op.setVenue(synced(), {
        width_mm: 20_000, depth_mm: 16_000,
        obstacles: [{ x_mm: 9000, y_mm: 7000, width_mm: 900, depth_mm: 900 }],
        entrances: [{ x_mm: 9000, y_mm: 15_100, width_mm: 1800, depth_mm: 900, enter_from: 'bottom' }],
    }).doc;
    assert.deepEqual(errorsOf(op.createFromTemplate(venue, {}, true).doc), []);

    const tiny = op.setVenue(synced(), { width_mm: 6000, depth_mm: 6000 }).doc;
    const r = op.createFromTemplate(tiny, {}, true);
    assert.match(r.summary, /入りきらない席/);
    assert.equal(r.doc.booths.filter(b => !b.isEmptySlot).length, APPLICANTS.length);
});

test('列の指定: 指定した位置から並び、作り直しても出展者は減らない', () => {
    const lines: op.LineInput[] = [
        { x_mm: 3600, y_mm: 3600, count: 6, chairs_side: 'up', type: '1テーブル（内側）', group: 'B' },
        { x_mm: 900, y_mm: 900, count: 4, chairs_side: 'up', type: '１テーブル(壁側)', group: 'A', zone: 'wall' },
    ];
    const once = op.createFromLines(synced(), lines, true).doc;
    const twice = op.createFromLines(once, lines, true).doc;
    for (const doc of [once, twice]) {
        assert.deepEqual(errorsOf(doc), []);
        assert.equal(doc.booths.filter(b => !b.isEmptySlot).length, APPLICANTS.length);
        assert.equal(placedSeats(doc).filter(b => !b.isEmptySlot).length, 10);
    }
    assert.throws(() => op.createFromLines(once, [{ ...lines[0], type: '大テーブル' }], true), /大テーブル」はありません。使えるのは/);
});

test('席替え: 入れ替え・追い出し・空席への移動で、人も席も増減しない', () => {
    const doc = seated();
    const count = (d: SeatingDocument) => [placedSeats(d).length, d.booths.filter(b => !b.isEmptySlot).length];
    const no = (name: string, d = doc) => seatOf(d, name)!.seatNumber!;
    const a = no('占いの店1'), b = no('占いの店2');

    const swapped = op.swapSeats(doc, [{ a, b }]).doc;
    assert.deepEqual([no('占いの店1', swapped), no('占いの店2', swapped)], [b, a]);
    assert.deepEqual(count(swapped), count(doc));

    // 全角・小文字で書いても同じ席
    const wide = b.toLowerCase().replace(/-/g, '－');
    const bumped = op.assignExhibitors(doc, [{ exhibitor: '占いの店1', seat: wide }]);
    assert.match(bumped.summary, /占いの店2 は未配置に/);
    assert.equal(no('占いの店1', bumped.doc), b);
    assert.deepEqual(waitingExhibitors(bumped.doc).map(x => x.name), ['占いの店2']);
    assert.deepEqual(count(bumped.doc), count(doc));

    const back = op.assignExhibitors(bumped.doc, [{ exhibitor: 'half1', seat: a }]).doc;
    assert.equal(no('占いの店2', back), a);
    assert.equal(waitingExhibitors(back).length, 0);

    const vacated = op.vacateSeats(doc, [a]).doc;
    assert.deepEqual(waitingExhibitors(vacated).map(x => x.name), ['占いの店1']);
    assert.equal(waitingExhibitors(op.autoAssign(vacated).doc).length, 0);
});

test('席替え: 大きさの違う席は断り、許せば置ける。席の大きさは変わらない', () => {
    const doc = seated();
    const big = seatOf(doc, '物販の店1')!, small = seatOf(doc, '占いの店1')!;
    const swap = (allow?: boolean) => op.swapSeats(doc, [{ a: big.seatNumber!, b: small.seatNumber! }], allow);
    assert.throws(() => swap(), /大きさが違います/);
    const next = swap(true).doc;
    assert.equal(seatOf(next, '占いの店1')!.size, big.size);
    assert.deepEqual(errorsOf(next), []);
    assert.equal(checkLayout(next).filter(p => p.message.includes('席の大きさが違います')).length, 2);
    // 戻せば元の席タイプに戻る
    assert.deepEqual(errorsOf(op.swapSeats(next, [{ a: big.seatNumber!, b: small.seatNumber! }], true).doc), []);
});

test('まとめての指示は、1つでも出来なければ何も変えない', () => {
    const doc = seated();
    const copy = structuredClone(doc);
    const a = seatOf(doc, '占いの店1')!.seatNumber!;
    assert.throws(() => op.assignExhibitors(doc, [{ exhibitor: '占いの店2', seat: a }, { exhibitor: '知らない店', seat: a }]), SeatingInputError);
    assert.throws(() => op.assignExhibitors(doc, [{ exhibitor: '占いの店', seat: a }]), /8人います/);
    assert.throws(() => op.moveSeats(doc, [{ seat: 'Z-99', x_mm: 0 }]), /ありません/);
    assert.deepEqual(doc, copy);
});

test('番号の付け替え・席の追加と撤去', () => {
    const doc = seated();
    const [a, b] = placedSeats(doc).map(s => s.seatNumber!);
    const swapped = op.renumberSeats(doc, [{ seat: a, new_number: b }, { seat: b, new_number: a }]).doc;
    assert.deepEqual(placedSeats(swapped).slice(0, 2).map(s => s.seatNumber), [b, a]);
    assert.throws(() => op.renumberSeats(doc, [{ seat: a, new_number: b }]), /重なります/);

    const added = op.addSeats(doc, [{ number: 'X-1', x_mm: 0, y_mm: 0, chairs_side: 'down', type: '半テーブル（内側）' }]).doc;
    assert.equal(placedSeats(added).length, placedSeats(doc).length + 1);
    assert.deepEqual(op.removeSeats(added, ['X-1']).doc.booths, doc.booths);
    assert.throws(() => op.removeSeats(doc, [a]), /座っています/);
});

test('点検: 重なり・はみ出し・番号の重複・遠い電源を見つける', () => {
    const doc = seated();
    const [a, b] = placedSeats(doc);
    const at = (x: number, y: number) => ({ x_mm: x, y_mm: y });
    const stacked = op.moveSeats(doc, [
        { seat: a.seatNumber!, ...at(8000, 8000) }, { seat: b.seatNumber!, ...at(8100, 8100) },
    ]).doc;
    assert.ok(errorsOf(stacked).some(m => m.includes('重なっています')));
    assert.ok(errorsOf(op.moveSeats(doc, [{ seat: a.seatNumber!, ...at(-500, 0) }]).doc).some(m => m.includes('はみ出し')));

    const messages = (d: SeatingDocument) => checkLayout(d).map(p => p.message).join('\n');
    assert.match(messages(doc), /コンセントの位置が登録されていません/);
    const far = op.setVenue(doc, { outlets: [{ x_mm: 22_000, y_mm: 22_000 }] }).doc;
    assert.match(messages(op.moveSeats(far, [{ seat: seatOf(far, '物販の店1')!.seatNumber!, ...at(0, 0) }]).doc), /一番近いコンセントまで約/);
});
