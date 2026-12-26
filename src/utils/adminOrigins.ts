/**
 * このアプリを iframe に組み込んでよい管理画面。
 * 組み込みの許可（next.config.ts の CSP）と、やり取りする相手の確認（adminHost.ts）の両方で使う。
 */
export const ADMIN_ORIGINS = [
    'https://buchiiyashifestatokyo.com',
    'https://www.buchiiyashifestatokyo.com',
    'https://bayashichan.github.io',
    ...(process.env.NEXT_PUBLIC_ADMIN_ORIGINS ?? '').split(/[\s,]+/).filter(Boolean),
];
