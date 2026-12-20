import { NextRequest, NextResponse } from 'next/server';
import { generateJson, clampNum } from '@/lib/aiJson';

interface SeatTypeIn { key: string; count: number; widthMm: number; depthMm: number }
interface RectIn { x: number; y: number; w: number; h: number; type?: string }

const buildPrompt = (p: {
    instruction: string; hasImage: boolean; widthMm: number; depthMm: number;
    seatTypes: SeatTypeIn[]; obstacles: RectIn[]; entrances: RectIn[];
}) => `
あなたはイベント会場の座席レイアウトを作る専門家です。
${p.hasImage
        ? '添付の画像は、主催者が書いた座席配置のメモ・ラフ図（手書きや写真のこともある）です。その並べ方（島の形・数・列の向き・壁沿いの席など）を読み取り、会場の実寸に合わせて再現してください。図の席の数が足りなければ、同じ並べ方を続けて必要数をまかなってください。'
        : '主催者の言葉の指示どおりの並べ方を考えてください。'}

会場: 横 ${p.widthMm}mm × 奥行き ${p.depthMm}mm（左上が原点、x は右へ、y は下へ増える。単位 mm）
柱・壁（避ける）: ${JSON.stringify(p.obstacles)}
入口（前を空ける）: ${JSON.stringify(p.entrances)}
席タイプと必要数（幅=机の長い辺、奥行=椅子側への深さ。mm）:
${p.seatTypes.map(s => `- ${s.key}: ${s.count}席（${s.widthMm}×${s.depthMm}）`).join('\n')}

主催者の指示: ${p.instruction || '（なし）'}

出力のしかた:
- 席は「一直線に並ぶ列（line）」の集まりで表す。
- chairs は出展者の椅子がある側（"up"/"right"/"down"/"left"）。来場者は反対側から来る。
  - chairs が "up" か "down" の列は右へ、"left" か "right" の列は下へ並ぶ。
  - 壁沿いの列は椅子側を壁に向ける（上の壁沿いなら "up"）。
  - ロの字の島は4本の列で作り、椅子は島の内側を向ける（上の列は "down"、右の列は "left"、下の列は "up"、左の列は "right"）。角で列が重ならないようにする。
- xMm, yMm はその列の最初の席の左上の角。列の長さ = 席の幅 × count。列の厚み = 席の奥行き。
- type はその列に置く席タイプ名（上の一覧の名前そのまま）。
- group は席番号の頭文字（壁沿いは "A"、島ごとに "B","C"…）。同じ島の4本は同じ group。
- zone は "wall"（壁沿い）か "island"（内側）。
- 通路は 1500mm 以上空ける。会場からはみ出さず、柱と重ならないようにする。
- 席の合計は必要数の合計にそろえる。

次のJSONだけを返す:
{
  "lines": [ { "xMm": number, "yMm": number, "count": number, "chairs": "up", "type": "席タイプ名", "group": "A", "zone": "wall" } ],
  "explanation": "どう読み取り、どう並べたかを日本語で2〜3文"
}
`;

const SIDES = ['up', 'right', 'down', 'left'] as const;

export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const image: string | undefined = typeof body.image === 'string' && body.image.startsWith('data:image/') ? body.image : undefined;
        const instruction = typeof body.instruction === 'string' ? body.instruction.slice(0, 2000) : '';
        if (!image && !instruction.trim()) {
            return NextResponse.json({ error: 'メモの画像か、言葉の指示が必要です' }, { status: 400 });
        }
        const widthMm = clampNum(body.venue?.widthMm, 1000, 500000, 20000);
        const depthMm = clampNum(body.venue?.depthMm, 1000, 500000, 15000);
        const seatTypes: SeatTypeIn[] = Array.isArray(body.seatTypes) ? body.seatTypes.slice(0, 30) : [];
        if (!seatTypes.length) return NextResponse.json({ error: '出展者（席タイプ）がありません' }, { status: 400 });

        const raw = await generateJson<{ lines?: unknown[]; explanation?: string }>(buildPrompt({
            instruction, hasImage: !!image, widthMm, depthMm, seatTypes,
            obstacles: Array.isArray(body.obstacles) ? body.obstacles.slice(0, 100) : [],
            entrances: Array.isArray(body.entrances) ? body.entrances.slice(0, 20) : [],
        }), image);

        const keys = new Set(seatTypes.map(s => s.key));
        const lines = (Array.isArray(raw.lines) ? raw.lines : [])
            .slice(0, 300)
            .map((l) => {
                const o = (l ?? {}) as Record<string, unknown>;
                const chairs = SIDES.includes(o.chairs as typeof SIDES[number]) ? o.chairs as typeof SIDES[number] : 'down';
                return {
                    xMm: clampNum(o.xMm, 0, widthMm, 0),
                    yMm: clampNum(o.yMm, 0, depthMm, 0),
                    count: Math.round(clampNum(o.count, 0, 200, 0)),
                    chairs,
                    type: typeof o.type === 'string' && keys.has(o.type) ? o.type : (typeof o.type === 'string' ? o.type.slice(0, 60) : ''),
                    group: typeof o.group === 'string' ? o.group.slice(0, 3) : '',
                    zone: o.zone === 'wall' || o.zone === 'island' ? o.zone : undefined,
                };
            })
            .filter(l => l.count > 0);

        if (!lines.length) return NextResponse.json({ error: 'メモから席の並びを読み取れませんでした。指示を足すか、別の画像でお試しください。' }, { status: 422 });
        return NextResponse.json({
            lines,
            explanation: typeof raw.explanation === 'string' ? raw.explanation.slice(0, 600) : '',
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'メモからの配置に失敗しました';
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
