/**
 * MCP サーバー（/api/mcp/<接続キー>）。保存先の Worker だけを置き換え、HTTP の入口から通しで確かめる。
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GET, POST } from '../src/app/api/mcp/[[...key]]/route';
import type { Applicant } from '../src/lib/seating/applicants';
import type { SaveFile } from '../src/types/layout';
import { APPLICANTS } from './fixtures';

const KEY = `seat_${'k'.repeat(43)}`;
const APP = 'https://app.example/api/mcp';
const realFetch = globalThis.fetch;

/** 備考と出展メニュー */
const EXTRA: Record<string, Partial<Applicant>> = {
    half0: { remarks: '占いの店8さんの隣を希望します', menuName: '手相 10分' },
    half1: { menuName: '手相鑑定' }, half2: { menuName: '手相と数秘' }, half3: { menuName: 'なんでも相談' },
    full1: { staffNote: '当日コンセントを使うかも' },
};

/** 保存先の代わり。版の確かめ方は本物と同じ */
let store: { version: number; layout: SaveFile | null; note: string; saves: number };
let beforeSave: (() => void) | undefined;

const worker = async (url: URL, init: RequestInit = {}) => {
    const reply = (body: unknown, status = 200) => Response.json(body, { status });
    if (new Headers(init.headers).get('authorization') !== `Bearer ${KEY}`) return reply({ error: 'no' }, 401);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    switch (url.pathname) {
        case '/api/seats/state':
            return reply({ eventId: 'sheet', eventName: '第7回', version: store.version, layout: store.layout, note: store.note, updatedBy: 'ai' });
        case '/api/seats/applicants':
            return reply({ applicants: APPLICANTS.map(a => ({ ...a, ...EXTRA[a.key] })) });
        case '/api/seats/layout':
            beforeSave?.();
            if (body.baseVersion !== store.version) return reply({ error: '先に変更されています', code: 'conflict' }, 409);
            store = { version: store.version + 1, layout: body.layout, note: body.note, saves: store.saves + 1 };
            return reply({ version: store.version });
        default:
            return reply({ error: 'not found' }, 404);
    }
};

const post = (path: string, init: RequestInit) => {
    const key = path.replace(/^\//, '');
    return POST(new Request(APP + path, init), { params: Promise.resolve({ key: key ? key.split('/') : undefined }) });
};

const appFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return init?.method === 'POST' ? post(url.pathname.replace('/api/mcp', ''), init) : GET();
};

beforeEach(() => {
    store = { version: 0, layout: null, note: '', saves: 0 };
    beforeSave = undefined;
    globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.startsWith('/api/seats/')) return worker(url, init);
        return realFetch(input, init);
    };
});
afterEach(() => { globalThis.fetch = realFetch; });

const connect = async (key = KEY) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${APP}/${key}`), { fetch: appFetch }));
    const raw = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const call = async (name: string, args?: Record<string, unknown>) => {
        const r = await raw(name, args);
        const [first] = r.content as { text: string }[];
        assert.ok(!r.isError, first.text);
        return JSON.parse(first.text);
    };
    const fail = async (name: string, args?: Record<string, unknown>) => {
        const r = await raw(name, args);
        assert.equal(r.isError, true);
        return (r.content as { text: string }[])[0].text;
    };
    return { client, raw, call, fail };
};

test('接続: URLのキーでもヘッダーでも入れる。形の違うキーは断り、GET は受け付けない', async () => {
    const { client } = await connect();
    assert.match(client.getInstructions() ?? '', /座席配置/);

    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    assert.equal((await post('', { method: 'POST', body, headers: { ...headers, Authorization: `Bearer ${KEY}` } })).status, 200);
    for (const path of ['', '/short', `/${KEY}/extra`]) assert.equal((await post(path, { method: 'POST', body, headers })).status, 403);
    assert.equal(GET().status, 405);
});

test('接続: 止められたキーなら、発行し直すよう伝える', async () => {
    const { fail } = await connect(`seat_${'x'.repeat(43)}`);
    assert.match(await fail('get_overview'), /新しい接続URLを発行/);
});

test('道具: 見るだけのものと変えるものが分かり、シートへ書き込む道具は無い', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const readOnly = tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort();
    assert.deepEqual(readOnly, ['check_layout', 'get_overview', 'list_exhibitors', 'list_history', 'list_seating_needs', 'list_seats', 'view_layout']);
    assert.ok(tools.every(t => t.description && t.title && t.annotations));
    assert.ok(!tools.some(t => /sheet/.test(t.name)));
});

test('通し: 取り込み → 会場 → 席を作る → 席替え → 点検 → 図', async () => {
    const { call, raw } = await connect();
    const empty = await call('get_overview');
    assert.equal(empty.applicant_changes.added.length, 18);

    await call('sync_applicants');
    await call('set_venue', { width_mm: 21_600, depth_mm: 18_000, entrances: [{ x_mm: 9900, y_mm: 17_100, width_mm: 1800, depth_mm: 900, enter_from: 'bottom' }] });
    const made = await call('create_seats', { aisle_mm: 1800 });
    assert.deepEqual([made.waiting, made.problems.errors], [0, []]);

    const { exhibitors } = await call('list_exhibitors', { category: '占い・スピリチュアル', include_remarks: true });
    assert.equal(exhibitors.length, 8);
    assert.deepEqual(exhibitors.filter((e: { remarks?: string }) => e.remarks).map((e: { name: string }) => e.name), ['占いの店1']);
    const [a, b] = exhibitors;
    await call('swap_seats', { pairs: [{ a: a.seat, b: b.seat }] });
    const { seats } = await call('list_seats');
    assert.equal(seats.find((s: { seat: string }) => s.seat === b.seat).exhibitor, a.name);
    assert.match(store.note, /入れ替えました/);

    const after = await call('get_overview');
    assert.equal(after.applicant_changes, 'なし（最新です）');
    assert.deepEqual(after.venue.entrances[0], { x_mm: 9900, y_mm: 17_100, width_mm: 1800, depth_mm: 900 });
    assert.deepEqual((await call('check_layout')).errors, []);

    const [image, legend] = (await raw('view_layout')).content as { data: string; text: string }[];
    assert.equal(Buffer.from(image.data, 'base64').subarray(1, 4).toString(), 'PNG');
    assert.match(legend.text, /21\.6m × 18m/);
});

test('希望とメニュー: 一覧 → 登録 → 系統の手直し → 席替え', async () => {
    const { call, fail } = await connect();
    await call('sync_applicants');
    await call('create_seats', { assign_options: { separate_menus: false } });

    const needs = await call('list_seating_needs');
    assert.deepEqual(needs.power.exhibitors.map((e: { name: string }) => e.name), ['物販の店1']);
    assert.deepEqual(needs.power.maybe.map((e: { name: string }) => e.name), ['物販の店2']);
    assert.deepEqual(needs.remarks.map((r: { exhibitor: string; suggestions: unknown }) => [r.exhibitor, r.suggestions]),
        [['占いの店1', [{ kind: 'adjacent', partner: '占いの店8', partner_key: 'half7' }]]]);
    assert.deepEqual(needs.menus.genres.map((g: { genre: string; count: number }) => [g.genre, g.count]), [['手相', 3], ['数秘・数霊', 1]]);
    assert.ok(needs.menus.unclassified.some((e: { menu?: string }) => e.menu === 'なんでも相談'));
    assert.ok(needs.menus.similar_but_close.some((p: { side_by_side?: boolean }) => p.side_by_side));

    await call('set_wishes', { add: [{ kind: 'adjacent', exhibitor: '占いの店1', partner: 'half7' }] });
    await call('set_menu_genres', { items: [{ exhibitor: '占いの店4', genres: ['手相'] }], loose_genres: ['数秘・数霊'] });
    assert.match(await fail('set_wishes', { add: [{ kind: 'near', exhibitor: '占いの店1' }] }), /相手/);

    const arranged = await call('arrange_by_wishes');
    assert.match(arranged.result, /人の席を替えました.*席の希望は1件中1件かなっています/);
    assert.ok(!arranged.problems.warnings.some((w: string) => /メニューが似ています/.test(w)));

    const after = await call('list_seating_needs', { sections: ['wishes', 'remarks'] });
    assert.deepEqual([after.wishes[0].state, after.remarks, after.menus], ['ok', [], undefined]);
    const { exhibitors } = await call('list_exhibitors', { genre: '手相' });
    assert.deepEqual(exhibitors.map((e: { name: string }) => e.name).sort(), ['占いの店1', '占いの店2', '占いの店3', '占いの店4']);

    // 希望だけの変更も保存される
    const saves = store.saves;
    await call('set_wishes', { remove: [after.wishes[0].id] });
    assert.equal(store.saves, saves + 1);
    assert.equal(store.layout?.wishes?.list.length, 0);
});

test('競合: 画面で先に直されていたら、その内容の上に同じ操作をやり直す', async () => {
    const { call } = await connect();
    await call('sync_applicants');
    await call('create_seats');
    const { seats } = await call('list_seats');
    const [a, b, c] = seats.filter((s: { type: string }) => s.type === '半テーブル（内側）');

    beforeSave = () => {
        beforeSave = undefined;
        const booths = store.layout!.booths.map(x => (x.name === c.exhibitor ? { ...x, note: '画面で書いたメモ' } : x));
        store = { ...store, version: store.version + 1, layout: { ...store.layout!, booths } };
    };
    await call('swap_seats', { pairs: [{ a: a.seat, b: b.seat }] });
    const booths = store.layout!.booths;
    assert.equal(booths.find(x => x.name === c.exhibitor)?.note, '画面で書いたメモ');
    assert.equal(booths.find(x => x.name === a.exhibitor)?.seatNumber, b.seat);
});

test('失敗: 理由を返し、保存しない。変わらない操作も版を増やさない', async () => {
    const { call, fail } = await connect();
    assert.match(await fail('create_seats'), /先に申込データを反映/);
    await call('sync_applicants');
    const { saves } = store;
    await call('sync_applicants');
    assert.match(await fail('assign_exhibitors', { moves: [{ exhibitor: '占いの店1', seat: 'A-01' }] }), /席番号「A-01」はありません/);
    assert.equal(store.saves, saves);
});
