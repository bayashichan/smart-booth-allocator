import { NextRequest, NextResponse } from 'next/server';
import { generateJson, clampNum } from '@/lib/aiJson';

/**
 * 自然言語の指示から「配置テンプレート」の設定を提案する。
 * 位置そのものはアプリ側の決まった手順で並べるので、重なりや会場はみ出しが起きない。
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { instruction, venue, seatTypes, categories, current } = body ?? {};
        if (!instruction || typeof instruction !== 'string') {
            return NextResponse.json({ error: '指示を入力してください' }, { status: 400 });
        }

        const prompt = `あなたはイベント（マルシェ・占い・癒しフェス等）の会場レイアウトの専門家です。
主催者の指示を読み、座席配置テンプレートの設定値を JSON で返してください。

# 配置テンプレートの仕組み
- 席は「壁沿い」(会場の外周の壁に沿って一列。出展者は壁を背にして座る) と
  「ロの字島」(テーブルを四角く囲んだ島。出展者は内側に座り、お客様は外側の通路から来る) の2種類
- islandCols: ロの字の上下の辺に並ぶテーブル数（基本卓1800mm換算, 1〜10）
- islandRows: ロの字の左右の辺に並ぶテーブル数（0〜10。0なら背中合わせの2列）
  1島の席数 ≒ islandCols*2 + islandRows*2
- aisleMm: 通路幅 mm（600〜6000。一般的に 1500〜2000、混雑時は 2400 以上）
- wallGapMm: 壁とテーブルの間（出展者の椅子スペース）mm（0〜3000。標準 900）
- innerMinMm: 島の内側の最小幅 mm（600〜5000。出展者2人が背中合わせなら 1800 程度）
- spare: 席タイプごとの予備の空席数（0〜20）
- placements: 席タイプ名 → "wall" または "island"
- 割り当てルール: powerNearOutlet(電源が必要な人をコンセント近くに), wallPreference(壁側希望を壁沿いに),
  groupByCategory(同じカテゴリを隣に), categoryOrder(カテゴリを並べる順。席番号の若い順に埋まる)

# 会場
幅 ${venue?.widthMm}mm × 奥行 ${venue?.depthMm}mm / 柱・壁などの障害物 ${venue?.obstacles ?? 0}個 / 入口 ${venue?.entrances ?? 0}か所 / コンセント ${venue?.outlets ?? 0}か所

# 席タイプ（シートから集計）
${JSON.stringify(seatTypes ?? [])}

# 出展カテゴリ
${JSON.stringify(categories ?? [])}

# 現在の設定
${JSON.stringify(current ?? {})}

# 主催者の指示
${instruction}

# 出力（JSON のみ。説明文は explanation に日本語で2〜4文。指示に無い項目は現在の設定を維持）
{
  "template": { "islandCols": number, "islandRows": number, "aisleMm": number, "wallGapMm": number, "innerMinMm": number, "spare": number, "placements": { "席タイプ名": "wall" | "island" } },
  "assign": { "powerNearOutlet": boolean, "wallPreference": boolean, "groupByCategory": boolean, "categoryOrder": ["カテゴリ名", ...] },
  "explanation": "どう解釈して何を設定したか"
}`;

        type Raw = {
            template?: Record<string, unknown> & { placements?: Record<string, string> };
            assign?: Record<string, unknown> & { categoryOrder?: unknown };
            explanation?: string;
        };
        const raw = await generateJson<Raw>(prompt);
        const t = raw.template ?? {};
        const cur = current?.template ?? {};
        const typeKeys = new Set<string>((seatTypes ?? []).map((s: { key: string }) => s.key));
        const placements: Record<string, 'wall' | 'island'> = {};
        Object.entries(t.placements ?? {}).forEach(([k, v]) => {
            if (typeKeys.has(k) && (v === 'wall' || v === 'island')) placements[k] = v;
        });

        const a = raw.assign ?? {};
        const bool = (v: unknown, fb: boolean) => (typeof v === 'boolean' ? v : fb);
        const curA = current?.assign ?? {};

        return NextResponse.json({
            template: {
                islandCols: Math.round(clampNum(t.islandCols, 1, 10, cur.islandCols ?? 3)),
                islandRows: Math.round(clampNum(t.islandRows, 0, 10, cur.islandRows ?? 1)),
                aisleMm:    Math.round(clampNum(t.aisleMm, 600, 6000, cur.aisleMm ?? 1800)),
                wallGapMm:  Math.round(clampNum(t.wallGapMm, 0, 3000, cur.wallGapMm ?? 900)),
                innerMinMm: Math.round(clampNum(t.innerMinMm, 600, 5000, cur.innerMinMm ?? 1200)),
                spare:      Math.round(clampNum(t.spare, 0, 20, cur.spare ?? 0)),
                placements,
            },
            assign: {
                powerNearOutlet: bool(a.powerNearOutlet, curA.powerNearOutlet ?? true),
                wallPreference:  bool(a.wallPreference, curA.wallPreference ?? true),
                groupByCategory: bool(a.groupByCategory, curA.groupByCategory ?? true),
                categoryOrder: Array.isArray(a.categoryOrder)
                    ? (a.categoryOrder as unknown[]).filter((c): c is string => typeof c === 'string')
                    : undefined,
            },
            explanation: typeof raw.explanation === 'string' ? raw.explanation : '',
        });
    } catch (error) {
        console.error('plan-layout error:', error);
        const msg = error instanceof Error ? error.message : 'AIの提案に失敗しました';
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}
