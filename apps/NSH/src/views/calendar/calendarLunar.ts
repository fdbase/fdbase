/**
 * Zero-dependency Chinese Lunar calendar, 24 Solar Terms, traditional festivals,
 * and open-standard holiday subscription presets (1900–2100).
 */
export type LunarBadgeKind = "festival" | "term" | "month" | "day";
export interface LunarBadgeInfo { label: string; kind: LunarBadgeKind; lunarMonth: number; lunarDay: number; isLeap: boolean }
export interface HolidaySubscriptionPreset {
  id: string; region: string; nameZh: string; nameEn: string; descZh: string; descEn: string;
  color: string; timezone: string; syncIntervalSecs: number; syncUrl: string; fallbackUrls: readonly string[];
}

export const HOLIDAY_SUBSCRIPTION_PRESETS: readonly HolidaySubscriptionPreset[] = [
  { id: "cn-statutory", region: "CN", nameZh: "中国法定节假日与调休", nameEn: "China Statutory Holidays", descZh: "法定放假与调休补班（双 CDN 容灾）", descEn: "China statutory holidays & workdays (dual CDN)", color: "#C92A2A", timezone: "Asia/Shanghai", syncIntervalSecs: 86400, syncUrl: "https://fastly.jsdelivr.net/gh/lanceliao/china-holiday-calender@master/holidayCal.ics", fallbackUrls: ["https://cdn.jsdelivr.net/gh/lanceliao/china-holiday-calender@master/holidayCal.ics", "https://raw.githubusercontent.com/lanceliao/china-holiday-calender/master/holidayCal.ics", "https://calendars.icloud.com/holidays/cn_zh.ics"] },
  { id: "icloud-us", region: "US", nameZh: "美国公共节假日", nameEn: "US Public Holidays (iCloud)", descZh: "Apple iCloud 官方只读订阅", descEn: "Apple iCloud read-only feed", color: "#0066DD", timezone: "America/New_York", syncIntervalSecs: 86400, syncUrl: "https://calendars.icloud.com/holidays/us_en.ics", fallbackUrls: [] },
  { id: "icloud-jp", region: "JP", nameZh: "日本公共节假日", nameEn: "Japan Public Holidays (iCloud)", descZh: "Apple iCloud 官方只读订阅", descEn: "Apple iCloud read-only feed", color: "#E07B00", timezone: "Asia/Tokyo", syncIntervalSecs: 86400, syncUrl: "https://calendars.icloud.com/holidays/jp_ja.ics", fallbackUrls: [] },
  { id: "icloud-gb", region: "GB", nameZh: "英国公共节假日", nameEn: "UK Bank Holidays (iCloud)", descZh: "Apple iCloud 官方只读订阅", descEn: "Apple iCloud read-only feed", color: "#166B32", timezone: "Europe/London", syncIntervalSecs: 86400, syncUrl: "https://calendars.icloud.com/holidays/gb_en.ics", fallbackUrls: [] },
  { id: "icloud-hk", region: "HK", nameZh: "中国香港节假日", nameEn: "Hong Kong Holidays (iCloud)", descZh: "Apple iCloud 官方只读订阅", descEn: "Apple iCloud read-only feed", color: "#166B32", timezone: "Asia/Hong_Kong", syncIntervalSecs: 86400, syncUrl: "https://calendars.icloud.com/holidays/hk_zh.ics", fallbackUrls: [] },
];

const LUNAR_INFO: readonly number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2, 0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970, 0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557, 0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0, 0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570, 0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x05ac0, 0x0ab60, 0x096d5, 0x092e0,
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5, 0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530, 0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0, 0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4, 0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160, 0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252, 0x0d520,
];
const LUNAR_MONTHS = ["", "正月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "冬月", "腊月"] as const;
const LUNAR_DAYS = [
  "", "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
] as const;
const SOLAR_TERMS = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨", "立夏", "小满", "芒种", "夏至",
  "小暑", "大暑", "立秋", "处暑", "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
] as const;
const TERM_OFFSETS_MIN = [
  0, 21208, 42467, 63836, 85337, 107014, 128867, 150921, 173149, 195551, 218072, 240693,
  263343, 285989, 308563, 331033, 353350, 375494, 397447, 419210, 440795, 462224, 483532, 504758,
] as const;
const LUNAR_FESTIVALS: Readonly<Record<string, string>> = { "1-1": "春节", "1-15": "元宵", "5-5": "端午", "7-7": "七夕", "7-15": "中元", "8-15": "中秋", "9-9": "重阳", "12-8": "腊八" };
const SOLAR_FESTIVALS: Readonly<Record<string, string>> = { "1-1": "元旦", "5-1": "劳动节", "10-1": "国庆" };
const BASE_UTC_MS = Date.UTC(1900, 0, 31);
const TERM_BASE_UTC_MS = Date.UTC(1900, 0, 6, 2, 5);

const leapMonthOf = (y: number) => LUNAR_INFO[y - 1900] & 0xf;
const leapDaysOf = (y: number) => (leapMonthOf(y) ? ((LUNAR_INFO[y - 1900] & 0x10000) !== 0 ? 30 : 29) : 0);
const monthDaysOf = (y: number, m: number) => ((LUNAR_INFO[y - 1900] & (0x10000 >> m)) !== 0 ? 30 : 29);
function lunarYearDays(y: number): number {
  let sum = 348;
  for (let mask = 0x8000; mask > 0x8; mask >>= 1) if ((LUNAR_INFO[y - 1900] & mask) !== 0) sum += 1;
  return sum + leapDaysOf(y);
}

export function getSolarTermDay(year: number, termIndex: number): number {
  return new Date(TERM_BASE_UTC_MS + 31556925974.7 * (year - 1900) + TERM_OFFSETS_MIN[termIndex] * 60_000).getUTCDate();
}

export function getSolarTermForDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12) return null;
  const idx = (month - 1) * 2;
  if (day === getSolarTermDay(year, idx)) return SOLAR_TERMS[idx];
  if (day === getSolarTermDay(year, idx + 1)) return SOLAR_TERMS[idx + 1];
  return null;
}

export function getDateLunarBadge(year: number, month: number, day: number): LunarBadgeInfo | null {
  if (year < 1900 || year > 2100) return null;
  let offset = Math.floor((Date.UTC(year, month - 1, day) - BASE_UTC_MS) / 86_400_000);
  if (offset < 0) return null;
  let lunarYear = 1900;
  for (; lunarYear <= 2100 && offset > 0; lunarYear += 1) {
    const days = lunarYearDays(lunarYear);
    if (offset < days) break;
    offset -= days;
  }
  if (lunarYear > 2100) return null;
  const leap = leapMonthOf(lunarYear);
  let isLeap = false;
  let lunarMonth = 1;
  for (; lunarMonth <= 12; lunarMonth += 1) {
    const days = isLeap ? leapDaysOf(lunarYear) : monthDaysOf(lunarYear, lunarMonth);
    if (offset < days) break;
    offset -= days;
    if (leap > 0 && lunarMonth === leap && !isLeap) { isLeap = true; lunarMonth -= 1; } else if (isLeap) isLeap = false;
  }
  const lunarDay = offset + 1;
  if (!isLeap && lunarMonth === 12 && lunarDay === monthDaysOf(lunarYear, 12)) return { label: "除夕", kind: "festival", lunarMonth, lunarDay, isLeap };
  const lf = !isLeap ? LUNAR_FESTIVALS[`${lunarMonth}-${lunarDay}`] : undefined;
  if (lf) return { label: lf, kind: "festival", lunarMonth, lunarDay, isLeap };
  const sf = SOLAR_FESTIVALS[`${month}-${day}`];
  if (sf) return { label: sf, kind: "festival", lunarMonth, lunarDay, isLeap };
  const term = getSolarTermForDate(year, month, day);
  if (term) return { label: term, kind: "term", lunarMonth, lunarDay, isLeap };
  if (lunarDay === 1) return { label: `${isLeap ? "闰" : ""}${LUNAR_MONTHS[lunarMonth] ?? ""}`, kind: "month", lunarMonth, lunarDay, isLeap };
  return { label: LUNAR_DAYS[lunarDay] ?? "", kind: "day", lunarMonth, lunarDay, isLeap };
}

export function getDateKeyLunarBadge(dateKey: string): LunarBadgeInfo | null {
  const [y, m, d] = dateKey.split("-").map(Number);
  return Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d) ? getDateLunarBadge(y, m, d) : null;
}
