import { NextRequest, NextResponse } from 'next/server';
import { generateJson, clampNum } from '@/lib/aiJson';

const PROMPT = `
あなたは建築図面を読む専門家です。添付の会場図面の画像から、会場（使える部屋）の外形と、その実寸を読み取ってください。

やること:
1. 図面に書かれた寸法の数字（例: 12,000 / 12000 / 12.0m / 12m）を探し、会場全体の横幅と奥行きの実寸を求める。
   - 全体寸法が書かれていなければ、部分寸法を足し合わせる。
   - 単位が書かれていなければ、建築図面の慣例どおり mm とみなす。m なら mm に直す。
2. 会場の外壁の内側の範囲が、画像のどこにあるかを答える。
   - 画像の左上を (0,0)、右下を (1000,1000) とする千分率で、左上の角 x, y と幅 width, 高さ height を答える。
   - 寸法線や文字、余白は含めない。
3. 寸法が一つも読めなければ found を false にする。

出力は次のJSONだけ:
{
  "found": true,
  "widthMm": number,    // 会場の横幅（画像の横方向）の実寸 mm
  "heightMm": number,   // 会場の奥行き（画像の縦方向）の実寸 mm。読めなければ 0
  "venue": { "x": number, "y": number, "width": number, "height": number },
  "evidence": "読み取った寸法の書き方を短く（例: 上辺 18,000、左辺 12,000）"
}
`;

interface Raw {
    found?: boolean;
    widthMm?: number;
    heightMm?: number;
    venue?: { x?: number; y?: number; width?: number; height?: number };
    evidence?: string;
}

export async function POST(req: NextRequest) {
    try {
        const { image, instruction } = await req.json();
        if (typeof image !== 'string' || !image.startsWith('data:image/')) {
            return NextResponse.json({ error: '画像データが必要です' }, { status: 400 });
        }
        const note = typeof instruction === 'string' && instruction.trim()
            ? `\n主催者からの補足（最優先で従う。寸法や単位が書かれていればそれを使う）:\n${instruction.slice(0, 1000)}\n`
            : '';
        const raw = await generateJson<Raw>(PROMPT + note, image);
        const widthMm = clampNum(raw.widthMm, 0, 500000, 0);
        const heightMm = clampNum(raw.heightMm, 0, 500000, 0);
        const v = raw.venue ?? {};
        const venue = {
            x: clampNum(v.x, 0, 1000, 0),
            y: clampNum(v.y, 0, 1000, 0),
            width: clampNum(v.width, 1, 1000, 1000),
            height: clampNum(v.height, 1, 1000, 1000),
        };
        const found = raw.found !== false && widthMm >= 1000;
        return NextResponse.json({
            found,
            widthMm,
            heightMm: heightMm >= 1000 ? heightMm : 0,
            venue,
            evidence: typeof raw.evidence === 'string' ? raw.evidence.slice(0, 200) : '',
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : '寸法の読み取りに失敗しました';
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
