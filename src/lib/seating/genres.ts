import { Booth } from '@/types/layout';

/**
 * 出展メニューの系統分け。
 *
 * 申込の「出展カテゴリ」（占い・スピリチュアルなど）は大きすぎて、手相の隣に手相が来るのを防げない。
 * 出展メニューと出展名の言葉から、手相・タロット・算命学…のような系統を読み取る。1人がいくつ持ってもよい。
 * 読み取りは目安で、人（または AI）が決めたものがあれば、そちらを使う。
 */

interface GenreRule {
    name: string;
    pattern: RegExp;
    /** ほかの系統が見つからなかったときだけ使う、大まかな系統 */
    fallback?: boolean;
}

/** 上から順に一覧へ並ぶ。文章は、全角英数を半角・小文字にし、空白を除いてから照らし合わせる */
const RULES: GenreRule[] = [
    { name: '手相', pattern: /手相/ },
    { name: 'タロット', pattern: /タロット|tarot/ },
    { name: 'オラクルカード', pattern: /オラクル|(?<!タロット|ルノルマン)カード(リーディング|占い|セッション|[・&等•])|(神さま|神様|龍神|龍王|審神者|天啓|文字|マナ|セラピー)カード|リーディングカード|[(・]カード/ },
    { name: 'ルノルマンカード', pattern: /ルノルマン/ },
    { name: '数秘・数霊', pattern: /数秘|数霊|生命数字|数陽学|カバラ/ },
    { name: '算命学', pattern: /算命|三命学/ },
    { name: '四柱推命', pattern: /四柱推命/ },
    { name: '九星気学', pattern: /九星|[気氣]学/ },
    { name: '易', pattern: /易占|周易|断易|[・、]易|易[・、]/ },
    { name: '占星術', pattern: /占星|星占い|星[詠読]み|星よみ|ホロスコープ|月星座|アストロ|サビアン/ },
    { name: 'マヤ暦', pattern: /マヤ暦|子育てマヤ/ },
    { name: 'ルーン', pattern: /ルーン(占|文字|カード|リーディング)/ },
    { name: '宿曜', pattern: /宿曜/ },
    { name: '姓名判断', pattern: /姓名|名前.{0,2}(鑑定|占|気質|診断)/ },
    { name: '風水', pattern: /風水/ },
    { name: 'ダウジング', pattern: /ダウジング|ペン[デジ]ュラム/ },
    { name: '霊視・透視', pattern: /霊視|霊感|透視|霊聴|霊媒|霊能|サイキック|龍視|ray視|千里眼/ },
    { name: 'チャネリング', pattern: /チャネリング|チャネラー|ハイヤーセルフ|神託|(高次|存在|守護\S{0,4}|ガイド|天使|仏様|神様|女神|宇宙|ガブリエル)[^\d]{0,8}メッセージ/ },
    { name: '過去世・前世', pattern: /前世|過去世|過去生/ },
    { name: 'ライトランゲージ', pattern: /ライトランゲージ|lightlanguage/ },
    { name: 'オーラ', pattern: /オーラ/ },
    { name: 'チャクラ', pattern: /チャクラ|クンダリーニ/ },
    { name: 'アニマルコミュニケーション', pattern: /アニマルコミュニ|ペット(の通訳|の気持ち|・お空|鑑定|ヒーリング|リーディング)/ },
    { name: 'レイキ', pattern: /レイキ|靈氣/ },
    { name: 'シータヒーリング', pattern: /シータ/ },
    { name: 'フェロモンアップヒーリング', pattern: /フェロモン/ },
    { name: '龍神', pattern: /龍神|白龍|守護龍|宇宙龍|ドラゴン/ },
    { name: '浄化', pattern: /浄化/ },
    { name: '覚醒・エネルギーワーク', pattern: /覚醒|アクティベーション|活性化|アチューンメント|エネルギー(調整|伝授|ワーク|整体)|波動(調整|修正)/ },
    { name: 'カラーセラピー', pattern: /カラーセラピー|カラー×|×カラー|色のヒーリング/ },
    { name: 'フラワーエッセンス', pattern: /フラワーエッセンス/ },
    { name: 'アロマ・香り', pattern: /アロマ|香水|フレグランス|香り|お香|精油/ },
    { name: '絵・書', pattern: /似顔絵|イラスト|描き|描い|絵師|画家|アート|パステル|肖像画|絵画|書き贈|龍体文字/ },
    { name: 'ハンドケア', pattern: /ハンド(マッサージ|トリートメント|ケア)|アロマハンド/ },
    { name: '整体・ほぐし', pattern: /整体|ほぐ[しす]|リンパ|カッサ|(腸|頭)もみ|足踏み|(?<!ハンド)マッサージ|トークセン|めぐりケア|ボディ\d/ },
    { name: '小顔・美容', pattern: /小顔|美顔|肌チェック|フェイシャ|耳つぼ/ },
    { name: 'マクラメ', pattern: /マクラメ|macrame/ },
    { name: '天然石・アクセサリー', pattern: /天然石|パワーストーン|ブレスレット|アクセサリー|ジュエリー|原石|隕石|オルゴナイト|必要な石/ },
    { name: '精麻・お守り', pattern: /精麻|聖麻|注連縄|お守り/ },
    { name: 'お茶・飲食', pattern: /紅茶|お茶|茶[」の]|ハーブティ|珈琲|コーヒー|焼菓子/ },
    { name: '花・リース', pattern: /花冠|髪飾り|リース(?!ト)/ },
    { name: 'ヒーリング', pattern: /ヒーリング|healing/, fallback: true },
    { name: 'リーディング・セッション', pattern: /リーディング|セッション|メッセージ/, fallback: true },
];

export const GENRE_NAMES = RULES.map(r => r.name);
const ORDER = new Map(GENRE_NAMES.map((name, i) => [name, i]));

const squeeze = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s/g, '');

const cache = new Map<string, string[]>();

/** 文章から系統を読み取る */
export const guessGenres = (text: string): string[] => {
    const known = cache.get(text);
    if (known) return known;
    const s = squeeze(text);
    const hit = (fallback: boolean) => RULES.filter(r => !!r.fallback === fallback && r.pattern.test(s)).map(r => r.name);
    const found = hit(false);
    const genres = found.length ? found : hit(true).slice(0, 1);
    if (cache.size > 2000) cache.clear();
    cache.set(text, genres);
    return genres;
};

export const menuOf = (b: Booth): string => b.menu ?? b.applicant?.menuName ?? '';

/** 出展者のメニューの系統。人が決めたものがあればそれ、無ければメニューと出展名から読み取る */
export const genresOf = (b: Booth): string[] => (b.isEmptySlot ? [] : b.genres ?? guessGenres(`${b.name}\n${menuOf(b)}`));

/** 手で入れた系統の名前を整える。空・重複を除き、長すぎるものは切る */
export const cleanGenres = (names: string[]): string[] =>
    [...new Set(names.map(n => n.normalize('NFKC').trim().slice(0, 30)).filter(Boolean))].slice(0, 12);

export interface GenreGroup { name: string; people: Booth[] }

/** 系統ごとの出展者。多い順 */
export const groupByGenre = (booths: Booth[]): { groups: GenreGroup[]; unknown: Booth[] } => {
    const map = new Map<string, Booth[]>();
    const unknown: Booth[] = [];
    for (const b of booths) {
        if (b.isEmptySlot) continue;
        const genres = genresOf(b);
        if (!genres.length) unknown.push(b);
        for (const g of genres) map.set(g, [...(map.get(g) ?? []), b]);
    }
    const groups = [...map].map(([name, people]) => ({ name, people }))
        .sort((a, b) => b.people.length - a.people.length || (ORDER.get(a.name) ?? 999) - (ORDER.get(b.name) ?? 999));
    return { groups, unknown };
};

/**
 * 2人のメニューがどれだけ似ているか（0〜1）を返す関数を作る。
 *
 * 大勢がやっている系統（ヒーリングなど）は、全員を離すことはできないので軽く、
 * 数人しかいない系統は重くみる。手相だけの2人は 1、いろいろ並べた中に手相もある2人はそれより小さい。
 */
export const menuSimilarity = (people: Booth[], looseGenres: string[] = []) => {
    const loose = new Set(looseGenres);
    const lists = people.map(b => genresOf(b).filter(g => !loose.has(g)));
    const count = new Map<string, number>();
    lists.flat().forEach(g => count.set(g, (count.get(g) ?? 0) + 1));
    const weight = (g: string) => Math.min(1, 12 / count.get(g)!);
    const total = lists.map(l => l.reduce((s, g) => s + weight(g), 0));
    return (i: number, j: number): number => {
        const shared = lists[i].filter(g => lists[j].includes(g)).reduce((s, g) => s + weight(g), 0);
        return shared ? shared / Math.sqrt(total[i] * total[j]) : 0;
    };
};

export const sharedGenres = (a: Booth, b: Booth, looseGenres: string[] = []): string[] => {
    const other = genresOf(b);
    return genresOf(a).filter(g => other.includes(g) && !looseGenres.includes(g));
};
