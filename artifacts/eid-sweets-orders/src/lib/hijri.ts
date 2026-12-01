/**
 * Hijri Calendar & Eid Milestones Utilities
 * Uses native Intl.DateTimeFormat with islamic-umalqura calendar.
 * Supports moon sighting offset adjustment (-1, 0, +1 days).
 */

import { useState, useEffect } from "react";

export interface HijriDateInfo {
  dayNum: number;
  monthNum: number;
  yearNum: number;
  dayValAr: string;
  monthValAr: string;
  yearValAr: string;
  monthValEn: string;
  formattedAr: string;
  formattedFullAr: string;
  formattedEn: string;
  formattedFullEn: string;
}

export interface EidMilestone {
  id: string;
  titleAr: string;
  titleEn: string;
  subtitleAr: string;
  subtitleEn: string;
  isoDate: string;
  dayNameAr: string;
  dayNameEn: string;
  gregorianFormattedAr: string;
  gregorianFormattedEn: string;
  hijriFormattedAr: string;
  hijriFormattedEn: string;
  isEve?: boolean;
}

const HIJRI_OFFSET_STORAGE_KEY = "eid_sweets_hijri_sighting_offset";

export function getStoredSightingOffset(): number {
  if (typeof window === "undefined" || !window.localStorage) return 0;
  const raw = window.localStorage.getItem(HIJRI_OFFSET_STORAGE_KEY);
  if (!raw) return 0;
  const num = parseInt(raw, 10);
  return isNaN(num) ? 0 : Math.max(-2, Math.min(2, num));
}

export function setStoredSightingOffset(offset: number): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  const safe = Math.max(-2, Math.min(2, offset));
  window.localStorage.setItem(HIJRI_OFFSET_STORAGE_KEY, String(safe));
  window.dispatchEvent(new Event("hijri-offset-changed"));
}

export function useHijriOffset(): [number, (newOffset: number) => void] {
  const [offset, setOffset] = useState<number>(() => getStoredSightingOffset());

  useEffect(() => {
    const handleUpdate = () => {
      setOffset(getStoredSightingOffset());
    };
    window.addEventListener("storage", handleUpdate);
    window.addEventListener("hijri-offset-changed", handleUpdate);
    return () => {
      window.removeEventListener("storage", handleUpdate);
      window.removeEventListener("hijri-offset-changed", handleUpdate);
    };
  }, []);

  const updateOffset = (newOffset: number) => {
    setStoredSightingOffset(newOffset);
    setOffset(newOffset);
  };

  return [offset, updateOffset];
}

const CAIRO_ISO_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Cairo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const HIJRI_AR_FMT = new Intl.DateTimeFormat("ar-SA-u-ca-islamic-umalqura", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Africa/Cairo",
});

const HIJRI_EN_NUM_FMT = new Intl.DateTimeFormat("en-US-u-ca-islamic-umalqura", {
  day: "numeric",
  month: "numeric",
  year: "numeric",
  timeZone: "Africa/Cairo",
});

const HIJRI_EN_MONTH_FMT = new Intl.DateTimeFormat("en-US-u-ca-islamic-umalqura", {
  month: "short",
  timeZone: "Africa/Cairo",
});

const AR_WEEKDAY_LONG_FMT = new Intl.DateTimeFormat("ar-EG", { weekday: "long", timeZone: "Africa/Cairo" });
const EN_WEEKDAY_LONG_FMT = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "Africa/Cairo" });
const EN_WEEKDAY_SHORT_FMT = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "Africa/Cairo" });
const AR_GREG_SHORT_FMT = new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "short", timeZone: "Africa/Cairo" });
const EN_GREG_SHORT_FMT = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "Africa/Cairo" });
const AR_GREG_LONG_FMT = new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Cairo" });

export function parseDateInput(dateInput: Date | string): Date {
  if (dateInput instanceof Date) {
    const iso = CAIRO_ISO_FMT.format(dateInput);
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  }
  if (typeof dateInput === "string") {
    const parts = dateInput.slice(0, 10).split("-");
    if (parts.length === 3) {
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10) - 1;
      const d = parseInt(parts[2], 10);
      if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) {
        return new Date(Date.UTC(y, m, d, 12, 0, 0));
      }
    }
  }
  const iso = CAIRO_ISO_FMT.format(new Date());
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

export function toIsoDate(d: Date): string {
  return CAIRO_ISO_FMT.format(d);
}

function addUtcDays(d: Date, days: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 12, 0, 0));
}

export function getHijriDateInfo(
  dateInput: Date | string,
  sightingOffset: number = getStoredSightingOffset(),
): HijriDateInfo {
  try {
    const parsed = parseDateInput(dateInput);
    const target = sightingOffset !== 0 ? addUtcDays(parsed, sightingOffset) : parsed;

    const arParts = HIJRI_AR_FMT.formatToParts(target);
    const enParts = HIJRI_EN_NUM_FMT.formatToParts(target);

    const dayValAr = arParts.find((p) => p.type === "day")?.value || "";
    const monthValAr = arParts.find((p) => p.type === "month")?.value || "";
    const yearValAr = arParts.find((p) => p.type === "year")?.value || "";

    const dayNum = parseInt(enParts.find((p) => p.type === "day")?.value || "1", 10);
    const monthNum = parseInt(enParts.find((p) => p.type === "month")?.value || "1", 10);
    const yearNum = parseInt(enParts.find((p) => p.type === "year")?.value || "1448", 10);

    const monthValEn = HIJRI_EN_MONTH_FMT.format(target);

    return {
      dayNum,
      monthNum,
      yearNum,
      dayValAr,
      monthValAr,
      yearValAr,
      monthValEn,
      formattedAr: `${dayValAr} ${monthValAr}`,
      formattedFullAr: `${dayValAr} ${monthValAr} ${yearValAr} هـ`,
      formattedEn: `${dayNum} ${monthValEn}`,
      formattedFullEn: `${dayNum} ${monthValEn}, ${yearNum} AH`,
    };
  } catch (err) {
    console.warn("Hijri conversion error, returning fallback:", err);
    return {
      dayNum: 1,
      monthNum: 1,
      yearNum: 1448,
      dayValAr: "١",
      monthValAr: "شوال",
      yearValAr: "١٤٤٨",
      monthValEn: "Shaw.",
      formattedAr: "١ شوال",
      formattedFullAr: "١ شوال ١٤٤٨ هـ",
      formattedEn: "1 Shaw.",
      formattedFullEn: "1 Shaw., 1448 AH",
    };
  }
}

export function formatDualDate(
  dateInput: Date | string,
  lang: "ar" | "en" = "ar",
  sightingOffset: number = getStoredSightingOffset(),
): string {
  const d = parseDateInput(dateInput);
  const hijri = getHijriDateInfo(d, sightingOffset);

  if (lang === "ar") {
    const dayNameAr = AR_WEEKDAY_LONG_FMT.format(d);
    const gregAr = AR_GREG_LONG_FMT.format(d);
    return `${dayNameAr} ${gregAr} م (${hijri.formattedFullAr})`;
  }

  const dayNameEn = EN_WEEKDAY_LONG_FMT.format(d);
  const gregEn = EN_GREG_SHORT_FMT.format(d) + ", " + d.getUTCFullYear();
  return `${dayNameEn}, ${gregEn} (${hijri.formattedFullEn})`;
}

/**
 * Finds upcoming Eid al-Fitr or Eid al-Adha milestones based on baseDate
 */
export function getUpcomingEidMilestones(
  baseDateInput: Date | string = new Date(),
  sightingOffset: number = getStoredSightingOffset(),
): EidMilestone[] {
  const start = parseDateInput(baseDateInput);
  const startIso = toIsoDate(start);
  let fitr1Date: Date | null = null;
  let adha1Date: Date | null = null;

  // Scan up to 365 days forward
  for (let i = 0; i <= 365; i++) {
    const cur = addUtcDays(start, i);
    const { dayNum, monthNum } = getHijriDateInfo(cur, sightingOffset);

    if (!fitr1Date && monthNum === 10 && dayNum === 1) {
      fitr1Date = cur;
    }
    if (!adha1Date && monthNum === 12 && dayNum === 10) {
      adha1Date = cur;
    }
    if (fitr1Date && adha1Date) break;
  }

  // Determine which Eid is closer
  const chooseFitr =
    fitr1Date && (!adha1Date || fitr1Date.getTime() <= adha1Date.getTime());
  const primaryEidDate = chooseFitr ? fitr1Date : adha1Date;

  if (!primaryEidDate) return [];

  const milestones: EidMilestone[] = [];
  const isFitr = chooseFitr;

  const pushDay = (
    id: string,
    titleAr: string,
    titleEn: string,
    subtitleAr: string,
    subtitleEn: string,
    targetDate: Date,
    isEve?: boolean,
  ) => {
    const hijri = getHijriDateInfo(targetDate, sightingOffset);
    milestones.push({
      id,
      titleAr,
      titleEn,
      subtitleAr,
      subtitleEn,
      isoDate: toIsoDate(targetDate),
      dayNameAr: AR_WEEKDAY_LONG_FMT.format(targetDate),
      dayNameEn: EN_WEEKDAY_SHORT_FMT.format(targetDate),
      gregorianFormattedAr: AR_GREG_SHORT_FMT.format(targetDate),
      gregorianFormattedEn: EN_GREG_SHORT_FMT.format(targetDate),
      hijriFormattedAr: hijri.formattedAr,
      hijriFormattedEn: hijri.formattedEn,
      ...(isEve ? { isEve: true } : {}),
    });
  };

  // 1. Eve (وقفة العيد) — skip if already in the past (e.g. when today is 1st day of Eid)
  const eveDate = addUtcDays(primaryEidDate, -1);
  if (toIsoDate(eveDate) >= startIso) {
    pushDay(
      "eid-eve",
      isFitr ? "وقفة عيد الفطر" : "وقفة عرفات",
      isFitr ? "Eid Eve" : "Arafat Day",
      isFitr ? "ليلة العيد (٢٩-٣٠ رمضان)" : "٩ ذو الحجة",
      isFitr ? "Ramadan 29-30" : "Dhu al-Hijjah 9",
      eveDate,
      true,
    );
  }

  // 2. Day 1
  pushDay(
    "eid-day-1",
    isFitr ? "أول أيام عيد الفطر" : "أول أيام عيد الأضحى",
    "1st Day of Eid",
    isFitr ? "١ شوال (صبيحة العيد)" : "١٠ ذو الحجة",
    isFitr ? "1 Shawwal" : "10 Dhu al-Hijjah",
    primaryEidDate,
  );

  // 3. Day 2
  pushDay(
    "eid-day-2",
    "ثاني أيام العيد",
    "2nd Day of Eid",
    isFitr ? "٢ شوال" : "١١ ذو الحجة",
    isFitr ? "2 Shawwal" : "11 Dhu al-Hijjah",
    addUtcDays(primaryEidDate, 1),
  );

  // 4. Day 3
  pushDay(
    "eid-day-3",
    "ثالث أيام العيد",
    "3rd Day of Eid",
    isFitr ? "٣ شوال" : "١٢ ذو الحجة",
    isFitr ? "3 Shawwal" : "12 Dhu al-Hijjah",
    addUtcDays(primaryEidDate, 2),
  );

  return milestones;
}
