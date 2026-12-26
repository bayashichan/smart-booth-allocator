import { SaveFile } from '@/types/layout';
import { Applicant } from '@/lib/seating/applicants';
import { ADMIN_ORIGINS } from './adminOrigins';

/**
 * 管理画面（buchiiyashi の admin/seats/）に組み込まれたときの、親ページとの受け渡し。
 *
 * 管理パスワードは親ページだけが持つ。こちらは postMessage で「読む・保存する」を頼み、
 * 親ページが代わりにAPIを呼ぶ。相手は ADMIN_ORIGINS のページに限る。
 */

/** 管理画面の中で動いているか */
export const isAdminHosted = (): boolean =>
    typeof window !== 'undefined'
    && window.parent !== window
    && new URLSearchParams(window.location.search).get('host') === 'admin';

export interface AdminState {
    eventId: string;
    eventName: string;
    version: number;
    unchanged?: boolean;
    layout?: SaveFile | null;
    updatedBy?: 'admin' | 'ai';
    note?: string;
}

interface Methods {
    getState: (params: { known: number }) => AdminState;
    saveLayout: (params: { layout: SaveFile; baseVersion: number; eventId: string }) => { version: number };
    getApplicants: (params: Record<string, never>) => { applicants: Applicant[] };
}

export class AdminHostError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}

/** 親ページから届く頼みごと */
export interface AdminHostEvents {
    /** 保存先の配置が変わった（履歴から戻したときなど） */
    onReload: () => void;
    /** 未保存の変更を保存し終えてほしい。できなければ理由を投げる */
    onFlush: () => Promise<void>;
}

const HELLO_RETRY_MS = 400;
const HELLO_TIMEOUT_MS = 20_000;
/** スプレッドシートの読み取りに時間がかかることがあるので、長めに待つ */
const CALL_TIMEOUT_MS = 60_000;

export class AdminHost {
    private origin = '';
    private seq = 0;
    private waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
    private stopHello = () => {};

    constructor(private readonly events: AdminHostEvents) {
        window.addEventListener('message', this.receive);
    }

    /** 親ページと互いを確かめる。相手が分かるまで、中身のあるものは送らない */
    connect = () => new Promise<void>((resolve, reject) => {
        if (this.origin) { resolve(); return; }
        this.stopHello();
        const hello = () => window.parent.postMessage({ type: 'seats:ready' }, '*');
        const retry = setInterval(hello, HELLO_RETRY_MS);
        const timeout = setTimeout(() => {
            this.stopHello();
            reject(new AdminHostError('no_host', '管理画面につながりません。ページを読み込み直してください'));
        }, HELLO_TIMEOUT_MS);
        this.stopHello = () => { clearInterval(retry); clearTimeout(timeout); };
        this.onHello = () => { this.stopHello(); resolve(); };
        this.onDispose = () => { this.stopHello(); reject(new AdminHostError('closed', '画面を閉じました')); };
        hello();
    });
    private onHello = () => {};
    private onDispose = () => {};

    /** 返事を待っているものを、待たせたままにしない */
    dispose = () => {
        window.removeEventListener('message', this.receive);
        this.onDispose();
        for (const w of this.waiting.values()) w.reject(new AdminHostError('closed', '画面を閉じました'));
        this.waiting.clear();
    };

    private receive = (e: MessageEvent) => {
        if (e.source !== window.parent || !ADMIN_ORIGINS.includes(e.origin)) return;
        const m = e.data as { type?: string; id?: number; ok?: boolean; data?: never; error?: { code?: string; message?: string } } | null;
        switch (m?.type) {
            case 'seats:hello':
                this.origin = e.origin;
                this.onHello();
                break;
            case 'seats:result': {
                const w = this.waiting.get(m.id!);
                this.waiting.delete(m.id!);
                if (m.ok) w?.resolve(m.data!);
                else w?.reject(new AdminHostError(m.error?.code ?? '', m.error?.message ?? '管理画面との通信に失敗しました'));
                break;
            }
            case 'seats:reload':
                this.events.onReload();
                break;
            case 'seats:flush':
                this.events.onFlush().then(
                    () => this.post({ type: 'seats:flushed', id: m.id, ok: true }),
                    (error: Error) => this.post({ type: 'seats:flushed', id: m.id, ok: false, message: error.message }),
                );
                break;
        }
    };

    private post(message: unknown) {
        window.parent.postMessage(message, this.origin);
    }

    call<M extends keyof Methods>(method: M, params: Parameters<Methods[M]>[0]): Promise<ReturnType<Methods[M]>> {
        return new Promise((resolve, reject) => {
            const id = ++this.seq;
            const timeout = setTimeout(() => {
                this.waiting.delete(id);
                reject(new AdminHostError('timeout', '応答がありません。通信の状態を確かめてください'));
            }, CALL_TIMEOUT_MS);
            this.waiting.set(id, {
                resolve: v => { clearTimeout(timeout); resolve(v); },
                reject: e => { clearTimeout(timeout); reject(e); },
            });
            this.post({ type: 'seats:call', id, method, params });
        });
    }
}
