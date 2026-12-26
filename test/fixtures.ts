import type { Applicant } from '../src/lib/seating/applicants';

/** 実際の申込データと同じ書き方の申込 */
export const applicant = (key: string, exhibitorName: string, extra: Partial<Applicant> = {}): Applicant => ({
    key, exhibitorName, seatNumber: '', category: '占い・スピリチュアル', boothName: '内側半テーブル（標準1名）',
    power: false, extraChairs: 0, extraStaff: 0, equipment: '', staffNote: '', remarks: '', ...extra,
});

export const APPLICANTS: Applicant[] = [
    ...Array.from({ length: 8 }, (_, i) => applicant(`half${i}`, `占いの店${i + 1}`)),
    ...Array.from({ length: 6 }, (_, i) => applicant(`full${i}`, `物販の店${i + 1}`, {
        category: '物販・飲食', boothName: '内側1テーブル（標準2名）', power: i === 0,
    })),
    ...Array.from({ length: 4 }, (_, i) => applicant(`wall${i}`, `壁側の店${i + 1}`, {
        category: 'ボディケア・美容', boothName: '壁側1テーブル（標準2名）', extraChairs: i,
    })),
];
