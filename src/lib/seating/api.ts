import { SaveFile } from '@/types/layout';
import { Applicant } from './applicants';

/** 配置の保存先（管理画面と同じ Cloudflare Worker） */
const SEATS_API = (process.env.SEATS_API_URL || 'https://buchiiyashi-festa-form.wakaossan2001.workers.dev').replace(/\/+$/, '');

export interface SeatingState {
    eventId: string;
    eventName: string;
    version: number;
    layout: SaveFile | null;
    updatedAt?: string;
    updatedBy?: 'admin' | 'ai';
    note?: string;
}
export interface SeatingHistoryItem { version: number; placed: number; updatedAt: string; updatedBy: 'admin' | 'ai'; note: string }

export class SeatsApiError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** 接続キーで、管理画面と同じ配置を読み書きする */
export class SeatsApi {
    constructor(private readonly key: string) {}

    private async call<T>(path: string, body?: unknown): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${SEATS_API}/api/seats${path}`, {
                method: body === undefined ? 'GET' : 'POST',
                headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                cache: 'no-store',
            });
        } catch {
            throw new SeatsApiError(0, 'network', '配置の保存先につながりませんでした。少し待ってからやり直してください');
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const message = response.status === 401
                ? '接続キーが使えません。管理画面の「座席配置 → AI連携」で新しい接続URLを発行し、登録し直してください'
                : data.error || `配置の保存先がエラーを返しました（HTTP ${response.status}）`;
            throw new SeatsApiError(response.status, data.code ?? '', message);
        }
        return data as T;
    }

    state = () => this.call<SeatingState>('/state');
    applicants = async () => (await this.call<{ applicants: Applicant[] }>('/applicants')).applicants;
    history = async () => (await this.call<{ history: SeatingHistoryItem[] }>('/history')).history;
    save = (body: { layout: SaveFile; baseVersion: number; eventId: string; note: string }) =>
        this.call<{ version: number }>('/layout', body);
    restore = (version: number, baseVersion: number) =>
        this.call<{ version: number; layout: SaveFile }>('/restore', { version, baseVersion });
}
