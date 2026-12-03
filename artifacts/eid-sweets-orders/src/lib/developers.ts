import type { Language } from '@/locales';

export interface DeveloperProfile {
  id: string;
  nameEn: string;
  nameAr: string;
  roleEn: string;
  roleAr: string;
  initials: string;
  phoneDisplay: string;
  phoneE164: string;
}

export const DEVELOPERS: readonly DeveloperProfile[] = [
  {
    id: 'hazem-elsehrawy',
    nameEn: 'Hazem Elsehrawy',
    nameAr: 'حازم الصحراوي',
    roleEn: 'Full-Stack Developer',
    roleAr: 'مطور ويب متكامل',
    initials: 'HE',
    phoneDisplay: '0101 226 4705',
    phoneE164: '+201012264705',
  },
  {
    id: 'ahmed-khouh',
    nameEn: 'Ahmed Khouh',
    nameAr: 'أحمد خوح',
    roleEn: 'Full-Stack Developer',
    roleAr: 'مطور ويب متكامل',
    initials: 'AK',
    phoneDisplay: '0101 437 4814',
    phoneE164: '+201014374814',
  },
] as const;

/**
 * Builds a pre-filled WhatsApp click-to-chat URL for contacting a developer.
 */
export function getDeveloperWhatsAppHref(
  dev: DeveloperProfile,
  language: Language,
): string {
  const digits = dev.phoneE164.replace(/\D/g, '');
  const greeting =
    language === 'ar'
      ? `مرحباً ${dev.nameAr}، أتواصل معك بخصوص موقع حلويات فتوح.`
      : `Hi ${dev.nameEn}, I'm reaching out regarding the Fatouh Sweets website.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(greeting)}`;
}

/**
 * Builds a sanitized `tel:` href for calling a developer.
 */
export function getDeveloperTelHref(dev: DeveloperProfile): string {
  return `tel:${dev.phoneE164.replace(/[^\d+]/g, '')}`;
}
