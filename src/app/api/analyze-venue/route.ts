import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import Groq from 'groq-sdk';

// ============================================================
// 共通プロンプト
// ============================================================
const VENUE_ANALYSIS_PROMPT = `
あなたは会場図面の解析専門AIです。
添付された会場図面の画像を解析して、壁・柱・仕切りなどの障害物を検出してください。

出力は以下のJSON配列形式のみで返してください（説明文やMarkdownコードブロック不要）:
[
  { "type": "wall",   "x": number, "y": number, "width": number, "height": number },
  { "type": "column", "x": number, "y": number, "width": number, "height": number },
  { "type": "void",   "x": number, "y": number, "width": number, "height": number }
]

座標の決まり:
- 画像そのものの左上を (0,0)、右下を (1000,1000) とする千分率の座標で答える
- x, width は画像の横幅に対する千分率、y, height は画像の縦幅に対する千分率
- x, y はその物の左上の角
- すべて 0〜1000 の整数

検出ルール:
- 外壁・内壁・間仕切りは type: "wall"、柱・構造物は type: "column"
- 主催者の補足で「使わない」「置かない」とされた場所（倉庫・舞台など）は、その範囲全体を type: "void" の長方形にする
- 壁は細長い長方形として、線の太さをそのまま幅・高さにする
- 柱は実際の大きさの長方形にする
- 文字・寸法線・矢印・家具・装飾は無視する

必ず有効なJSONのみ返してください。
`;

// ============================================================
// MIMEタイプを Base64 ヘッダーから自動検出
// ============================================================
function detectMimeType(dataUrl: string): string {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    return match ? match[1] : 'image/jpeg';
}

// ============================================================
// JSON配列を文字列から安全に抽出・パース
// ============================================================
function extractJsonArray(text: string): any[] {
    const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    const match = cleaned.match(/\[[\s\S]*\]/);
    if (!match) return [];
    try {
        return JSON.parse(match[0]);
    } catch {
        return [];
    }
}

// ============================================================
// Gemini を使った解析
// ============================================================
async function analyzeWithGemini(base64Data: string, mimeType: string, prompt: string): Promise<any[]> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY が設定されていません');

    const genAI = new GoogleGenerativeAI(apiKey);
    // GEMINI_MODEL_NAME を動的に参照（デフォルト: gemini-flash-latest）
    const modelName = process.env.GEMINI_MODEL_NAME || 'gemini-flash-latest';
    const model = genAI.getGenerativeModel({ model: modelName });

    const imagePart = {
        inlineData: {
            data: base64Data,
            mimeType: mimeType as any,
        },
    };

    const result = await model.generateContent([prompt, imagePart]);
    const text = result.response.text();
    return extractJsonArray(text);
}

// ============================================================
// Groq を使った解析（LLaMA Vision）
// ============================================================
async function analyzeWithGroq(base64Data: string, mimeType: string, prompt: string): Promise<any[]> {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) throw new Error('GROQ_API_KEY が設定されていません');

    const groq = new Groq({ apiKey });
    // GROQ_MODEL_NAME を動的に参照（デフォルト: meta-llama/llama-4-scout-17b-16e-instruct）
    const modelName = process.env.GROQ_MODEL_NAME || 'meta-llama/llama-4-scout-17b-16e-instruct';

    const response = await groq.chat.completions.create({
        model: modelName,
        messages: [
            {
                role: 'user',
                content: [
                    {
                        type: 'text',
                        text: prompt,
                    },
                    {
                        type: 'image_url',
                        image_url: {
                            url: `data:${mimeType};base64,${base64Data}`,
                        },
                    },
                ],
            },
        ],
        temperature: 0.1,
        max_tokens: 4096,
    });

    const text = response.choices[0]?.message?.content || '[]';
    return extractJsonArray(text);
}

// ============================================================
// API Route Handler
// ============================================================
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { image, provider, instruction } = body;
        const prompt = VENUE_ANALYSIS_PROMPT + (typeof instruction === 'string' && instruction.trim()
            ? `\n主催者からの補足（最優先で従う）:\n${instruction.slice(0, 1000)}\n`
            : '');
        // provider: 'gemini' | 'groq' (未指定時は環境変数 AI_PROVIDER → デフォルト gemini)
        const resolvedProvider = provider || process.env.AI_PROVIDER || 'gemini';

        if (!image) {
            return NextResponse.json({ error: '画像データが必要です' }, { status: 400 });
        }

        const mimeType = detectMimeType(image);
        const base64Data = image.split(',')[1];

        let rawObstacles: any[] = [];

        if (resolvedProvider === 'groq') {
            rawObstacles = await analyzeWithGroq(base64Data, mimeType, prompt);
        } else {
            rawObstacles = await analyzeWithGemini(base64Data, mimeType, prompt);
        }

        // IDを付与
        // 画像に対する千分率で返す。会場上の位置への変換は、下絵の置き場所を知っている画面側で行う。
        const clamp = (v: unknown) => Math.min(1000, Math.max(0, Number(v) || 0));
        const obstacles = rawObstacles
            .filter((obs: any) => obs && (obs.type === 'wall' || obs.type === 'column' || obs.type === 'void'))
            .map((obs: any, index: number) => ({
                id: `ai-obs-${Date.now()}-${index}`,
                type: obs.type,
                x: clamp(obs.x), y: clamp(obs.y),
                width: clamp(obs.width), height: clamp(obs.height),
            }))
            .filter((o: any) => o.width > 0 && o.height > 0);

        return NextResponse.json({
            provider: resolvedProvider,
            unit: 'permille',
            obstacles,
        });

    } catch (error: any) {
        console.error('AI解析エラー:', error);
        return NextResponse.json(
            { error: error.message || '解析に失敗しました' },
            { status: 500 }
        );
    }
}
