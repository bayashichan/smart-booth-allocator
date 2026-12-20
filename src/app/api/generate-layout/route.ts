import { NextRequest, NextResponse } from 'next/server';
import { generateJson } from '@/lib/aiJson';

/**
 * AI に1件ずつ位置を決めてもらう「自由配置」。
 * 返ってきた位置はクライアント側で重なり・はみ出しを直してから反映する。
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { booths, obstacles, entrances, outlets, width, height, gridUnitMm, aisleMm, instruction } = body ?? {};
        if (!Array.isArray(booths) || booths.length === 0) {
            return NextResponse.json({ error: '配置する出展者がいません' }, { status: 400 });
        }
        const unit = Number(gridUnitMm) || 450;
        const aisleGrids = Math.max(1, Math.round((Number(aisleMm) || 1800) / unit));

        const prompt = `You are an expert event layout designer for Japanese markets / spiritual & healing fairs.
Place every booth on a grid map of the venue. Coordinates are grid cells (1 cell = ${unit}mm).

# Venue
- Size: ${width} x ${height} cells (x: 0..${width}, y: 0..${height}; y=0 is the top wall)
- Obstacles (walls/columns, never overlap): ${JSON.stringify(obstacles ?? [])}
- Entrances (keep at least ${aisleGrids} cells clear in front): ${JSON.stringify(entrances ?? [])}
- Power outlets (points): ${JSON.stringify(outlets ?? [])}

# Booths
w,h = footprint in cells when rotation is 0 or 180. For rotation 90 or 270, w and h swap.
(x, y) is always the top-left corner of the rotated footprint.
${JSON.stringify(booths)}

# Rules
1. Booths must stay inside the venue and must not overlap each other, obstacles or entrances.
2. Keep aisles of at least ${aisleGrids} cells (${aisleMm || 1800}mm) where visitors walk. Tables may touch side by side to form rows or "ロの字" (rectangular ring) islands.
3. "power": true booths go as close as possible to a power outlet.
4. "wall": true booths go along the outer walls, back to the wall.
5. Group booths of the same category together unless the organizer says otherwise.
6. Leave about 900mm behind each table for the exhibitor's chair.
7. Follow the organizer's instruction below with highest priority.

# Organizer's instruction (Japanese)
${instruction || '（特になし。見やすく回遊しやすい配置にしてください）'}

# Output JSON only
{ "placements": [{ "id": "booth id", "x": number, "y": number, "rotation": 0 | 90 | 180 | 270 }], "explanation": "日本語で2〜3文、どういう考えで並べたか" }`;

        type Raw = { placements?: { id: string; x: number; y: number; rotation?: number }[]; explanation?: string } | { id: string }[];
        const raw = await generateJson<Raw>(prompt);
        const placements = Array.isArray(raw) ? raw : (raw.placements ?? []);
        const explanation = Array.isArray(raw) ? '' : (raw.explanation ?? '');

        return NextResponse.json({ placements, explanation });
    } catch (error) {
        console.error('generate-layout error:', error);
        const msg = error instanceof Error ? error.message : 'AI配置に失敗しました';
        return NextResponse.json({ error: msg }, { status: 500 });
    }
}
