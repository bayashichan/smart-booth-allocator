import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createSeatingServer } from '@/lib/seating/mcp';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * 座席配置の MCP サーバー。接続URLは管理画面の「座席配置 → AI連携」で発行する。
 *   https://<このアプリ>/api/mcp/<接続キー>
 * ヘッダーを付けられるクライアントは、/api/mcp に Authorization: Bearer <接続キー> でもよい。
 *
 * キーが正しいかは、保存先の Worker が確かめる。このアプリは鍵も配置も持たない。
 */
type Context = { params: Promise<{ key?: string[] }> };

const KEY_FORMAT = /^seat_[A-Za-z0-9_-]{43}$/;

const refuse = (status: number, message: string, headers?: HeadersInit) =>
    Response.json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { status, headers });

export async function POST(request: Request, { params }: Context) {
    const { key: path } = await params;
    const key = path?.length === 1 ? path[0] : request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    // 401 を返すと、クライアントがログイン画面を探しに行ってしまう。URLが違うと伝えるだけにする
    if (!KEY_FORMAT.test(key)) return refuse(403, '接続URLが正しくありません。管理画面の「座席配置 → AI連携」で発行したURLを使ってください');

    // 1回の呼び出しごとに作り、状態は持たない（どのサーバーに届いても動くように）
    const server = createSeatingServer(key);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
}

const notAllowed = () => refuse(405, 'Method not allowed.', { Allow: 'POST' });
export const GET = notAllowed;
export const DELETE = notAllowed;
