import { GoogleGenerativeAI } from '@google/generative-ai';
import Groq from 'groq-sdk';

/**
 * 文章で指示して JSON を返してもらう共通処理。
 * AI_PROVIDER=groq なら Groq、それ以外は Gemini を使う（会場画像の解析と同じ切り替え）。
 */
export async function generateJson<T = unknown>(prompt: string, imageDataUrl?: string): Promise<T> {
    const img = imageDataUrl?.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    const provider = process.env.AI_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : process.env.GROQ_API_KEY ? 'groq' : 'gemini');

    let text = '';
    if (provider === 'groq') {
        const apiKey = process.env.GROQ_API_KEY;
        if (!apiKey) throw new Error('GROQ_API_KEY が設定されていません');
        const groq = new Groq({ apiKey });
        const res = await groq.chat.completions.create({
            model: process.env.GROQ_TEXT_MODEL_NAME || process.env.GROQ_MODEL_NAME || 'meta-llama/llama-4-scout-17b-16e-instruct',
            messages: [{
                role: 'user',
                content: img
                    ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageDataUrl! } }]
                    : prompt,
            }],
            temperature: 0.2,
            response_format: { type: 'json_object' },
        });
        text = res.choices[0]?.message?.content ?? '';
    } else {
        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) throw new Error('AIのAPIキー（GEMINI_API_KEY）が設定されていません');
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({
            model: process.env.GEMINI_MODEL_NAME || 'gemini-flash-latest',
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
        });
        const result = await model.generateContent(
            img ? [prompt, { inlineData: { data: img[2], mimeType: img[1] } }] : prompt,
        );
        text = result.response.text();
    }

    const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    try {
        return JSON.parse(cleaned) as T;
    } catch {
        const m = cleaned.match(/[[{][\s\S]*[\]}]/);
        if (m) return JSON.parse(m[0]) as T;
        throw new Error('AIの返答を読み取れませんでした。もう一度お試しください。');
    }
}

export const clampNum = (v: unknown, min: number, max: number, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
