import { createContext, lazy, Suspense, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { playOrderChime } from '@/lib/audio';
import {
  formatCairoDisplayDate,
  formatCurrency,
  parseOrdersQueryParams,
  validateEgyptianMobileNumber,
} from '@/lib/format';
import {
  getHalfKiloPrice,
  getQuarterKiloPrice,
  normalizeDigitsToAscii,
  sanitizeCart,
} from '@/lib/cart';
import { aggregateKitchenItems, isCashierOrder, sanitizeCsvCell } from '@/lib/admin-helpers';
import { getWhatsAppLink } from '@/lib/whatsapp';
import { PrintableReceipt } from '@/components/receipt/PrintableReceipt';
import { StaffPortalShareCard, STAFF_PORTAL_PATH } from '@/components/StaffPortalShareCard';
import { GuestOrderLimitSettingsCard } from '@/components/GuestOrderLimitSettingsCard';
import { StorefrontDeveloperCredit } from '@/components/DevelopersModal';
import { UnifiedAuthContext, useUnifiedAuth } from '@/lib/auth-context';
import {
  HoneypotField,
  TurnstileWidget,
  useFormBotProtection,
  type BotProtectionPayload,
} from '@/components/BotProtection';
import {
  OverridePasswordPromptModal,
  OverridePasswordSettingsCard,
  OverridePasswordSettingsDialog,
  patchOrderWithOverride,
  bulkUpdateStatusWithOverride,
  type OverrideApiError,
} from '@/components/OverridePasswordModal';
import {
  ActiveShiftGuard,
  ShiftHeaderButton,
  useMyActiveShift,
  formatShiftClockTime,
  getStaffAuthHeaders,
  type DailyEmployeeRevenueRow,
  type EmployeeRevenueProfile,
  type ShiftsOverviewResponse,
} from '@/components/shifts/ShiftControlBar';
import { copy, type Language, type CopyKey } from '@/locales';
import {
  AlertCircle,
  Archive,
  ArrowRight,
  BarChart3,
  Bell,
  CalendarDays,
  Camera,
  Check,
  CheckSquare,
  Square,
  ChefHat,
  ChevronDown,
  ClipboardList,
  Clock3,
  Copy,
  Crown,
  DollarSign,
  Download,
  ExternalLink,
  Filter,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  MapPin,
  Menu,
  MessageSquare,
  Moon,
  Package,
  Pencil,
  Phone,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  TrendingUp,
  Truck,
  Upload,
  User,
  UserCheck,
  UserX,
  Users,
  Volume2,
  VolumeX,
  Wallet,
  X,
  CreditCard,
  Minus,
  Zap,
  MessageCircle,
} from 'lucide-react';
import {
  getHijriDateInfo,
  formatDualDate,
  getUpcomingEidMilestones,
  useHijriOffset,
  getStoredSightingOffset,
} from '@/lib/hijri';

const LazyClerkAppShell = lazy(() => import('@/components/ClerkAppShell'));
const LazyClerkSignInView = lazy(() =>
  import('@/components/ClerkAppShell').then((m) => ({ default: m.ClerkSignInView })),
);
const LazyClerkSignUpView = lazy(() =>
  import('@/components/ClerkAppShell').then((m) => ({ default: m.ClerkSignUpView })),
);
const WhatsAppBroadcastModal = lazy(() =>
  import('@/components/marketing/WhatsAppBroadcastModal').then((m) => ({ default: m.WhatsAppBroadcastModal })),
);
const StaffCredentialsModal = lazy(() =>
  import('@/components/StaffCredentialsModal').then((m) => ({ default: m.StaffCredentialsModal })),
);
const PrintableEmployeeDailyReport = lazy(() =>
  import('@/components/receipt/PrintableEmployeeDailyReport').then((m) => ({
    default: m.PrintableEmployeeDailyReport,
  })),
);
import {
  getExportOrdersQueryKey,
  getGetDashboardAnalyticsQueryKey,
  getGetDashboardSummaryQueryKey,
  getGetOrderQueryKey,
  getGetStaffAccessQueryKey,
  getListCategoriesQueryKey,
  getListOrdersQueryKey,
  getListStaffUsersQueryKey,
  getTrackOrderQueryKey,
  useClaimOwnerAccess,
  useGetStaffAccess,
  useListStaffUsers,
  useUpdateStaffUser,
  type Category,
  type CategoryTotal,
  type DashboardAnalytics,
  type DashboardSummary,
  type GetDashboardAnalyticsParams,
  type Order,
  type OrderStatus,
  type StaffAccess as ApiStaffAccess,
  type StaffMember,
  type StaffPermission,
  useCreateCategory,
  useCreateOrder,
  useDeleteCategory,
  useExportOrders,
  useGetDashboardAnalytics,
  useGetDashboardSummary,
  useGetOrder,
  useListCategories,
  useListOrders,
  useTrackOrder,
  useUpdateCategory,
  useUpdateOrder,
  useBulkUpdateOrderStatus,
  ApiError,
} from '@workspace/api-client-react';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { Link, Redirect, Route, Router as WouterRouter, Switch, useLocation, useRoute, useSearch } from 'wouter';
import './index.css';

const isShiftRequiredError = (err: unknown): boolean =>
  err instanceof ApiError &&
  err.status === 403 &&
  Boolean(err.data && typeof err.data === 'object' && (err.data as { code?: unknown }).code === 'SHIFT_REQUIRED');

const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (err) => {
      if (isShiftRequiredError(err)) {
        void queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      }
    },
  }),
  mutationCache: new MutationCache({
    onError: (err) => {
      if (isShiftRequiredError(err)) {
        void queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      }
    },
  }),
  defaultOptions: {
    queries: {
      retry: (failureCount, err) => {
        if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
          return false;
        }
        return failureCount < 2;
      },
    },
  },
});

function extractCleanApiError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const dataErr =
      err.data && typeof err.data === 'object' && 'error' in err.data && typeof (err.data as { error?: unknown }).error === 'string'
        ? (err.data as { error: string }).error
        : '';
    if (dataErr.trim()) return dataErr.trim();
  }
  if (err && typeof err === 'object' && 'data' in err) {
    const d = (err as { data?: { error?: unknown } }).data;
    if (d && typeof d.error === 'string' && d.error.trim()) return d.error.trim();
  }
  return fallback;
}
const rawClerkKey = ((import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined) || '').trim();
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;
const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const isClerkEnabled = Boolean(rawClerkKey && rawClerkKey.startsWith('pk_'));

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || '/'
    : path;
}
const SWEET_IMAGE_PRESETS = [
  { label: 'كعك العيد', labelEn: 'Kahk', url: 'https://images.unsplash.com/photo-1599785209707-a456fc1337bb?auto=format&fit=crop&w=800&q=80' },
  { label: 'غريبة', labelEn: 'Ghorayeba', url: 'https://images.unsplash.com/photo-1558961363-fa8fdf82db35?auto=format&fit=crop&w=800&q=80' },
  { label: 'بيتي فور', labelEn: 'Petit Four', url: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=800&q=80' },
  { label: 'بسكويت', labelEn: 'Biscuits', url: 'https://images.unsplash.com/photo-1548848221-0c2e497ed557?auto=format&fit=crop&w=800&q=80' },
  { label: 'معمول', labelEn: 'Maamoul', url: 'https://images.unsplash.com/photo-1579372786545-d24232daf58c?auto=format&fit=crop&w=800&q=80' },
  { label: 'سابليه', labelEn: 'Sablé', url: 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?auto=format&fit=crop&w=800&q=80' },
  { label: 'حلويات مشكلة', labelEn: 'Mixed Sweets', url: 'https://images.unsplash.com/photo-1578985545062-69928b1d9587?auto=format&fit=crop&w=800&q=80' },
];

function getCategoryFallbackImage(name?: string): string {
  const n = (name || '').toLowerCase();
  if (n.includes('كعك') || n.includes('kahk')) return 'https://images.unsplash.com/photo-1599785209707-a456fc1337bb?auto=format&fit=crop&w=800&q=80';
  if (n.includes('غريب') || n.includes('ghorayeba')) return 'https://images.unsplash.com/photo-1558961363-fa8fdf82db35?auto=format&fit=crop&w=800&q=80';
  if (n.includes('بيتي فور') || n.includes('بيديفور') || n.includes('petit')) return 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=800&q=80';
  if (n.includes('بسكوت') || n.includes('بسكويت') || n.includes('biscuit')) return 'https://images.unsplash.com/photo-1548848221-0c2e497ed557?auto=format&fit=crop&w=800&q=80';
  if (n.includes('معمول') || n.includes('maamoul')) return 'https://images.unsplash.com/photo-1579372786545-d24232daf58c?auto=format&fit=crop&w=800&q=80';
  if (n.includes('سابليه') || n.includes('sable')) return 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?auto=format&fit=crop&w=800&q=80';
  return 'https://images.unsplash.com/photo-1578985545062-69928b1d9587?auto=format&fit=crop&w=800&q=80';
}

function getTodayCairoIso(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function getCairoDateStr(dateVal: string | Date | undefined | null): string {
  if (!dateVal) return '';
  try {
    const d = typeof dateVal === 'string' ? new Date(dateVal) : dateVal;
    if (isNaN(d.getTime())) return String(dateVal).slice(0, 10);
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
  } catch {
    return String(dateVal).slice(0, 10);
  }
}

const SAFE_CLIENT_DATA_IMAGE_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
function isSafeClientImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('data:')) {
    return trimmed.length <= 90_000 && SAFE_CLIENT_DATA_IMAGE_RE.test(trimmed);
  }
  if (trimmed.length > 2048) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  return /^https?:\/\//i.test(trimmed);
}

function compressImageFile(file: File, maxWidth = 800, quality = 0.85): Promise<string> {
  if (file.type === 'image/svg+xml' || !file.type.startsWith('image/')) {
    return Promise.reject(new Error('Unsupported image format'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new window.Image();
      img.onload = () => {
        const MAX_DATA_URL_LEN = 75_000;
        let targetWidth = maxWidth;
        let currentQuality = quality;
        for (let attempt = 0; attempt < 6; attempt++) {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;
          if (width > targetWidth || height > targetWidth) {
            if (width > height) {
              height = Math.round((height * targetWidth) / width);
              width = targetWidth;
            } else {
              width = Math.round((width * targetWidth) / height);
              height = targetWidth;
            }
          }
          canvas.width = Math.max(1, width);
          canvas.height = Math.max(1, height);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Canvas context unavailable'));
            return;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', currentQuality);
          if (dataUrl.length <= MAX_DATA_URL_LEN) {
            resolve(dataUrl);
            return;
          }
          currentQuality = Math.max(0.45, currentQuality - 0.12);
          targetWidth = Math.round(targetWidth * 0.8);
        }
        reject(new Error('Image exceeds size limit even after compression'));
      };
      img.onerror = reject;
      img.src = e.target?.result as string;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

let activeFormattingLanguage: Language = 'ar';
const money = {
  format: (amount: number) => formatCurrency(amount, activeFormattingLanguage),
};

const getTodayCairo = () => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};


const LanguageContext = createContext<{
  language: Language;
  setLanguage: (language: Language) => void;
  t: (key: CopyKey) => string;
  formatMoney: (amount: number) => string;
} | null>(null);

function useLanguage() {
  const context = useContext(LanguageContext);
  if (!context) throw new Error('useLanguage must be used within LanguageProvider');
  return context;
}

function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<Language>(() => {
    try {
      const saved = localStorage.getItem('eid-sweets-language');
      return saved === 'en' ? 'en' : 'ar';
    } catch {
      return 'ar';
    }
  });
  activeFormattingLanguage = language;
  const setLanguage = (next: Language) => {
    activeFormattingLanguage = next;
    try {
      localStorage.setItem('eid-sweets-language', next);
    } catch {}
    setLanguageState(next);
  };
  useEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  }, [language]);
  const t = (key: CopyKey) => copy[language][key];
  const formatMoney = (amount: number) => formatCurrency(amount, language);
  return <LanguageContext.Provider value={{ language, setLanguage, t, formatMoney }}>{children}</LanguageContext.Provider>;
}

type ExtendedStaffAccess = ApiStaffAccess & {
  name?: string;
  username?: string;
};

const StaffAccessContext = createContext<ExtendedStaffAccess | null>(null);

function useStaffAccess() {
  const context = useContext(StaffAccessContext);
  if (!context) throw new Error('useStaffAccess must be used within StaffAccessProvider');
  return context;
}

function hasPermission(access: ExtendedStaffAccess, permission: StaffPermission) {
  return access.role === 'owner' || access.permissions.includes(permission);
}

function StaffAccessProvider({ access, children }: { access: ExtendedStaffAccess; children: ReactNode }) {
  return <StaffAccessContext.Provider value={access}>{children}</StaffAccessContext.Provider>;
}

function LanguageToggle() {
  const { language, setLanguage, t } = useLanguage();
  return (
    <button
      type="button"
      data-testid="button-language-toggle"
      onClick={() => setLanguage(language === 'ar' ? 'en' : 'ar')}
      className="rounded-xl border border-border px-2 py-1.5 sm:px-3 sm:py-2 text-[11px] sm:text-xs font-bold text-muted-foreground hover:bg-muted transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <span className="hidden sm:inline">{t('language')}</span>
      <span className="sm:hidden">{language === 'ar' ? 'EN' : 'عربي'}</span>
    </button>
  );
}

const statusLabels: Record<string, string> = {
  pending: 'New request',
  accepted: 'Accepted',
  rejected: 'Declined',
  preparing: 'In the kitchen',
  ready: 'Ready for pickup',
  delivered: 'Collected',
};
const statusLabelsAr: Record<string, string> = {
  pending: 'طلب جديد',
  accepted: 'تم القبول',
  rejected: 'مرفوض',
  preparing: 'في التجهيز',
  ready: 'جاهز للاستلام',
  delivered: 'تم الاستلام',
};
const getStatusLabel = (status: string, language: Language) => (language === 'ar' ? statusLabelsAr[status] : statusLabels[status]) || status;
const statusTone: Record<string, string> = {
  pending: 'bg-[hsl(38_74%_63%/0.2)] text-[hsl(164_31%_18%)]',
  accepted: 'bg-[hsl(153_28%_48%/0.15)] text-[hsl(153_38%_30%)]',
  rejected: 'bg-[hsl(3_58%_48%/0.12)] text-[hsl(3_58%_42%)]',
  preparing: 'bg-[hsl(207_42%_88%)] text-[hsl(207_42%_30%)]',
  ready: 'bg-[hsl(34_65%_48%/0.18)] text-[hsl(34_65%_35%)]',
  delivered: 'bg-[hsl(164_31%_18%/0.1)] text-[hsl(164_31%_28%)]',
};
const unitLabels: Record<string, string> = {
  kilo: 'kg',
  half_kilo: '0.5 kg',
  quarter_kilo: '0.25 kg',
  box: 'box',
  piece: 'piece',
  amount: 'EGP',
};
const unitLabelsAr: Record<string, string> = {
  kilo: 'كيلو',
  half_kilo: 'نصف كيلو',
  quarter_kilo: 'ربع كيلو',
  box: 'علبة',
  piece: 'قطعة',
  amount: 'ج.م.',
};
const getUnitLabel = (unit: string, language: Language) => (language === 'ar' ? unitLabelsAr[unit] : unitLabels[unit]) || unit;

const paymentMethodLabelsAr: Record<string, string> = {
  cash: 'كاش / نقدًا',
  instapay: 'إنستاباي / InstaPay',
  vodafone_cash: 'فودافون كاش / محفظة',
  card: 'فيزا / بطاقة بنكية',
};
const paymentMethodLabelsEn: Record<string, string> = {
  cash: 'Cash',
  instapay: 'InstaPay',
  vodafone_cash: 'Vodafone Cash',
  card: 'Card',
};
const getPaymentMethodLabel = (method: string | undefined, language: Language) => {
  const m = method || 'cash';
  return (language === 'ar' ? paymentMethodLabelsAr[m] : paymentMethodLabelsEn[m]) || m;
};

const paymentStatusLabelsAr: Record<string, string> = {
  unpaid: 'غير مدفوع',
  partially_paid: 'عربون مسدد',
  paid: 'مدفوع بالكامل',
};
const paymentStatusLabelsEn: Record<string, string> = {
  unpaid: 'Unpaid',
  partially_paid: 'Deposit Paid',
  paid: 'Fully Paid',
};
const getPaymentStatusLabel = (status: string | undefined, language: Language) => {
  const s = status || 'unpaid';
  return (language === 'ar' ? paymentStatusLabelsAr[s] : paymentStatusLabelsEn[s]) || s;
};

function Logo({ light = false }: { light?: boolean }) {
  const { language } = useLanguage();
  return (
    <div className="flex items-center gap-1.5 sm:gap-3 shrink-0" data-testid="brand-mark">
      <div className={`relative grid size-8 sm:size-10 place-items-center rounded-[12px] sm:rounded-[14px] shrink-0 ${light ? 'bg-[hsl(38_74%_63%)] text-[hsl(164_31%_18%)]' : 'bg-[hsl(164_31%_18%)] text-[hsl(38_74%_63%)]'}`}>
        <Sparkles size={16} strokeWidth={2.2} className="sm:size-[18px]" />
        <span className="absolute -right-0.5 -top-0.5 sm:-right-1 sm:-top-1 size-2 rounded-full bg-[hsl(9_54%_63%)]" />
      </div>
      <div>
        <p dir="rtl" className={`font-display text-sm sm:text-lg leading-none whitespace-nowrap ${light ? 'text-[hsl(39_45%_94%)]' : 'text-[hsl(164_31%_18%)]'}`}>حلويات فتوح</p>
        <p dir={language === 'ar' ? 'rtl' : 'ltr'} className={`mt-0.5 sm:mt-1 text-[9px] sm:text-[10px] font-bold ${light ? 'text-[hsl(39_18%_69%)]' : 'text-[hsl(164_14%_46%)]'}`}>{language === 'ar' ? 'حلويات العيد' : 'Eid sweets'}</p>
      </div>
    </div>
  );
}

function PageLoader({ label = 'Bringing up the counter' }: { label?: string }) {
  const { t } = useLanguage();
  return <div className="flex min-h-[280px] flex-col items-center justify-center gap-4 text-sm text-muted-foreground"><div className="skeleton h-2 w-32 rounded-full" /><div className="skeleton h-2 w-24 rounded-full" /><span>{label === 'Bringing up the counter' ? t('loading') : label}</span></div>;
}

function useEscapeKey(enabled: boolean, onEscape: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onEscape();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, onEscape]);
}

function QueryError({ retry }: { retry?: () => void }) {
  const { t } = useLanguage();
  return <div className="rounded-2xl border border-[hsl(3_58%_48%/0.25)] bg-[hsl(3_58%_48%/0.06)] p-6 text-center"><p className="font-semibold text-[hsl(3_58%_42%)]">{t('cannotReach')}</p><p className="mt-1 text-sm text-muted-foreground">{t('connection')}</p>{retry && <button type="button" data-testid="button-retry" onClick={retry} className="mt-4 inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground hover:bg-primary/90 active:scale-95 transition-all"><RefreshCw size={15} /> {t('retry')}</button>}</div>;
}

function StatusPill({ status }: { status: string }) {
  const { language } = useLanguage();
  return <span data-testid={`status-${status}`} className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-bold ltr:uppercase ltr:tracking-[0.08em] rtl:tracking-normal ${statusTone[status] || statusTone.pending}`}>{getStatusLabel(status, language)}</span>;
}

function ChangePasswordDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { language } = useLanguage();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setError('');
      setSuccess(false);
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEscapeKey(isOpen && !loading, onClose);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (!newPassword || newPassword.length < 6) {
      setError(language === 'ar' ? 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' : 'New password must be at least 6 characters');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(language === 'ar' ? 'كلمتا المرور غير متطابقتين' : 'Passwords do not match');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/staff/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getStaffAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSuccess(true);
        closeTimerRef.current = window.setTimeout(() => {
          onClose();
        }, 1500);
      } else {
        setError(data.error || (language === 'ar' ? 'فشل تغيير كلمة المرور' : 'Failed to change password'));
      }
    } catch {
      setError(language === 'ar' ? 'تعذر الاتصال بالخادم' : 'Failed to reach server');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !loading) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 shadow-2xl">
        <div className="flex items-center justify-between pb-4 border-b border-border">
          <div className="flex items-center gap-3">
            <div className="grid size-10 place-items-center rounded-2xl bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)]">
              <KeyRound size={20} />
            </div>
            <div>
              <h2 className="font-display text-xl font-bold">
                {language === 'ar' ? 'تغيير كلمة المرور' : 'Change Password'}
              </h2>
              <p className="text-xs text-muted-foreground">
                {language === 'ar' ? 'تحديث كلمة مرور الحساب' : 'Update account password'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted disabled:opacity-50"
            aria-label={language === 'ar' ? 'إغلاق' : 'Close'}
          >
            <X size={16} />
          </button>
        </div>

        {success ? (
          <div className="my-8 rounded-2xl bg-[hsl(153_28%_48%/0.15)] p-5 text-center text-sm font-bold text-[hsl(153_38%_30%)] flex flex-col items-center gap-2">
            <Check size={28} className="text-[hsl(153_38%_30%)]" />
            <span>{language === 'ar' ? 'تم تغيير كلمة المرور بنجاح!' : 'Password updated successfully!'}</span>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            {error && (
              <div className="rounded-xl bg-destructive/10 p-3 text-xs font-semibold text-destructive">
                {error}
              </div>
            )}
            <div>
              <label className="block text-xs font-bold text-muted-foreground mb-1.5">
                {language === 'ar' ? 'كلمة المرور الحالية' : 'Current Password'}
              </label>
              <input
                type="password"
                required
                maxLength={128}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="••••••"
                className="w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-muted-foreground mb-1.5">
                {language === 'ar' ? 'كلمة المرور الجديدة' : 'New Password'}
              </label>
              <input
                type="password"
                required
                maxLength={128}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="••••••"
                className="w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-muted-foreground mb-1.5">
                {language === 'ar' ? 'تأكيد كلمة المرور الجديدة' : 'Confirm New Password'}
              </label>
              <input
                type="password"
                required
                maxLength={128}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="••••••"
                className="w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                disabled={loading}
                onClick={onClose}
                className="flex-1 rounded-xl border border-border py-2.5 text-xs font-bold text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {language === 'ar' ? 'إلغاء' : 'Cancel'}
              </button>
              <button
                type="submit"
                disabled={loading}
                className="flex-1 rounded-xl bg-primary py-2.5 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {loading && <Loader2 size={14} className="animate-spin" />}
                {language === 'ar' ? 'حفظ كلمة المرور' : 'Save Password'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function HijriSettingsDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { language } = useLanguage();
  const [offset, setOffset] = useHijriOffset();
  const [tempOffset, setTempOffset] = useState(offset);

  useEffect(() => {
    if (isOpen) {
      setTempOffset(offset);
    }
  }, [isOpen, offset]);

  useEscapeKey(isOpen, onClose);

  if (!isOpen) return null;

  const todayIso = getTodayCairoIso();
  const previewDual = formatDualDate(todayIso, language, tempOffset);

  const handleSave = () => {
    setOffset(tempOffset);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
        <div className="flex items-center justify-between pb-4 border-b border-border">
          <div className="flex items-center gap-3">
            <div className="grid size-10 place-items-center rounded-2xl bg-[hsl(38_74%_63%/0.2)] text-[hsl(38_74%_50%)]">
              <Moon size={20} />
            </div>
            <div>
              <h2 className="font-display text-xl font-bold">
                {language === 'ar' ? 'ضبط رؤية هلال العيد' : 'Moon Sighting Adjustment'}
              </h2>
              <p className="text-xs text-muted-foreground">
                {language === 'ar' ? 'توافق التقويم الهجري مع دار الإفتاء المصرية' : 'Align Hijri calendar with Dar Al-Ifta sighting'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted transition-colors"
            aria-label="إغلاق"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-5 space-y-5 text-sm">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {language === 'ar'
              ? 'يتم حساب التقويم الهجري فلكياً بأعلى دقة. عند إعلان دار الإفتاء رسمياً ثبوت رؤية الهلال، يمكنك تقديم أو تأخير التقويم بيوم واحد ليتوافق المتجر وقوائم المعمل وحجوزات العملاء فوراً مع الرؤية الشرعية دون أي مساس بقواعد البيانات.'
              : 'The Hijri calendar is astronomically computed. Once official crescent sighting is announced by religious authorities, you can shift the calendar by ±1 day to immediately align customer bookings and kitchen sheets.'}
          </p>

          {/* Current Preview Card */}
          <div className="rounded-2xl border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.08)] p-4 text-center">
            <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              {language === 'ar' ? 'معاينة تاريخ اليوم بالتعديل الحالي:' : 'Today Preview with Active Offset:'}
            </span>
            <p className="mt-1.5 font-display text-base sm:text-lg font-bold text-foreground">
              🌙 {previewDual}
            </p>
          </div>

          {/* Stepper Buttons */}
          <div>
            <label className="block text-xs font-bold mb-2">
              {language === 'ar' ? 'إزاحة الرؤية الشرعية:' : 'Sighting Day Offset:'}
            </label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setTempOffset(-1)}
                className={`flex flex-col items-center justify-center rounded-xl border p-3 font-bold transition-all ${
                  tempOffset === -1
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                    : 'border-border bg-card text-foreground hover:bg-muted'
                }`}
              >
                <span className="text-sm">-1 {language === 'ar' ? 'يوم' : 'day'}</span>
                <span className="text-[10px] opacity-80 mt-0.5">
                  {language === 'ar' ? 'تأخير يوم' : 'Delay 1 day'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setTempOffset(0)}
                className={`flex flex-col items-center justify-center rounded-xl border p-3 font-bold transition-all ${
                  tempOffset === 0
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                    : 'border-border bg-card text-foreground hover:bg-muted'
                }`}
              >
                <span className="text-sm">0 {language === 'ar' ? 'يوم' : 'days'}</span>
                <span className="text-[10px] opacity-80 mt-0.5">
                  {language === 'ar' ? 'فلكي افتراضي' : 'Default Umm al-Qura'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setTempOffset(1)}
                className={`flex flex-col items-center justify-center rounded-xl border p-3 font-bold transition-all ${
                  tempOffset === 1
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                    : 'border-border bg-card text-foreground hover:bg-muted'
                }`}
              >
                <span className="text-sm">+1 {language === 'ar' ? 'يوم' : 'day'}</span>
                <span className="text-[10px] opacity-80 mt-0.5">
                  {language === 'ar' ? 'تقديم يوم' : 'Advance 1 day'}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="mt-6 flex justify-end gap-2 border-t border-border pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-border px-4 py-2.5 text-xs font-bold text-muted-foreground hover:bg-muted transition-colors"
          >
            {language === 'ar' ? 'إلغاء' : 'Cancel'}
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="rounded-xl bg-primary px-5 py-2.5 text-xs font-bold text-primary-foreground hover:opacity-90 transition-opacity shadow-sm"
          >
            {language === 'ar' ? 'حفظ وتطبيق فوراً' : 'Save & Apply'}
          </button>
        </div>
      </div>
    </div>
  );
}

function QuickOrderPosModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { language, t } = useLanguage();
  const access = useStaffAccess();
  const queryClient = useQueryClient();
  const categoriesQuery = useListCategories({
    query: {
      queryKey: getListCategoriesQueryKey(),
      staleTime: 5_000,
    },
  });
  const createOrder = useCreateOrder();

  const [search, setSearch] = useState('');
  const [filterUnit, setFilterUnit] = useState<'all' | 'kilo' | 'box' | 'piece' | 'amount'>('all');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [posCustomAmounts, setPosCustomAmounts] = useState<Record<number, string>>({});
  const [deliveryMethod, setDeliveryMethod] = useState<'pickup' | 'delivery'>('pickup');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'instapay' | 'card' | 'vodafone_cash'>('cash');
  const [receivedCash, setReceivedCash] = useState('');
  const [notes, setNotes] = useState('');
  const [mobilePosTab, setMobilePosTab] = useState<'catalog' | 'ticket'>('catalog');
  const [lastCompletedOrder, setLastCompletedOrder] = useState<Order | null>(null);
  const [printingOrder, setPrintingOrder] = useState<Order | null>(null);
  const [posError, setPosError] = useState('');

  // Close on Escape unless pending
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !createOrder.isPending) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, createOrder.isPending]);

  useEffect(() => {
    if (!printingOrder) return;
    const handleAfterPrint = () => {
      setPrintingOrder(null);
    };
    window.addEventListener('afterprint', handleAfterPrint);
    const timer = window.setTimeout(() => {
      window.print();
    }, 100);
    return () => {
      window.removeEventListener('afterprint', handleAfterPrint);
      window.clearTimeout(timer);
    };
  }, [printingOrder]);

  // Reset draft & completion state on fresh open
  useEffect(() => {
    if (isOpen) {
      setLastCompletedOrder(null);
      setMobilePosTab('catalog');
      setPrintingOrder(null);
      setSearch('');
      setFilterUnit('all');
      setCart({});
      setCustomerPhone('');
      setNotes('');
      setReceivedCash('');
      setDeliveryMethod('pickup');
      setDeliveryAddress('');
      setPosError('');
    }
  }, [isOpen]);

  const activeCategories = useMemo(() => {
    return Array.isArray(categoriesQuery.data)
      ? categoriesQuery.data.filter((c) => c.isActive !== false)
      : [];
  }, [categoriesQuery.data]);

  const filteredCategories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeCategories.filter((cat) => {
      if (filterUnit !== 'all' && cat.unit !== filterUnit) return false;
      if (q && !cat.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [activeCategories, filterUnit, search]);

  const cartLines = useMemo(() => {
    const lines: Array<{
      categoryId: number;
      category: Category;
      unit: 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount';
      quantity: number;
      unitPrice: number;
      subtotal: number;
      key: string;
    }> = [];
    for (const [key, qty] of Object.entries(cart)) {
      if (qty <= 0) continue;
      const [idStr, unit] = key.split(':') as [
        string,
        'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount',
      ];
      const cat = activeCategories.find((c) => c.id === Number(idStr));
      if (!cat) continue;
      const unitPrice =
        unit === 'amount'
          ? 1
          : unit === 'half_kilo'
            ? getHalfKiloPrice(cat)
            : unit === 'quarter_kilo'
              ? getQuarterKiloPrice(cat)
              : cat.pricePerUnit;
      lines.push({
        categoryId: cat.id,
        category: cat,
        unit,
        quantity: qty,
        unitPrice,
        subtotal: Number((qty * unitPrice).toFixed(2)),
        key,
      });
    }
    return lines;
  }, [cart, activeCategories]);

  const totalPrice = useMemo(() => cartLines.reduce((sum, line) => sum + line.subtotal, 0), [cartLines]);
  const totalItemsCount = useMemo(
    () => cartLines.reduce((sum, line) => sum + (line.unit === 'amount' ? 1 : line.quantity), 0),
    [cartLines],
  );

  const numReceived = parseFloat(receivedCash) || 0;
  const changeDue = Math.max(0, numReceived - totalPrice);

  const add = (id: number, unit: string, delta: number) => {
    const key = `${id}:${unit}`;
    setPosError('');
    const cat = activeCategories.find((c) => c.id === id);
    const maxAvail =
      unit === 'amount'
        ? 50000
        : cat
          ? unit === 'half_kilo'
            ? (cat.availableHalfKiloStock ?? cat.halfKiloStock ?? 0)
            : unit === 'quarter_kilo'
              ? (cat.availableQuarterKiloStock ?? cat.quarterKiloStock ?? 0)
              : (cat.availableStock ?? cat.stockQuantity)
          : Infinity;
    setCart((curr) => {
      const nextRaw = Math.max(0, Number(((curr[key] || 0) + delta).toFixed(2)));
      const next = delta > 0 ? Math.min(nextRaw, Math.max(0, maxAvail)) : nextRaw;
      if (next <= 0) {
        const nextMap = { ...curr };
        delete nextMap[key];
        return nextMap;
      }
      return { ...curr, [key]: next };
    });
  };

  const removeLine = (key: string) => {
    setCart((curr) => {
      const nextMap = { ...curr };
      delete nextMap[key];
      return nextMap;
    });
  };

  const clearTicket = () => {
    setCart({});
    setReceivedCash('');
    setPosError('');
  };

  const handleCheckout = async () => {
    if (cartLines.length === 0 || createOrder.isPending) return;
    setPosError('');
    if (deliveryMethod === 'delivery' && deliveryAddress.trim().length < 5) {
      setPosError(
        language === 'ar'
          ? 'يرجى إدخال عنوان التوصيل بالتفصيل (5 أحرف على الأقل).'
          : 'Please enter a detailed delivery address (at least 5 characters).',
      );
      return;
    }
    const finalPhone = customerPhone.trim() || '01000000000';
    const todayStr = getTodayCairo();

    try {
      const roundedChangeDue = Number(changeDue.toFixed(2));
      const orderNotes = notes.trim()
        ? notes.trim()
        : paymentMethod === 'cash' && numReceived > totalPrice
        ? `كاشير مباشر - مستلم: ${numReceived} ج - باقي: ${roundedChangeDue} ج`
        : 'طلب كاشير مباشر';

      const result = await createOrder.mutateAsync({
        data: {
          customerName: 'عميل مباشر',
          phoneNumber: finalPhone,
          pickupDate: todayStr,
          pickupTime: deliveryMethod === 'delivery' ? 'توصيل فوري (كاشير)' : 'استلام فوري (كاشير)',
          deliveryMethod,
          deliveryAddress: deliveryMethod === 'delivery' ? deliveryAddress.trim() : null,
          paymentMethod,
          paymentStatus: 'paid',
          depositAmount: Number(totalPrice.toFixed(2)),
          createdBy: 'admin',
          status: 'delivered',
          notes: orderNotes,
          items: cartLines.map((line) => ({
            categoryId: line.categoryId,
            quantity: line.quantity,
            unit: line.unit,
          })),
        },
      });

      playOrderChime();
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetDashboardAnalyticsQueryKey() });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });

      setLastCompletedOrder(result);
      setPrintingOrder(result);
      setCart({});
      setCustomerPhone('');
      setNotes('');
      setReceivedCash('');
      setDeliveryMethod('pickup');
      setDeliveryAddress('');
    } catch (err) {
      setPosError(
        extractCleanApiError(
          err,
          language === 'ar'
            ? 'تعذر إتمام الطلب الفوري. يرجى التحقق من توفر المخزون.'
            : 'Failed to complete quick order. Please check stock availability.',
        ),
      );
    }
  };

  const getUnitBadge = (unit: string) => {
    if (unit === 'half_kilo') return language === 'ar' ? '½ كجم' : '0.5 kg';
    if (unit === 'quarter_kilo') return language === 'ar' ? '¼ كجم' : '0.25 kg';
    if (unit === 'kilo') return language === 'ar' ? 'كجم' : '1 kg';
    if (unit === 'box') return language === 'ar' ? 'علبة' : 'Box';
    if (unit === 'piece') return language === 'ar' ? 'قطعة' : 'Pc';
    if (unit === 'amount') return language === 'ar' ? 'ج.م.' : 'EGP';
    return unit;
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !createOrder.isPending) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-2 sm:p-4 backdrop-blur-sm overflow-hidden"
      dir={language === 'ar' ? 'rtl' : 'ltr'}
    >
      <div className="flex flex-col h-[94vh] max-h-[880px] w-full max-w-6xl rounded-3xl border border-border bg-card shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border bg-muted/40 px-5 py-3.5 shrink-0">
          <div className="flex items-center gap-3">
            <div className="grid size-10 place-items-center rounded-2xl bg-primary text-primary-foreground shadow-sm">
              <Zap size={20} className="fill-current" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-display text-lg sm:text-xl font-bold">{t('quickPosTitle')}</h2>
                <span className="rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2.5 py-0.5 text-[10px] font-bold">
                  {language === 'ar' ? 'تسليم فوري ومباشر' : 'Instant Counter Checkout'}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{t('quickPosSubtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={createOrder.isPending}
            data-testid="button-close-pos-modal"
            onClick={onClose}
            className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
            aria-label={language === 'ar' ? 'إغلاق' : 'Close'}
          >
            <X size={18} />
          </button>
        </div>

        {/* Mobile Tab Switcher for < lg */}
        <div className="flex border-b border-border bg-card p-1.5 lg:hidden shrink-0">
          <button
            type="button"
            data-testid="pos-mobile-tab-catalog"
            onClick={() => setMobilePosTab('catalog')}
            className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all ${mobilePosTab === 'catalog' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:bg-muted'}`}
          >
            {language === 'ar' ? 'قائمة الأصناف' : 'Catalog'}
          </button>
          <button
            type="button"
            data-testid="pos-mobile-tab-ticket"
            onClick={() => setMobilePosTab('ticket')}
            className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 ${mobilePosTab === 'ticket' ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:bg-muted'}`}
          >
            <span>{language === 'ar' ? 'الفاتورة والحساب' : 'Ticket & Checkout'}</span>
            {totalItemsCount > 0 && (
              <span className="rounded-full bg-primary/20 text-primary dark:bg-white/20 dark:text-white px-2 py-0.5 text-[11px] font-mono font-bold">
                {totalItemsCount}
              </span>
            )}
          </button>
        </div>

        {/* Modal Body */}
        <div className="grid grid-cols-1 lg:grid-cols-[1.25fr_1fr] flex-1 overflow-hidden divide-y lg:divide-y-0 lg:divide-x lg:divide-x-reverse divide-border">
          
          {/* Menu Catalog Section */}
          <div className={`flex flex-col h-full overflow-hidden bg-background ${mobilePosTab === 'ticket' ? 'hidden lg:flex' : 'flex'}`}>
            {/* Search & Filter Toolbar */}
            <div className="p-3 border-b border-border flex flex-wrap items-center gap-2 bg-card">
              <div className="relative flex-1 min-w-[160px]">
                <Search size={15} className="absolute left-3 rtl:left-auto rtl:right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  data-testid="pos-search-input"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('searchSweets')}
                  className="w-full rounded-xl bg-muted py-2 pl-9 pr-3 rtl:pl-3 rtl:pr-9 text-xs outline-none focus:ring-2 focus:ring-primary/40 font-medium"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="absolute right-2.5 rtl:right-auto rtl:left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {/* Unit Filter Chips */}
              <div className="flex items-center gap-1 overflow-x-auto">
                {(['all', 'kilo', 'box', 'piece', 'amount'] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => setFilterUnit(u)}
                    className={`rounded-lg px-2.5 py-1.5 text-xs font-bold transition-all whitespace-nowrap ${
                      filterUnit === u
                        ? 'bg-primary text-primary-foreground shadow-xs'
                        : 'bg-muted text-muted-foreground hover:bg-muted/80'
                    }`}
                  >
                    {u === 'all'
                      ? t('allCategories')
                      : u === 'kilo'
                      ? (language === 'ar' ? 'كيلو (وزن)' : 'Kilo')
                      : u === 'box'
                      ? (language === 'ar' ? 'علب' : 'Boxes')
                      : u === 'piece'
                      ? (language === 'ar' ? 'قطع' : 'Pieces')
                      : t('byAmount')}
                  </button>
                ))}
              </div>
            </div>

            {/* Catalog Grid */}
            <div className="flex-1 overflow-y-auto p-3 sm:p-4">
              {filteredCategories.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center text-muted-foreground">
                  <Package size={36} className="text-muted-foreground/40 mb-2" />
                  <p className="text-xs font-semibold">{t('noOrdersView')}</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {filteredCategories.map((cat) => {
                    const isKilo = cat.unit === 'kilo';
                    const quarterEnabled = isKilo && Boolean(cat.quarterKiloEnabled);
                    const regAvail = cat.availableStock ?? cat.stockQuantity;
                    const halfAvail = cat.availableHalfKiloStock ?? cat.halfKiloStock ?? 0;
                    const quarterAvail = cat.availableQuarterKiloStock ?? cat.quarterKiloStock ?? 0;
                    const kiloDisabled = regAvail <= 0 || (cart[`${cat.id}:kilo`] || 0) >= regAvail;
                    const halfDisabled = halfAvail <= 0 || (cart[`${cat.id}:half_kilo`] || 0) >= halfAvail;
                    const quarterDisabled =
                      quarterAvail <= 0 || (cart[`${cat.id}:quarter_kilo`] || 0) >= quarterAvail;
                    const singleDisabled = regAvail <= 0 || (cart[`${cat.id}:${cat.unit}`] || 0) >= regAvail;
                    const isSoldOut = isKilo
                      ? regAvail <= 0 && halfAvail <= 0 && (!quarterEnabled || quarterAvail <= 0)
                      : regAvail <= 0;

                    return (
                      <div
                        key={cat.id}
                        data-testid={`pos-category-card-${cat.id}`}
                        className={`group relative flex flex-col justify-between rounded-2xl border bg-card p-2.5 shadow-xs transition-all hover:border-primary/40 ${
                          isSoldOut ? 'border-destructive/30 bg-destructive/5 opacity-80' : 'border-border'
                        }`}
                      >
                        <div>
                          <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-muted">
                            <img
                              src={cat.imageUrl || getCategoryFallbackImage(cat.name)}
                              alt={cat.name}
                              className="h-full w-full object-cover transition-transform group-hover:scale-105"
                              loading="lazy"
                            />
                            {isSoldOut && (
                              <span className="absolute inset-x-0 bottom-0 bg-destructive/90 text-destructive-foreground text-[10px] font-bold text-center py-0.5">
                                {t('soldOut')}
                              </span>
                            )}
                          </div>
                          <h4 className="mt-2 text-xs font-bold text-foreground line-clamp-1" title={cat.name}>
                            {cat.name}
                          </h4>
                          <div className="mt-1 flex items-center justify-between text-[11px]">
                            <span className="font-mono-ui font-bold text-primary">
                              {cat.unit === 'amount'
                                ? cat.pricePerUnit > 0
                                  ? `${language === 'ar' ? 'حد أدنى' : 'Min'} ${money.format(cat.pricePerUnit)}`
                                  : t('byAmount')
                                : money.format(cat.pricePerUnit)}
                            </span>
                            <span className="text-[10px] text-muted-foreground font-medium">
                              {cat.unit === 'amount'
                                ? regAvail > 0
                                  ? t('available')
                                  : t('unavailable')
                                : isKilo
                                  ? `${regAvail} ${t('kiloUnit')}`
                                  : `${regAvail} ${getUnitBadge(cat.unit)}`}
                            </span>
                          </div>
                        </div>

                        {/* Quick Add Buttons */}
                        {isKilo ? (
                          <div className={`mt-2.5 grid gap-1.5 ${quarterEnabled ? 'grid-cols-3' : 'grid-cols-2'}`}>
                            <button
                              type="button"
                              disabled={kiloDisabled}
                              data-testid={`pos-add-kilo-${cat.id}`}
                              onClick={() => add(cat.id, 'kilo', 1)}
                              className="flex items-center justify-center gap-1 rounded-xl bg-primary/10 hover:bg-primary hover:text-primary-foreground py-1.5 text-[11px] font-bold text-primary transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                              title={t('quickAddKilo')}
                            >
                              <Plus size={12} />
                              <span>{t('quickAddKilo')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={halfDisabled}
                              data-testid={`pos-add-half-kilo-${cat.id}`}
                              onClick={() => add(cat.id, 'half_kilo', 1)}
                              className="flex items-center justify-center gap-1 rounded-xl bg-muted hover:bg-primary hover:text-primary-foreground py-1.5 text-[11px] font-bold text-foreground transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                              title={t('quickAddHalfKilo')}
                            >
                              <Plus size={12} />
                              <span>{t('quickAddHalfKilo')}</span>
                            </button>
                            {quarterEnabled && (
                              <button
                                type="button"
                                disabled={quarterDisabled}
                                data-testid={`pos-add-quarter-kilo-${cat.id}`}
                                onClick={() => add(cat.id, 'quarter_kilo', 1)}
                                className="flex items-center justify-center gap-1 rounded-xl bg-amber-500/15 hover:bg-amber-600 hover:text-white py-1.5 text-[11px] font-bold text-amber-700 dark:text-amber-300 transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                                title={t('quickAddQuarterKilo')}
                              >
                                <Plus size={12} />
                                <span>{t('quickAddQuarterKilo')}</span>
                              </button>
                            )}
                          </div>
                        ) : cat.unit === 'amount' ? (
                          <div className="mt-2.5 space-y-1.5">
                            <div className="grid grid-cols-3 gap-1">
                              {[50, 100, 200].map((preset) => (
                                <button
                                  key={preset}
                                  type="button"
                                  disabled={regAvail <= 0 || preset < cat.pricePerUnit}
                                  data-testid={`pos-add-amount-${cat.id}-${preset}`}
                                  onClick={() => add(cat.id, 'amount', preset)}
                                  className="rounded-lg bg-primary/10 hover:bg-primary hover:text-primary-foreground py-1 text-[10px] font-bold text-primary transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                                >
                                  +{preset}
                                </button>
                              ))}
                            </div>
                            <div className="flex items-center gap-1">
                              <input
                                type="number"
                                min={Math.max(1, cat.pricePerUnit)}
                                step="1"
                                disabled={regAvail <= 0}
                                value={posCustomAmounts[cat.id] ?? ''}
                                onChange={(e) =>
                                  setPosCustomAmounts((prev) => ({ ...prev, [cat.id]: e.target.value }))
                                }
                                placeholder={t('amountUnit')}
                                className="w-full min-w-0 rounded-lg border border-input bg-background px-2 py-1 text-[11px] outline-none focus:border-primary disabled:opacity-40"
                              />
                              <button
                                type="button"
                                disabled={regAvail <= 0}
                                onClick={() => {
                                  const raw = Number(normalizeDigitsToAscii(posCustomAmounts[cat.id] || ''));
                                  const minAmt = Math.max(1, cat.pricePerUnit);
                                  if (!Number.isFinite(raw) || raw < minAmt) {
                                    setPosError(
                                      language === 'ar'
                                        ? `الحد الأدنى لـ "${cat.name}" هو ${minAmt} ج.م.`
                                        : `Minimum for "${cat.name}" is ${minAmt} EGP.`,
                                    );
                                    return;
                                  }
                                  add(cat.id, 'amount', Number(raw.toFixed(2)));
                                  setPosCustomAmounts((prev) => ({ ...prev, [cat.id]: '' }));
                                }}
                                className="shrink-0 rounded-lg bg-primary px-2 py-1 text-[11px] font-bold text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                              >
                                +
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={singleDisabled}
                            data-testid={`pos-add-${cat.unit}-${cat.id}`}
                            onClick={() => add(cat.id, cat.unit, 1)}
                            className="mt-2.5 flex items-center justify-center gap-1 rounded-xl bg-primary/10 hover:bg-primary hover:text-primary-foreground py-1.5 text-[11px] font-bold text-primary transition-all active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                          >
                            <Plus size={12} />
                            <span>{cat.unit === 'box' ? t('quickAddBox') : t('quickAddPiece')}</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Ticket & Checkout Section */}
          <div className={`flex flex-col h-full overflow-hidden bg-card/60 ${mobilePosTab === 'catalog' ? 'hidden lg:flex' : 'flex'}`}>
            {lastCompletedOrder ? (
              /* Success Panel */
              <div className="flex flex-col items-center justify-center h-full p-6 text-center animate-in fade-in duration-200">
                <div className="grid size-16 place-items-center rounded-3xl bg-emerald-500/15 text-emerald-600 mb-4">
                  <Check size={32} />
                </div>
                <h3 className="font-display text-2xl font-bold text-foreground">
                  {t('orderCompletedSuccessfully')}
                </h3>
                <div className="mt-2 flex items-center justify-center gap-2">
                  <span className="font-mono text-lg font-black text-primary bg-primary/10 px-4 py-1.5 rounded-full shadow-xs">
                    #{lastCompletedOrder.orderNumber}
                  </span>
                  {lastCompletedOrder.orderNumber.includes('-') && (
                    <span className="text-[11px] font-bold text-amber-600 dark:text-amber-400 bg-amber-500/15 px-2.5 py-1 rounded-full border border-amber-500/20">
                      {language === 'ar'
                        ? `دورة ${lastCompletedOrder.orderNumber.split('-')[1]}`
                        : `Cycle ${lastCompletedOrder.orderNumber.split('-')[1]}`}
                    </span>
                  )}
                </div>
                <div className="mt-4 w-full max-w-sm rounded-2xl border border-border bg-card p-4 text-xs space-y-2">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('customer')}:</span>
                    <strong className="text-foreground">{lastCompletedOrder.customerName}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('receiptPhone')}:</span>
                    <strong dir="ltr" className="font-mono">{lastCompletedOrder.phoneNumber}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('paymentMethod')}:</span>
                    <strong>{lastCompletedOrder.paymentMethod || 'cash'}</strong>
                  </div>
                  <div className="flex justify-between border-t border-border pt-2 text-sm">
                    <span className="font-bold">{t('grandTotal')}:</span>
                    <strong className="font-mono text-primary font-bold">{money.format(lastCompletedOrder.totalPrice)}</strong>
                  </div>
                </div>

                <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    data-testid="pos-reprint-btn"
                    onClick={() => {
                      setPrintingOrder(lastCompletedOrder);
                    }}
                    className="inline-flex items-center gap-2 rounded-xl border border-border bg-muted px-4 py-2.5 text-xs font-bold text-foreground hover:bg-muted/80 transition-all"
                  >
                    <Printer size={15} />
                    <span>{t('reprintReceipt')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="pos-new-order-btn"
                    onClick={() => {
                      setLastCompletedOrder(null);
      setMobilePosTab('catalog');
                      setPrintingOrder(null);
                      setCustomerPhone('');
                      setReceivedCash('');
                      setNotes('');
                      setCart({});
                    }}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-xs font-bold text-primary-foreground hover:bg-primary/90 shadow-sm transition-all"
                  >
                    <Plus size={15} />
                    <span>{t('newQuickOrder')}</span>
                  </button>
                </div>
              </div>
            ) : (
              /* Active Order Ticket */
              <div className="flex flex-col h-full overflow-hidden">
                {/* Ticket Header */}
                <div className="p-3.5 border-b border-border flex items-center justify-between bg-card shrink-0">
                  <div className="flex items-center gap-2">
                    <ShoppingBag size={16} className="text-primary" />
                    <span className="font-bold text-xs">{t('ticketItems')}</span>
                    {totalItemsCount > 0 && (
                      <span className="rounded-full bg-primary/15 text-primary px-2 py-0.5 text-[10px] font-bold">
                        {totalItemsCount}
                      </span>
                    )}
                  </div>
                  {cartLines.length > 0 && (
                    <button
                      type="button"
                      data-testid="pos-clear-ticket-btn"
                      onClick={clearTicket}
                      className="text-[11px] font-bold text-destructive hover:underline flex items-center gap-1"
                    >
                      <Trash2 size={12} />
                      <span>{t('clearTicket')}</span>
                    </button>
                  )}
                </div>

                {/* Items List (Scrollable) */}
                <div className="flex-1 overflow-y-auto p-3 space-y-2">
                  {cartLines.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-48 text-center text-muted-foreground p-4">
                      <ShoppingBag size={32} className="text-muted-foreground/30 mb-2" />
                      <p className="text-xs font-semibold max-w-[200px] leading-relaxed">
                        {t('emptyTicket')}
                      </p>
                    </div>
                  ) : (
                    cartLines.map((line) => (
                      <div
                        key={line.key}
                        data-testid={`pos-cart-line-${line.key}`}
                        className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-card p-2 text-xs shadow-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-bold text-foreground truncate">{line.category.name}</p>
                          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground mt-0.5">
                            <span className="rounded-md bg-muted px-1.5 py-0.5 font-bold">
                              {line.unit === 'amount' ? t('byAmount') : getUnitBadge(line.unit)}
                            </span>
                            {line.unit !== 'amount' && (
                              <>
                                <span>×</span>
                                <span className="font-mono">{money.format(line.unitPrice)}</span>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Stepper */}
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => add(line.categoryId, line.unit, line.unit === 'amount' ? -10 : -1)}
                            className="size-6 grid place-items-center rounded-lg border border-border bg-muted hover:bg-muted/80 text-foreground transition-all active:scale-95"
                          >
                            <Minus size={11} />
                          </button>
                          <span className="min-w-[20px] text-center font-mono font-bold text-xs">
                            {line.quantity}
                          </span>
                          <button
                            type="button"
                            onClick={() => add(line.categoryId, line.unit, line.unit === 'amount' ? 10 : 1)}
                            className="size-6 grid place-items-center rounded-lg border border-border bg-muted hover:bg-muted/80 text-foreground transition-all active:scale-95"
                          >
                            <Plus size={11} />
                          </button>
                        </div>

                        {/* Subtotal & Delete */}
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono font-bold text-xs text-foreground min-w-[55px] text-left rtl:text-right">
                            {money.format(line.subtotal)}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeLine(line.key)}
                            className="text-muted-foreground hover:text-destructive p-1 rounded-md transition-colors"
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Footer Controls & Checkout */}
                <div className="border-t border-border bg-card p-3.5 space-y-3 shrink-0">
                  {/* Total Display */}
                  <div className="flex items-baseline justify-between border-b border-border pb-2.5">
                    <span className="text-xs font-bold text-muted-foreground">{t('grandTotal')}:</span>
                    <span className="font-mono text-xl sm:text-2xl font-bold text-primary">
                      {money.format(totalPrice)}
                    </span>
                  </div>

                  {/* Fulfillment Toggle (Pickup vs Delivery) */}
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        data-testid="pos-fulfillment-pickup"
                        onClick={() => {
                          setDeliveryMethod('pickup');
                          setDeliveryAddress('');
                        }}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border py-1.5 px-2 text-[11px] font-bold transition-all ${
                          deliveryMethod === 'pickup'
                            ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                            : 'border-border bg-muted/60 text-muted-foreground hover:bg-muted'
                        }`}
                      >
                        <Store size={12} />
                        <span>{t('storePickup')}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="pos-fulfillment-delivery"
                        onClick={() => setDeliveryMethod('delivery')}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border py-1.5 px-2 text-[11px] font-bold transition-all ${
                          deliveryMethod === 'delivery'
                            ? 'border-amber-600 bg-amber-600 text-white shadow-xs'
                            : 'border-border bg-muted/60 text-muted-foreground hover:bg-muted'
                        }`}
                      >
                        <Truck size={12} />
                        <span>{t('homeDelivery')}</span>
                      </button>
                    </div>
                    {deliveryMethod === 'delivery' && (
                      <textarea
                        data-testid="pos-delivery-address-input"
                        rows={2}
                        maxLength={300}
                        value={deliveryAddress}
                        onChange={(e) => setDeliveryAddress(e.target.value)}
                        placeholder={t('deliveryAddressPlaceholder')}
                        className="w-full resize-none rounded-xl bg-muted px-3 py-1.5 text-xs outline-none focus:ring-2 focus:ring-primary/40"
                      />
                    )}
                  </div>

                  {/* Customer Phone & Shortcut */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[11px] font-bold text-muted-foreground">
                        {t('enterPhoneForTicket')}
                      </label>
                      <button
                        type="button"
                        onClick={() => setCustomerPhone('01000000000')}
                        className="text-[10px] font-bold text-primary hover:underline"
                      >
                        {t('useCounterPhone')}
                      </button>
                    </div>
                    <div className="flex gap-1.5">
                      <input
                        type="tel"
                        data-testid="pos-phone-input"
                        value={customerPhone}
                        onChange={(e) => setCustomerPhone(e.target.value)}
                        placeholder="01000000000"
                        className="flex-1 rounded-xl bg-muted px-3 py-1.5 text-xs font-mono outline-none focus:ring-2 focus:ring-primary/40"
                      />
                    </div>
                  </div>

                  {/* Payment Method Pills */}
                  <div>
                    <label className="block text-[11px] font-bold text-muted-foreground mb-1">
                      {t('paymentMethod')}:
                    </label>
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          { id: 'cash', label: language === 'ar' ? 'كاش' : 'Cash', icon: Wallet },
                          { id: 'instapay', label: 'InstaPay', icon: DollarSign },
                          { id: 'card', label: language === 'ar' ? 'فيزا' : 'Card', icon: CreditCard },
                          { id: 'vodafone_cash', label: 'V.Cash', icon: Phone },
                        ] as const
                      ).map((pm) => {
                        const Icon = pm.icon;
                        const isSelected = paymentMethod === pm.id;
                        return (
                          <button
                            key={pm.id}
                            type="button"
                            onClick={() => setPaymentMethod(pm.id)}
                            className={`flex flex-col items-center justify-center py-1.5 px-1 rounded-xl border text-[10px] font-bold transition-all ${
                              isSelected
                                ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                                : 'border-border bg-muted/60 text-muted-foreground hover:bg-muted'
                            }`}
                          >
                            <Icon size={12} className="mb-0.5" />
                            <span>{pm.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Cash Calculator (if cash) */}
                  {paymentMethod === 'cash' && (
                    <div className="rounded-xl border border-border/70 bg-muted/30 p-2 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-muted-foreground">{t('amountReceived')}:</span>
                        <input
                          type="number"
                          data-testid="pos-cash-received-input"
                          value={receivedCash}
                          onChange={(e) => setReceivedCash(e.target.value)}
                          placeholder={String(totalPrice)}
                          className="w-24 rounded-lg bg-card border border-border px-2 py-1 text-xs font-mono text-right outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex gap-1">
                          <button
                            type="button"
                            onClick={() => setReceivedCash(String(totalPrice))}
                            className="rounded-md bg-muted px-2 py-0.5 text-[10px] font-bold hover:bg-muted/80"
                          >
                            {t('exactAmount')}
                          </button>
                          {[200, 500, 1000].map((amt) => (
                            <button
                              key={amt}
                              type="button"
                              onClick={() => setReceivedCash(String(amt))}
                              className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-bold hover:bg-muted/80 font-mono"
                            >
                              {amt}
                            </button>
                          ))}
                        </div>
                        {numReceived >= totalPrice && numReceived > 0 && (
                          <div className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            <span>{t('changeDue')}: </span>
                            <span className="font-mono">{money.format(changeDue)}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {posError && (
                    <div
                      data-testid="pos-error-alert"
                      className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
                    >
                      {posError}
                    </div>
                  )}

                  {/* Checkout & Print Button */}
                  <button
                    type="button"
                    data-testid="pos-checkout-btn"
                    onClick={handleCheckout}
                    disabled={
                      cartLines.length === 0 ||
                      createOrder.isPending ||
                      (deliveryMethod === 'delivery' && deliveryAddress.trim().length < 5)
                    }
                    className="w-full flex items-center justify-center gap-2 rounded-xl bg-primary py-3 text-sm font-bold text-primary-foreground shadow-md hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none"
                  >
                    {createOrder.isPending ? (
                      <>
                        <Loader2 size={16} className="animate-spin" />
                        <span>{t('sendingRequest')}</span>
                      </>
                    ) : (
                      <>
                        <Printer size={16} />
                        <span>{t('fulfillAndPrint')}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Hidden Portal for Print */}
      {printingOrder && <PrintableReceipt order={printingOrder} printedByUsername={access.username || access.name} />}
    </div>
  );
}

function AdminShell({ children }: { children: ReactNode }) {
  const [location, setLocation] = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [overridePasswordDialogOpen, setOverridePasswordDialogOpen] = useState(false);
  const [hijriSettingsOpen, setHijriSettingsOpen] = useState(false);
  const [quickPosOpen, setQuickPosOpen] = useState(false);
  const [whatsAppBroadcastOpen, setWhatsAppBroadcastOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const headerMenusRef = useRef<HTMLDivElement>(null);
  const [sightingOffset] = useHijriOffset();
  const { signOut } = useUnifiedAuth();
  const { t, language, setLanguage, formatMoney } = useLanguage();
  const access = useStaffAccess();
  const isOwner = access.role === 'owner';
  const canOrder = hasPermission(access, 'orders');
  const myShiftQuery = useMyActiveShift(!isOwner || canOrder);
  const activeShift = myShiftQuery.data?.activeShift ?? null;
  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [signingOutWithShift, setSigningOutWithShift] = useState(false);

  const displayName = isOwner
    ? (language === 'ar' ? 'مالك المحل الرئيسي' : 'Shop Owner')
    : (access.name || access.username || (language === 'ar' ? 'موظف المحل' : 'Store Staff'));
  const userInitials = (() => {
    const raw = (access.name || access.username || '').trim();
    if (!raw) return 'ST';
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] || ''}${parts[1][0] || ''}`.toUpperCase();
    }
    return raw.slice(0, 2).toUpperCase();
  })();

  const handleEndShiftAndSignOut = async () => {
    if (signingOutWithShift) return;
    setSigningOutWithShift(true);
    try {
      const res = await fetch('/api/shifts/end', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getStaffAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ notes: language === 'ar' ? 'إنهاء تلقائي عند تسجيل الخروج' : 'Ended on sign out' }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to end shift');
      }
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      setSignOutConfirmOpen(false);
      await signOut({ redirectUrl: basePath || '/' });
    } catch (err: any) {
      alert(err?.message || (language === 'ar' ? 'تعذر إنهاء الوردية قبل الخروج.' : 'Failed to end shift before sign out.'));
    } finally {
      setSigningOutWithShift(false);
    }
  };

  const pendingOrdersQuery = useListOrders(
    { status: 'pending' },
    {
      query: {
        enabled: canOrder,
        queryKey: getListOrdersQueryKey({ status: 'pending' }),
        refetchInterval: 15_000,
      },
    },
  );

  const pendingNotifications = useMemo(() => {
    const raw = Array.isArray(pendingOrdersQuery.data) ? pendingOrdersQuery.data : [];
    return [...raw]
      .filter((order) => order.status === 'pending')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [pendingOrdersQuery.data]);

  useEffect(() => {
    const handler = () => setQuickPosOpen(true);
    window.addEventListener('open-quick-pos', handler);
    return () => window.removeEventListener('open-quick-pos', handler);
  }, []);

  useEffect(() => {
    if (!accountMenuOpen && !notificationsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAccountMenuOpen(false);
        setNotificationsOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (target && headerMenusRef.current && !headerMenusRef.current.contains(target)) {
        setAccountMenuOpen(false);
        setNotificationsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [accountMenuOpen, notificationsOpen]);

  const [soundEnabled, setSoundEnabled] = useState(() => {
    try {
      return localStorage.getItem('order_sound_enabled') !== 'false';
    } catch {
      return true;
    }
  });
  const toggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    try {
      localStorage.setItem('order_sound_enabled', String(next));
    } catch {}
    if (next) playOrderChime();
  };

  useEffect(() => {
    if (!activeShift && signOutConfirmOpen) {
      setSignOutConfirmOpen(false);
    }
  }, [activeShift, signOutConfirmOpen]);

  useEscapeKey(signOutConfirmOpen && Boolean(activeShift) && !signingOutWithShift, () => {
    setSignOutConfirmOpen(false);
  });

  const links = [
    { href: '/admin', label: t('overview'), icon: BarChart3, visible: hasPermission(access, 'analytics') },
    { href: '/admin/orders', label: t('orders'), icon: ClipboardList, visible: hasPermission(access, 'orders') },
    { href: '/admin/stock-demand', label: t('stockDemand'), icon: Scale, visible: hasPermission(access, 'inventory') || hasPermission(access, 'orders') },
    { href: '/admin/kitchen', label: language === 'ar' ? 'تشغيل المعمل' : 'Kitchen Sheet', icon: ChefHat, visible: hasPermission(access, 'orders') },
    { href: '/admin/categories', label: t('categoriesStock'), icon: Package, visible: hasPermission(access, 'inventory') },
    { href: '/admin/analytics', label: t('analytics'), icon: TrendingUp, visible: hasPermission(access, 'analytics') },
    { href: '/admin/team', label: t('team'), icon: Users, visible: isOwner },
  ].filter((link) => link.visible);

  const focusRingClass =
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';

  return <div className="min-h-[100dvh] bg-background">
    <aside className={`fixed inset-y-0 start-0 z-40 w-[264px] bg-sidebar text-sidebar-foreground transition-transform duration-200 ease-in-out lg:translate-x-0 ${mobileOpen ? 'translate-x-0 shadow-2xl' : 'max-lg:ltr:-translate-x-full max-lg:rtl:translate-x-full'}`}>
      <div className="flex h-full flex-col justify-between overflow-y-auto px-5 py-5 sidebar-scroll">
        <div>
          <div className="flex items-center justify-between">
            <Logo light />
            <button
              type="button"
              data-testid="button-close-sidebar"
              aria-label={language === 'ar' ? 'إغلاق القائمة الجانبية' : 'Close sidebar'}
              onClick={() => setMobileOpen(false)}
              className="rounded-lg p-2 text-sidebar-foreground/80 hover:bg-sidebar-accent lg:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            >
              <X size={18} />
            </button>
          </div>
          <div className="mt-6 space-y-1">
            <p className="mb-2.5 px-3 text-[11px] font-bold ltr:uppercase ltr:tracking-[0.2em] rtl:tracking-normal text-sidebar-foreground/75">
              {t('workspace')}
            </p>
            {links.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                href={href}
                data-testid={`link-${href.replace('/admin/', '').replace('/admin', 'overview')}`}
                onClick={() => setMobileOpen(false)}
                className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring ${
                  location === href
                    ? 'bg-sidebar-primary text-sidebar-primary-foreground shadow-xs'
                    : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                }`}
              >
                <Icon size={18} />
                <span>{label}</span>
                {href === '/admin/orders' && (
                  <span className="ms-auto rounded-full bg-[hsl(9_54%_55%)] px-2 py-0.5 text-[10px] font-bold text-white">
                    {t('live')}
                  </span>
                )}
              </Link>
            ))}
          </div>
        </div>

        <div className="mt-6 shrink-0 rounded-2xl border border-sidebar-border bg-sidebar-accent p-3.5">
          <div className="flex items-center gap-2 text-sidebar-primary">
            <ShieldCheck size={16} />
            <span className="text-xs font-bold">{t('pickupDesk')}</span>
          </div>
          <p className="mt-1.5 text-xs leading-5 text-sidebar-foreground/80">
            {t('ordersTidy')}
          </p>
          <Link
            href="/"
            data-testid="link-view-shop"
            className="mt-2.5 inline-flex items-center gap-1 text-xs font-bold text-sidebar-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring rounded"
          >
            {t('viewShop')} <ArrowRight size={13} className="rtl:rotate-180" />
          </Link>
        </div>
      </div>
    </aside>
    {mobileOpen && (
      <button
        type="button"
        data-testid="button-sidebar-overlay"
        onClick={() => setMobileOpen(false)}
        className="fixed inset-0 z-30 bg-[hsl(164_31%_18%/0.35)] lg:hidden"
        aria-label={language === 'ar' ? 'إغلاق القائمة الجانبية' : 'Close sidebar'}
      />
    )}
    <div className="lg:ps-[264px]">
      <header className="sticky top-0 z-20 flex min-h-[60px] sm:min-h-[70px] items-center justify-between gap-1.5 sm:gap-4 border-b border-border bg-background/92 px-2.5 py-2 sm:px-4 sm:py-2.5 backdrop-blur lg:px-8">
        <div className="flex shrink-0 sm:min-w-0 sm:flex-1 items-center gap-2 sm:gap-3">
          <button
            type="button"
            data-testid="button-open-sidebar"
            aria-label={language === 'ar' ? 'فتح القائمة الجانبية' : 'Open sidebar'}
            onClick={() => setMobileOpen(true)}
            className={`size-9 grid place-items-center shrink-0 rounded-xl border border-border bg-card text-foreground hover:bg-muted lg:hidden ${focusRingClass}`}
          >
            <Menu size={19} />
          </button>
          <div className="hidden sm:block min-w-0">
            <p className="font-display text-base lg:text-lg font-bold truncate">{t('goodMorning')}</p>
            <p className="text-xs text-muted-foreground truncate">{t('calmerEid')}</p>
          </div>
        </div>

        <div className="relative flex shrink-0 items-center gap-1.5 sm:gap-2">
          {canOrder && (
            <button
              type="button"
              data-testid="button-open-quick-pos"
              onClick={() => setQuickPosOpen(true)}
              title={language === 'ar' ? 'طلب فوري لكاشير المحل (بيع مباشر)' : 'Quick Order (Counter POS)'}
              className={`inline-flex shrink-0 items-center gap-1 sm:gap-1.5 whitespace-nowrap rounded-xl bg-primary px-2.5 py-1.5 sm:px-3.5 sm:py-2 text-[11px] sm:text-xs font-bold text-primary-foreground shadow-xs hover:bg-primary/90 transition-all active:scale-95 ${focusRingClass}`}
            >
              <Zap size={14} className="fill-current text-primary-foreground shrink-0" />
              <span className="hidden sm:inline">{t('quickPosOrder')}</span>
              <span className="sm:hidden">{language === 'ar' ? 'كاشير' : 'POS'}</span>
            </button>
          )}

          {(canOrder || !isOwner) && (
            <ShiftHeaderButton language={language} t={t} isOwner={isOwner} />
          )}

          {canOrder && (
            <button
              type="button"
              data-testid="button-open-whatsapp-broadcast"
              onClick={() => setWhatsAppBroadcastOpen(true)}
              title={language === 'ar' ? 'إرسال عروض وتنبيهات واتساب للعملاء' : 'WhatsApp Offers & Broadcasts'}
              className={`hidden sm:inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-emerald-600/30 bg-emerald-500/10 px-3 py-2 text-xs font-bold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20 transition-all active:scale-95 ${focusRingClass}`}
            >
              <MessageCircle size={15} className="text-emerald-700 dark:text-emerald-400 shrink-0" />
              <span className="hidden sm:inline">{language === 'ar' ? 'عروض واتساب' : 'WhatsApp Offers'}</span>
              <span className="sm:hidden">{language === 'ar' ? 'عروض' : 'Offers'}</span>
            </button>
          )}

          <div className="hidden md:block shrink-0">
            <LanguageToggle />
          </div>

          <button
            type="button"
            data-testid="button-toggle-sound"
            aria-label={soundEnabled ? (language === 'ar' ? 'كتم تنبيه الطلبات الجديدة' : 'Mute new order alert') : (language === 'ar' ? 'تشغيل صوت تنبيه الطلبات' : 'Enable new order sound alert')}
            aria-pressed={soundEnabled}
            onClick={toggleSound}
            title={soundEnabled ? (language === 'ar' ? 'كتم تنبيه الطلبات الجديدة' : 'Mute new order alert') : (language === 'ar' ? 'تشغيل صوت تنبيه الطلبات' : 'Enable new order sound alert')}
            className={`hidden md:inline-flex shrink-0 items-center justify-center size-9 rounded-xl border border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground transition-colors ${focusRingClass}`}
          >
            {soundEnabled ? <Volume2 size={17} className="text-primary" /> : <VolumeX size={17} />}
          </button>

          {/* Live Pending Orders Notification Bell & Owner / Account Dropdown */}
          <div ref={headerMenusRef} className="relative flex shrink-0 items-center gap-1.5 sm:gap-2">
            {canOrder && (
              <button
                type="button"
                data-testid="button-notifications"
                aria-label={
                  pendingNotifications.length > 0
                    ? language === 'ar'
                      ? `الإشعارات (${pendingNotifications.length} طلبات جديدة)`
                      : `Notifications (${pendingNotifications.length} pending orders)`
                    : language === 'ar'
                    ? 'الإشعارات'
                    : 'Notifications'
                }
                aria-haspopup="menu"
                aria-expanded={notificationsOpen}
                onClick={() => {
                  setNotificationsOpen((prev) => !prev);
                  setAccountMenuOpen(false);
                }}
                className={`relative inline-flex shrink-0 items-center justify-center size-8 sm:size-9 rounded-xl border border-border bg-card text-foreground hover:bg-muted transition-colors ${focusRingClass}`}
              >
                <Bell size={17} />
                {pendingNotifications.length > 0 && (
                  <span
                    data-testid="badge-notifications-count"
                    className="absolute -top-1.5 -end-1.5 min-w-[18px] h-[18px] px-1 grid place-items-center rounded-full bg-[hsl(9_54%_50%)] text-[10px] font-bold text-white tabular-nums ring-2 ring-background"
                  >
                    {pendingNotifications.length > 99 ? '99+' : pendingNotifications.length}
                  </span>
                )}
              </button>
            )}

            {/* Owner / Account Dropdown Trigger */}
            <button
              type="button"
              data-testid="button-admin-account-menu"
              aria-label={t('accountSettings')}
              aria-haspopup="menu"
              aria-expanded={accountMenuOpen}
              onClick={() => {
                setAccountMenuOpen((prev) => !prev);
                setNotificationsOpen(false);
              }}
              className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-border bg-card ps-1 pe-1.5 py-1 sm:ps-1.5 sm:pe-2.5 text-xs font-bold text-foreground hover:bg-muted transition-colors ${focusRingClass}`}
            >
              <span className={`grid size-6 sm:size-7 place-items-center rounded-full text-xs font-bold ${isOwner ? 'bg-[hsl(38_74%_63%/0.28)] text-[hsl(34_65%_30%)] dark:text-[hsl(38_74%_63%)]' : 'bg-secondary text-foreground'}`}>
                {isOwner ? <Crown size={14} /> : userInitials}
              </span>
              <ChevronDown size={14} className={`text-muted-foreground transition-transform ${accountMenuOpen ? 'rotate-180' : ''}`} />
              {sightingOffset !== 0 && (
                <span className="absolute -top-0.5 -end-0.5 size-2 rounded-full bg-primary ring-2 ring-background" />
              )}
            </button>

            {/* Pending Orders Notifications Popover */}
            {notificationsOpen && canOrder && (
              <div
                role="menu"
                data-testid="popover-notifications"
                className="absolute top-[46px] end-0 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-border bg-card p-3 text-foreground shadow-2xl animate-in fade-in zoom-in-95 duration-150"
              >
                <div className="flex items-center justify-between border-b border-border pb-2.5">
                  <div className="flex items-center gap-2">
                    <Bell size={15} className="text-primary" />
                    <span className="text-xs font-bold">{t('pendingNotificationsTitle')}</span>
                  </div>
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary tabular-nums">
                    {pendingNotifications.length}
                  </span>
                </div>

                {pendingNotifications.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    {t('noPendingNotifications')}
                  </p>
                ) : (
                  <div className="mt-2 max-h-72 space-y-1 overflow-y-auto">
                    {pendingNotifications.slice(0, 6).map((order) => (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => {
                          setNotificationsOpen(false);
                          setLocation(`/admin/orders?orderId=${order.id}`);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-start hover:bg-muted transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-bold text-foreground">{order.customerName}</p>
                          <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                            <span className="font-mono-ui">{order.orderNumber}</span>
                            {' · '}
                            <span>{order.pickupDate}</span>
                            {' · '}
                            <span className="font-mono-ui">{order.pickupTime}</span>
                          </p>
                        </div>
                        <span className="shrink-0 text-xs font-bold text-primary tabular-nums">
                          {formatMoney(order.totalPrice)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="mt-2.5 border-t border-border pt-2">
                  <Link
                    href="/admin/orders?status=pending"
                    onClick={() => setNotificationsOpen(false)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-muted/70 py-2 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                  >
                    <span>{language === 'ar' ? 'عرض كل الطلبات الجديدة' : 'View all pending orders'}</span>
                    <ArrowRight size={13} className="rtl:rotate-180" />
                  </Link>
                </div>
              </div>
            )}

            {/* Owner / Account Dropdown Menu */}
            {accountMenuOpen && (
              <div
                role="menu"
                data-testid="menu-admin-account-options"
                className="absolute top-[46px] end-0 z-50 w-64 rounded-2xl border border-border bg-card p-2 text-foreground shadow-2xl animate-in fade-in zoom-in-95 duration-150"
              >
                {/* User Profile / Role info */}
                <div className="flex items-center gap-2.5 p-2.5 rounded-xl bg-muted/60 mb-1.5">
                  <div className={`grid size-8 place-items-center rounded-full text-xs font-bold shrink-0 ${isOwner ? 'bg-[hsl(38_74%_63%/0.28)] text-[hsl(34_65%_30%)] dark:text-[hsl(38_74%_63%)]' : 'bg-secondary'}`}>
                    {isOwner ? <Crown size={14} /> : userInitials}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold truncate" data-testid="text-account-display-name">{displayName}</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {isOwner
                        ? t('workspace')
                        : `${language === 'ar' ? 'موظف المحل' : 'Store Staff'}${access.username ? ` · @${access.username}` : ''}`}
                    </p>
                  </div>
                </div>

                <div className="space-y-0.5">
                  {canOrder && (
                    <button
                      type="button"
                      data-testid="button-mobile-whatsapp-broadcast"
                      onClick={() => {
                        setWhatsAppBroadcastOpen(true);
                        setAccountMenuOpen(false);
                      }}
                      className="flex sm:hidden items-center gap-2.5 w-full px-3 py-2.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 rounded-xl hover:bg-emerald-500/10 transition-colors text-start"
                    >
                      <MessageCircle size={15} className="text-emerald-700 dark:text-emerald-400 shrink-0" />
                      <span>{language === 'ar' ? 'عروض وتنبيهات واتساب' : 'WhatsApp Offers'}</span>
                    </button>
                  )}

                  {/* Language Switcher (mobile/small screens) */}
                  <button
                    type="button"
                    data-testid="button-mobile-language-toggle"
                    onClick={() => {
                      setLanguage(language === 'ar' ? 'en' : 'ar');
                      setAccountMenuOpen(false);
                    }}
                    className="flex md:hidden items-center justify-between w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                  >
                    <div className="flex items-center gap-2.5">
                      <Globe size={15} className="text-primary shrink-0" />
                      <span>{language === 'ar' ? 'اللغة / Language' : 'Language'}</span>
                    </div>
                    <span className="font-bold text-[11px] text-primary bg-primary/10 px-2 py-0.5 rounded-md">{language === 'ar' ? 'English' : 'عربي'}</span>
                  </button>

                  {/* Sound Alert Toggle (mobile/small screens) */}
                  <button
                    type="button"
                    data-testid="button-mobile-toggle-sound"
                    onClick={toggleSound}
                    className="flex md:hidden items-center justify-between w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                  >
                    <div className="flex items-center gap-2.5">
                      {soundEnabled ? <Volume2 size={15} className="text-primary shrink-0" /> : <VolumeX size={15} className="text-muted-foreground shrink-0" />}
                      <span>{language === 'ar' ? 'صوت التنبيه للطلبات' : 'Sound Alerts'}</span>
                    </div>
                    <span className={`text-[11px] font-bold ${soundEnabled ? 'text-primary' : 'text-muted-foreground'}`}>
                      {soundEnabled ? (language === 'ar' ? 'مفعّل' : 'On') : (language === 'ar' ? 'مكتوم' : 'Muted')}
                    </span>
                  </button>

                  {/* Crescent / Moon Sighting */}
                  <button
                    type="button"
                    data-testid="button-hijri-settings"
                    onClick={() => {
                      setHijriSettingsOpen(true);
                      setAccountMenuOpen(false);
                    }}
                    className="flex items-center justify-between w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                  >
                    <div className="flex items-center gap-2.5">
                      <Moon size={15} className="text-[hsl(38_74%_50%)] shrink-0" />
                      <span>{language === 'ar' ? 'رؤية الهلال والتقويم' : 'Crescent & Hijri'}</span>
                    </div>
                    {sightingOffset !== 0 && (
                      <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary font-mono-ui font-bold">
                        {sightingOffset > 0 ? `+${sightingOffset}` : sightingOffset}
                      </span>
                    )}
                  </button>

                  {/* Change Password */}
                  <button
                    type="button"
                    data-testid="button-change-password-header"
                    onClick={() => {
                      setChangePasswordOpen(true);
                      setAccountMenuOpen(false);
                    }}
                    className="flex items-center gap-2.5 w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                  >
                    <KeyRound size={15} className="text-[hsl(38_74%_50%)] shrink-0" />
                    <span>{language === 'ar' ? 'تغيير كلمة المرور' : 'Change Password'}</span>
                  </button>

                  {isOwner && (
                    <button
                      type="button"
                      data-testid="button-override-password-header"
                      onClick={() => {
                        setOverridePasswordDialogOpen(true);
                        setAccountMenuOpen(false);
                      }}
                      className="flex items-center gap-2.5 w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                    >
                      <Lock size={15} className="text-amber-600 dark:text-amber-400 shrink-0" />
                      <span>{language === 'ar' ? 'كلمة مرور تعديل المستلم' : 'Override Password'}</span>
                    </button>
                  )}

                  {/* Customer Public Tracker Link */}
                  <Link
                    href="/track"
                    data-testid="link-track-public"
                    onClick={() => setAccountMenuOpen(false)}
                    className="flex items-center gap-2.5 w-full px-3 py-2.5 text-xs font-semibold rounded-xl hover:bg-muted transition-colors text-start"
                  >
                    <ExternalLink size={15} className="text-muted-foreground shrink-0" />
                    <span>{t('publicTracker')}</span>
                  </Link>
                </div>

                <div className="my-1.5 border-t border-border" />

                {/* Sign Out */}
                <button
                  type="button"
                  data-testid="button-admin-sign-out"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    if (canOrder && activeShift) {
                      setSignOutConfirmOpen(true);
                    } else {
                      signOut({ redirectUrl: basePath || '/' });
                    }
                  }}
                  className="flex items-center gap-2.5 w-full px-3 py-2 text-xs font-bold text-destructive hover:bg-destructive/10 rounded-xl transition-colors text-start"
                >
                  <LogOut size={15} className="shrink-0" />
                  <span>{t('signOut')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>
      <main className="p-4 lg:p-8">{children}</main>
      <ChangePasswordDialog isOpen={changePasswordOpen} onClose={() => setChangePasswordOpen(false)} />
      <OverridePasswordSettingsDialog
        isOpen={overridePasswordDialogOpen}
        onClose={() => setOverridePasswordDialogOpen(false)}
        language={language}
      />
      <HijriSettingsDialog isOpen={hijriSettingsOpen} onClose={() => setHijriSettingsOpen(false)} />
      <QuickOrderPosModal isOpen={quickPosOpen} onClose={() => setQuickPosOpen(false)} />
      {whatsAppBroadcastOpen && (
        <Suspense fallback={null}>
          <WhatsAppBroadcastModal isOpen={whatsAppBroadcastOpen} onClose={() => setWhatsAppBroadcastOpen(false)} language={language} />
        </Suspense>
      )}
      {typeof document !== 'undefined' && signOutConfirmOpen && activeShift && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          dir={language === 'ar' ? 'rtl' : 'ltr'}
          onClick={(e) => {
            if (e.target === e.currentTarget && !signingOutWithShift) {
              setSignOutConfirmOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 text-foreground shadow-2xl animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-amber-600 dark:text-amber-400">
                  {language === 'ar' ? 'تنبيه الوردية النشطة' : 'Active Shift Reminder'}
                </p>
                <h3 className="mt-1 font-display text-xl font-bold">
                  {language === 'ar' ? 'لديك وردية مفتوحة حالياً' : 'You still have an active shift'}
                </h3>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {language === 'ar'
                    ? 'هل تريد إنهاء الوردية وتسليم الإيراد للإدارة قبل تسجيل الخروج؟'
                    : 'Would you like to close your shift and save delivered revenue before signing out?'}
                </p>
              </div>
              <button
                type="button"
                disabled={signingOutWithShift}
                onClick={() => setSignOutConfirmOpen(false)}
                className="rounded-xl p-1.5 text-muted-foreground hover:bg-muted"
                aria-label={t('cancel')}
              >
                <X size={16} />
              </button>
            </div>

            {isOwner &&
            !activeShift.revenueHidden &&
            activeShift.deliveredRevenue !== null &&
            activeShift.deliveredRevenue !== undefined ? (
              <div className="mt-4 grid grid-cols-2 gap-3 rounded-2xl border border-border bg-muted/40 p-3.5 text-center">
                <div>
                  <p className="text-[11px] font-bold text-muted-foreground">{t('deliveredOrdersCount')}</p>
                  <p className="mt-1 font-display text-xl font-bold tabular-nums">{activeShift.deliveredOrdersCount}</p>
                </div>
                <div>
                  <p className="text-[11px] font-bold text-muted-foreground">{t('totalDeliveredRevenue')}</p>
                  <p className="mt-1 font-display text-xl font-bold text-primary tabular-nums">{formatMoney(activeShift.deliveredRevenue)}</p>
                </div>
              </div>
            ) : (
              <div className="mt-4 rounded-2xl border border-border bg-muted/40 p-3.5 text-center">
                <p className="text-[11px] font-bold text-muted-foreground">{t('deliveredOrdersCount')}</p>
                <p className="mt-1 font-display text-xl font-bold tabular-nums">{activeShift.deliveredOrdersCount}</p>
              </div>
            )}

            <div className="mt-5 flex flex-col gap-2">
              <button
                type="button"
                data-testid="button-end-shift-and-sign-out"
                disabled={signingOutWithShift}
                onClick={handleEndShiftAndSignOut}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-destructive py-2.5 text-xs font-bold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              >
                {signingOutWithShift ? <Loader2 size={14} className="animate-spin" /> : <LogOut size={14} />}
                <span>{language === 'ar' ? 'إنهاء الوردية وتسجيل الخروج' : 'End Shift & Sign Out'}</span>
              </button>
              <button
                type="button"
                data-testid="button-sign-out-keep-shift"
                disabled={signingOutWithShift}
                onClick={() => {
                  setSignOutConfirmOpen(false);
                  signOut({ redirectUrl: basePath || '/' });
                }}
                className="w-full rounded-xl border border-border bg-background py-2.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-50"
              >
                {language === 'ar' ? 'تسجيل الخروج دون إنهاء الوردية' : 'Sign Out Without Ending Shift'}
              </button>
              <button
                type="button"
                disabled={signingOutWithShift}
                onClick={() => setSignOutConfirmOpen(false)}
                className="w-full rounded-xl py-2 text-xs font-semibold text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {t('cancel')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  </div>;
}

function PublicHeader() {
  const { t, language } = useLanguage();
  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-border/40 bg-background/90 px-2.5 py-2 backdrop-blur-md sm:px-6 sm:py-4 md:px-10">
      <Link href="/" data-testid="link-home-logo" className="min-w-0 shrink">
        <Logo />
      </Link>
      <nav className="flex shrink-0 items-center gap-1 sm:gap-2.5">
        <Link
          href="/track"
          data-testid="link-track-order"
          className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] gap-1 rounded-xl text-xs font-semibold text-muted-foreground hover:bg-muted hover:text-foreground sm:px-3 sm:py-2 sm:text-sm"
          title={t('trackOrder')}
          aria-label={t('trackOrder')}
        >
          <ClipboardList size={15} className="shrink-0" />
          <span className="hidden sm:inline">{t('trackOrder')}</span>
        </Link>
        <StorefrontDeveloperCredit language={language} variant="header" />
        <LanguageToggle />
      </nav>
    </header>
  );
}

const CAIRO_ISO_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const CAIRO_WEEKDAY_AR = new Intl.DateTimeFormat('ar-EG', { weekday: 'long', timeZone: 'Africa/Cairo' });
const CAIRO_WEEKDAY_EN = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Africa/Cairo' });
const CAIRO_DATE_SHORT_AR = new Intl.DateTimeFormat('ar-EG', { day: 'numeric', month: 'short', timeZone: 'Africa/Cairo' });
const CAIRO_DATE_SHORT_EN = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', timeZone: 'Africa/Cairo' });
const CAIRO_HOUR_FORMATTER = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'Africa/Cairo' });

function getDefaultCairoPickupTime(): string {
  try {
    const hour = parseInt(CAIRO_HOUR_FORMATTER.format(new Date()), 10);
    if (Number.isFinite(hour) && hour >= 10 && hour < 22) {
      const nextHour = Math.max(11, hour + 1);
      const match = PICKUP_TIME_SLOTS.find((s) => parseInt(s.time.split(':')[0], 10) >= nextHour);
      if (match) return match.time;
    }
  } catch {}
  return '11:00';
}

function getCairoDateInfo(offsetDays = 0, sightingOffset = getStoredSightingOffset()) {
  try {
    const baseIso = CAIRO_ISO_FORMATTER.format(new Date());
    const [year, month, day] = baseIso.split('-').map(Number);
    const target = new Date(Date.UTC(year, month - 1, day + offsetDays, 12, 0, 0));
    const iso = CAIRO_ISO_FORMATTER.format(target);

    const dayNameAr = CAIRO_WEEKDAY_AR.format(target);
    const dayNameEn = CAIRO_WEEKDAY_EN.format(target);
    const formattedAr = CAIRO_DATE_SHORT_AR.format(target);
    const formattedEn = CAIRO_DATE_SHORT_EN.format(target);

    const hijri = getHijriDateInfo(target, sightingOffset);

    return {
      iso,
      dayNameAr,
      dayNameEn,
      formattedAr,
      formattedEn,
      hijriDayValAr: hijri.dayValAr,
      hijriMonthValAr: hijri.monthValAr,
      hijriFormattedAr: hijri.formattedAr,
      hijriFormattedFullAr: hijri.formattedFullAr,
      hijriFormattedEn: hijri.formattedEn,
      hijriFormattedFullEn: hijri.formattedFullEn,
    };
  } catch {
    const d = new Date(Date.now() + offsetDays * 86_400_000);
    const iso = d.toISOString().slice(0, 10);
    const hijri = getHijriDateInfo(d, sightingOffset);
    return {
      iso,
      dayNameAr: '',
      dayNameEn: '',
      formattedAr: iso,
      formattedEn: iso,
      hijriDayValAr: hijri.dayValAr,
      hijriMonthValAr: hijri.monthValAr,
      hijriFormattedAr: hijri.formattedAr,
      hijriFormattedFullAr: hijri.formattedFullAr,
      hijriFormattedEn: hijri.formattedEn,
      hijriFormattedFullEn: hijri.formattedFullEn,
    };
  }
}

function formatPickupTimeSlot(time: string, lang: 'ar' | 'en'): string {
  if (!time) return '';
  if (time.includes('كاشير') || time.includes('POS') || time.toLowerCase().includes('instant')) {
    return lang === 'en' ? 'Instant Pickup (POS)' : 'استلام فوري (كاشير)';
  }
  const parts = time.split(':');
  const h = parseInt(parts[0], 10);
  if (isNaN(h)) return time;
  const m = parts[1] || '00';
  const isPM = h >= 12;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const padH = String(h12).padStart(2, '0');
  if (lang === 'ar') {
    return `${padH}:${m} ${isPM ? 'م' : 'ص'}`;
  }
  return `${padH}:${m} ${isPM ? 'PM' : 'AM'}`;
}

const PICKUP_TIME_SLOTS = [
  { time: '10:00', period: 'morning', labelAr: '10:00 ص', labelEn: '10:00 AM' },
  { time: '11:00', period: 'morning', labelAr: '11:00 ص', labelEn: '11:00 AM' },
  { time: '12:00', period: 'morning', labelAr: '12:00 م', labelEn: '12:00 PM' },
  { time: '13:00', period: 'afternoon', labelAr: '01:00 م', labelEn: '01:00 PM' },
  { time: '14:00', period: 'afternoon', labelAr: '02:00 م', labelEn: '02:00 PM' },
  { time: '15:00', period: 'afternoon', labelAr: '03:00 م', labelEn: '03:00 PM' },
  { time: '16:00', period: 'afternoon', labelAr: '04:00 م', labelEn: '04:00 PM' },
  { time: '17:00', period: 'evening', labelAr: '05:00 م', labelEn: '05:00 PM' },
  { time: '18:00', period: 'evening', labelAr: '06:00 م', labelEn: '06:00 PM' },
  { time: '19:00', period: 'evening', labelAr: '07:00 م', labelEn: '07:00 PM' },
  { time: '20:00', period: 'evening', labelAr: '08:00 م', labelEn: '08:00 PM' },
  { time: '21:00', period: 'evening', labelAr: '09:00 م', labelEn: '09:00 PM' },
  { time: '22:00', period: 'evening', labelAr: '10:00 م', labelEn: '10:00 PM' },
] as const;

function HomePage() {
  const { t, language, formatMoney } = useLanguage();
  const qc = useQueryClient();
  const categoriesQuery = useListCategories();
  const createOrder = useCreateOrder();
  const submittingRef = useRef(false);
  const [cart, setCart] = useState<Record<string, number>>(() => {
    try {
      const saved = localStorage.getItem('eid-sweets-cart');
      return saved ? sanitizeCart(JSON.parse(saved)) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('eid-sweets-cart', JSON.stringify(cart));
    } catch {}
  }, [cart]);
  const [step, setStep] = useState<'shop' | 'details' | 'success'>('shop');
  const [completedOrder, setCompletedOrder] = useState<Order | null>(null);
  const [customAmounts, setCustomAmounts] = useState<Record<number, string>>({});
  const [amountErrors, setAmountErrors] = useState<Record<number, string>>({});
  const [customer, setCustomer] = useState(() => ({
    name: '',
    phone: '',
    date: getCairoDateInfo(0).iso,
    time: getDefaultCairoPickupTime(),
    notes: '',
    deliveryMethod: 'pickup' as 'pickup' | 'delivery',
    deliveryAddress: '',
  }));
  const activeCategories = useMemo(
    () =>
      Array.isArray(categoriesQuery.data)
        ? categoriesQuery.data.filter((category) => category.isActive !== false)
        : [],
    [categoriesQuery.data],
  );

  const cartLines = useMemo(() => {
    const lines: Array<{
      category: Category;
      unit: 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount';
      quantity: number;
      unitPrice: number;
      lineTotal: number;
      key: string;
    }> = [];
    for (const [key, qty] of Object.entries(cart)) {
      if (!Number.isFinite(qty) || qty <= 0) continue;
      const [idStr, unit] = key.split(':') as [
        string,
        'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount',
      ];
      const cat = activeCategories.find((c) => c.id === Number(idStr));
      if (!cat) continue;
      if (unit === 'half_kilo' && cat.unit !== 'kilo') continue;
      if (unit === 'quarter_kilo' && (cat.unit !== 'kilo' || !cat.quarterKiloEnabled)) continue;
      if (unit !== 'half_kilo' && unit !== 'quarter_kilo' && unit !== cat.unit) continue;
      const unitPrice =
        unit === 'amount'
          ? 1
          : unit === 'half_kilo'
            ? getHalfKiloPrice(cat)
            : unit === 'quarter_kilo'
              ? getQuarterKiloPrice(cat)
              : cat.pricePerUnit;
      lines.push({
        category: cat,
        unit,
        quantity: qty,
        unitPrice,
        lineTotal: Number((qty * unitPrice).toFixed(2)),
        key,
      });
    }
    return lines;
  }, [cart, activeCategories]);

  const total = useMemo(
    () => Number(cartLines.reduce((sum, line) => sum + line.lineTotal, 0).toFixed(2)),
    [cartLines],
  );

  const botProtection = useFormBotProtection(step === 'details');

  const checkoutPhoneCheck = validateEgyptianMobileNumber(customer.phone);

  const orderPayload = {
    customerName: customer.name.trim(),
    phoneNumber: checkoutPhoneCheck.valid
      ? checkoutPhoneCheck.normalized
      : normalizeDigitsToAscii(customer.phone).trim(),
    pickupDate: customer.date,
    pickupTime: customer.time,
    deliveryMethod: customer.deliveryMethod,
    deliveryAddress:
      customer.deliveryMethod === 'delivery' ? customer.deliveryAddress.trim() : null,
    notes: customer.notes.trim() || undefined,
    createdBy: 'guest' as const,
    items: cartLines.map((line) => ({
      categoryId: line.category.id,
      unit: line.unit,
      quantity: line.quantity,
    })),
    ...botProtection.getPayloadFields(),
  };

  const add = (id: number, unit: string, amount: number) => {
    const key = `${id}:${unit}`;
    setCart((current) => {
      const next = Math.max(0, Number(((current[key] || 0) + amount).toFixed(2)));
      if (next <= 0) {
        const copyCart = { ...current };
        delete copyCart[key];
        return copyCart;
      }
      return { ...current, [key]: Math.min(unit === 'amount' ? 50000 : 1000, next) };
    });
  };

  const setAmountLine = (id: number, amount: number) => {
    const key = `${id}:amount`;
    setAmountErrors((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setCart((current) => {
      if (!Number.isFinite(amount) || amount <= 0) {
        const copyCart = { ...current };
        delete copyCart[key];
        return copyCart;
      }
      return { ...current, [key]: Math.min(50000, Number(amount.toFixed(2))) };
    });
  };

  const removeLine = (key: string) => {
    setCart((current) => {
      const copyCart = { ...current };
      delete copyCart[key];
      return copyCart;
    });
  };

  const clearCart = () => {
    setCart({});
  };

  const resetOrder = () => {
    setCart({});
    setCustomer({
      name: '',
      phone: '',
      date: getCairoDateInfo(0).iso,
      time: getDefaultCairoPickupTime(),
      notes: '',
      deliveryMethod: 'pickup',
      deliveryAddress: '',
    });
    setCompletedOrder(null);
    createOrder.reset();
    botProtection.resetAll();
    setStep('shop');
  };
  const submit = () => {
    if (submittingRef.current || createOrder.isPending) return;
    submittingRef.current = true;
    createOrder.mutate(
      { data: orderPayload as any },
      {
        onSuccess: (order) => {
          submittingRef.current = false;
          setCompletedOrder(order);
          setCart({});
          botProtection.resetAll();
          void qc.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
          setStep('success');
        },
        onError: (err) => {
          submittingRef.current = false;
          const code =
            err && typeof err === 'object' && 'data' in err && (err as { data?: { code?: unknown } }).data?.code;
          const needsNewFormToken =
            typeof code === 'string' &&
            (code === 'FORM_TOKEN_MISSING' ||
              code === 'FORM_TOKEN_INVALID' ||
              code === 'FORM_TOKEN_EXPIRED' ||
              code === 'FORM_TOKEN_REPLAYED');
          botProtection.refreshProtection(needsNewFormToken);
        },
      },
    );
  };
  return (
    <div className="min-h-[100dvh] bg-background surface-grid w-full overflow-x-hidden">
      <PublicHeader />
      <main className="mx-auto max-w-6xl px-3.5 pb-28 sm:px-6 md:px-10">
        {step === 'shop' && (
          <>
            <section className="grid items-end gap-8 pb-10 pt-8 sm:gap-10 sm:pb-14 sm:pt-12 md:grid-cols-[1.15fr_.85fr] md:pt-20">
              <div className="animate-rise">
                <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-[hsl(38_74%_63%/0.5)] bg-[hsl(38_74%_63%/0.15)] px-3 py-1.5 text-xs font-bold uppercase tracking-[0.14em]">
                  <Sparkles size={13} /> {t('eidTable')}
                </div>
                <h1 className="max-w-2xl font-display text-3xl leading-[1.08] tracking-tight sm:text-5xl sm:leading-[0.98] sm:tracking-[-0.04em] md:text-7xl text-[hsl(164_31%_18%)]">
                  {t('heroTitle')}<br /><span className="text-[hsl(9_54%_55%)]">{t('heroAccent')}</span>
                </h1>
                <p className="mt-4 sm:mt-6 max-w-lg text-sm sm:text-base leading-6 sm:leading-7 text-muted-foreground">
                  {t('heroDescription')}
                </p>
                <div className="mt-6 sm:mt-8 flex flex-wrap gap-2.5 sm:gap-3 text-xs sm:text-sm font-semibold">
                  <div className="flex items-center gap-2 rounded-xl bg-card px-3 py-2 shadow-xs border border-border/50">
                    <Clock3 size={15} className="text-[hsl(9_54%_63%)] shrink-0" /> {t('sameDayPickup')}
                  </div>
                  <div className="flex items-center gap-2 rounded-xl bg-card px-3 py-2 shadow-xs border border-border/50">
                    <ShieldCheck size={15} className="text-[hsl(153_28%_48%)] shrink-0" /> {t('noOnlinePayment')}
                  </div>
                </div>
              </div>
              <div className="relative isolate flex flex-col justify-between overflow-hidden rounded-[24px] sm:rounded-[28px] bg-[hsl(164_31%_18%)] p-6 sm:p-7 text-[hsl(39_45%_94%)] warm-shadow md:min-h-[280px]">
                <div className="absolute -right-12 -top-16 size-48 rounded-full border-[22px] border-[hsl(38_74%_63%/0.25)] pointer-events-none" />
                <div className="absolute -bottom-24 -left-8 size-48 rounded-full border-[30px] border-[hsl(9_54%_63%/0.18)] pointer-events-none" />
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <p className="relative text-xs font-bold uppercase tracking-[0.18em] text-[hsl(38_74%_63%)]">{t('thisWeek')}</p>
                    <span className="relative flex items-center gap-1.5 rounded-full bg-[hsl(38_74%_63%/0.15)] px-2.5 py-0.5 text-[11px] font-semibold text-[hsl(38_74%_63%)]">
                      <Sparkles size={12} />
                      {language === 'ar' ? 'موسم العيد' : 'Eid Season'}
                    </span>
                  </div>
                  <h3 className="relative mt-3.5 font-display text-xl sm:text-2xl font-bold leading-snug text-[hsl(39_45%_94%)]">
                    {t('testimonial')}
                  </h3>
                  <div className="relative mt-4 space-y-2.5 text-xs sm:text-sm text-[hsl(39_25%_88%)]">
                    <div className="flex items-center gap-2.5">
                      <Clock3 size={15} className="shrink-0 text-[hsl(38_74%_63%)]" />
                      <span>{t('storeInfoHours')}</span>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <MapPin size={15} className="shrink-0 text-[hsl(38_74%_63%)]" />
                      <span>{t('storeInfoLocation')}</span>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <Package size={15} className="shrink-0 text-[hsl(38_74%_63%)]" />
                      <span>{t('storeInfoPacking')}</span>
                    </div>
                  </div>
                </div>
                <div className="relative mt-5 border-t border-[hsl(39_45%_94%/0.15)] pt-3 text-[11px] sm:text-xs text-[hsl(38_74%_63%)] font-semibold">
                  {t('storeInfoFooter')}
                </div>
              </div>
            </section>

            <section className="grid gap-5 lg:grid-cols-[1fr_340px]">
              <div>
                <div className="mb-5 flex flex-wrap items-end justify-between gap-2">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">{t('sweetShelf')}</p>
                    <h2 className="mt-1 font-display text-2xl sm:text-3xl">{t('buildBox')}</h2>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="text-xs sm:text-sm text-muted-foreground">{cartLines.length} {t('selections')}</span>
                    {cartLines.length > 0 && (
                      <button
                        type="button"
                        data-testid="button-clear-cart-shelf"
                        onClick={clearCart}
                        className="inline-flex items-center gap-1 rounded-xl border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs font-bold text-destructive hover:bg-destructive/15 transition-colors"
                      >
                        <Trash2 size={13} />
                        <span>{language === 'ar' ? 'إفراغ السلة' : 'Clear Box'}</span>
                      </button>
                    )}
                  </div>
                </div>
                {categoriesQuery.isLoading ? (
                  <PageLoader />
                ) : categoriesQuery.isError ? (
                  <QueryError retry={() => categoriesQuery.refetch()} />
                ) : activeCategories.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border p-12 text-center text-muted-foreground">
                    {language === 'ar' ? 'الرف بيتجهز. ارجع لنا قريب.' : 'The shelf is being restocked. Please check back shortly.'}
                  </div>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {activeCategories.map((category, index) => {
                      const sweetImg = category.imageUrl || getCategoryFallbackImage(category.name);
                      const isKiloCategory = category.unit === 'kilo';
                      return (
                        <div
                          key={category.id}
                          data-testid={`card-category-${category.id}`}
                          className="group lift flex flex-col justify-between overflow-hidden rounded-2xl border border-border bg-card shadow-xs transition-all hover:shadow-md"
                          style={{ animationDelay: `${index * 60}ms` }}
                        >
                          <div className="relative aspect-[16/10] w-full overflow-hidden bg-muted">
                            <img
                              src={sweetImg}
                              alt={category.name}
                              loading="lazy"
                              onError={(e) => {
                                const target = e.currentTarget;
                                const fallback = getCategoryFallbackImage(category.name);
                                if (target.src !== fallback) {
                                  target.src = fallback;
                                }
                              }}
                              className="size-full object-cover transition-transform duration-500 group-hover:scale-105"
                            />
                            <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
                            <div className="absolute top-3 start-3 z-10">
                              <span className="inline-flex items-center rounded-lg bg-[hsl(164_31%_18%/0.9)] px-2.5 py-1 text-xs font-bold text-[hsl(38_74%_63%)] shadow-md backdrop-blur-sm border border-[hsl(38_74%_63%/0.35)]">
                                {isKiloCategory
                                  ? category.quarterKiloEnabled
                                    ? (language === 'ar' ? 'كيلو / نصف / ربع كيلو' : 'kg / 0.5 / 0.25 kg')
                                    : (language === 'ar' ? 'كيلو / نصف كيلو' : 'kg / 0.5 kg')
                                  : category.unit === 'amount'
                                    ? t('byAmount')
                                    : getUnitLabel(category.unit, language)}
                              </span>
                            </div>
                            <div className="absolute bottom-3 start-3 end-3 flex items-end justify-between text-white">
                              <div className="min-w-0 pe-2">
                                <h3 className="font-display text-base sm:text-lg font-bold tracking-tight drop-shadow truncate">{category.name}</h3>
                                <p className="text-xs font-medium text-white/90 drop-shadow">
                                  {isKiloCategory ? (
                                    <>
                                      {formatMoney(category.pricePerUnit)} / {t('kiloUnit')} · {formatMoney(getHalfKiloPrice(category))} / {t('halfKiloUnit')}
                                      {category.quarterKiloEnabled ? ` · ${formatMoney(getQuarterKiloPrice(category))} / ${t('quarterKiloUnit')}` : ''}
                                    </>
                                  ) : category.unit === 'amount' ? (
                                    <>
                                      {category.pricePerUnit > 0
                                        ? `${language === 'ar' ? 'الحد الأدنى' : 'Min'} ${formatMoney(category.pricePerUnit)}`
                                        : language === 'ar'
                                          ? 'اطلب بالمبلغ الذي تريده'
                                          : 'Order any amount in EGP'}
                                    </>
                                  ) : (
                                    <>
                                      {formatMoney(category.pricePerUnit)} / {getUnitLabel(category.unit, language)}
                                    </>
                                  )}
                                </p>
                              </div>
                              <div className="grid size-8 place-items-center rounded-lg bg-black/30 backdrop-blur-sm text-white shrink-0">
                                <ShoppingBag size={15} />
                              </div>
                            </div>
                          </div>
                          <div className="p-3.5 sm:p-4 flex flex-col justify-between flex-1 gap-2.5">
                            {isKiloCategory ? (
                              <div className="space-y-2.5 w-full">
                                {/* 1 Kilo Option */}
                                {(() => {
                                  const availKilo = category.availableStock !== undefined ? category.availableStock : category.stockQuantity;
                                  const currentKiloQty = cart[`${category.id}:kilo`] || 0;
                                  return (
                                    <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 p-2 rounded-xl bg-muted/40 border border-border/50">
                                      <div>
                                        <div className="flex items-center gap-1.5">
                                          <span className="text-xs font-bold text-foreground">{t('kiloUnit')}</span>
                                          <span className="text-[11px] font-mono text-muted-foreground">({formatMoney(category.pricePerUnit)})</span>
                                        </div>
                                        <span className={`block text-[11px] font-semibold ${availKilo > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[hsl(3_58%_48%)]'}`}>
                                          {availKilo > 0 ? t('available') : t('unavailable')}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1.5">
                                        {currentKiloQty > 0 ? (
                                          <>
                                            <button
                                              type="button"
                                              aria-label={language === 'ar' ? `تقليل ${category.name} كيلو` : `Decrease ${category.name} 1 kg`}
                                              data-testid={`button-decrease-${category.id}-kilo`}
                                              onClick={() => add(category.id, 'kilo', -1)}
                                              className="grid size-7 place-items-center rounded-lg border border-border font-bold hover:bg-muted transition-colors text-sm"
                                            >
                                              −
                                            </button>
                                            <span data-testid={`text-quantity-${category.id}-kilo`} className="w-5 text-center text-xs font-bold">
                                              {currentKiloQty}
                                            </span>
                                          </>
                                        ) : null}
                                        <button
                                          type="button"
                                          aria-label={language === 'ar' ? `زيادة ${category.name} كيلو` : `Add ${category.name} 1 kg`}
                                          data-testid={`button-add-${category.id}-kilo`}
                                          disabled={availKilo <= 0 || currentKiloQty >= availKilo}
                                          onClick={() => add(category.id, 'kilo', 1)}
                                          className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-bold text-primary-foreground hover:bg-primary/90 transition-all disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                          {currentKiloQty > 0 ? <Plus size={14} /> : t('addKilo')}
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })()}

                                {/* Half Kilo Option */}
                                {(() => {
                                  const halfPrice = getHalfKiloPrice(category);
                                  const availHalf = category.availableHalfKiloStock !== undefined ? category.availableHalfKiloStock : (category.halfKiloStock ?? 0);
                                  const currentHalfQty = cart[`${category.id}:half_kilo`] || 0;
                                  return (
                                    <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 p-2 rounded-xl bg-muted/40 border border-border/50">
                                      <div>
                                        <div className="flex items-center gap-1.5">
                                          <span className="text-xs font-bold text-foreground">{t('halfKiloUnit')}</span>
                                          <span className="text-[11px] font-mono text-muted-foreground">({formatMoney(halfPrice)})</span>
                                        </div>
                                        <span className={`block text-[11px] font-semibold ${availHalf > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[hsl(3_58%_48%)]'}`}>
                                          {availHalf > 0 ? t('available') : t('unavailable')}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1.5">
                                        {currentHalfQty > 0 ? (
                                          <>
                                            <button
                                              type="button"
                                              aria-label={language === 'ar' ? `تقليل ${category.name} نصف كيلو` : `Decrease ${category.name} 0.5 kg`}
                                              data-testid={`button-decrease-${category.id}-half`}
                                              onClick={() => add(category.id, 'half_kilo', -1)}
                                              className="grid size-7 place-items-center rounded-lg border border-border font-bold hover:bg-muted transition-colors text-sm"
                                            >
                                              −
                                            </button>
                                            <span data-testid={`text-quantity-${category.id}-half`} className="w-5 text-center text-xs font-bold">
                                              {currentHalfQty}
                                            </span>
                                          </>
                                        ) : null}
                                        <button
                                          type="button"
                                          aria-label={language === 'ar' ? `زيادة ${category.name} نصف كيلو` : `Add ${category.name} 0.5 kg`}
                                          data-testid={`button-add-${category.id}-half`}
                                          disabled={availHalf <= 0 || currentHalfQty >= availHalf}
                                          onClick={() => add(category.id, 'half_kilo', 1)}
                                          className="inline-flex items-center gap-1 rounded-lg bg-[hsl(38_74%_45%)] dark:bg-[hsl(38_74%_55%)] px-2.5 py-1.5 text-xs font-bold text-white dark:text-[hsl(164_31%_18%)] hover:opacity-90 transition-all disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                          {currentHalfQty > 0 ? <Plus size={14} /> : t('addHalfKilo')}
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })()}

                                {/* Quarter Kilo Option (Optional per kilo item) */}
                                {category.quarterKiloEnabled &&
                                  (() => {
                                    const quarterPrice = getQuarterKiloPrice(category);
                                    const availQuarter =
                                      category.availableQuarterKiloStock !== undefined
                                        ? category.availableQuarterKiloStock
                                        : (category.quarterKiloStock ?? 0);
                                    const currentQuarterQty = cart[`${category.id}:quarter_kilo`] || 0;
                                    return (
                                      <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 p-2 rounded-xl bg-muted/40 border border-border/50">
                                        <div>
                                          <div className="flex items-center gap-1.5">
                                            <span className="text-xs font-bold text-foreground">{t('quarterKiloUnit')}</span>
                                            <span className="text-[11px] font-mono text-muted-foreground">({formatMoney(quarterPrice)})</span>
                                          </div>
                                          <span className={`block text-[11px] font-semibold ${availQuarter > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[hsl(3_58%_48%)]'}`}>
                                            {availQuarter > 0 ? t('available') : t('unavailable')}
                                          </span>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                          {currentQuarterQty > 0 ? (
                                            <>
                                              <button
                                                type="button"
                                                aria-label={language === 'ar' ? `تقليل ${category.name} ربع كيلو` : `Decrease ${category.name} 0.25 kg`}
                                                data-testid={`button-decrease-${category.id}-quarter`}
                                                onClick={() => add(category.id, 'quarter_kilo', -1)}
                                                className="grid size-7 place-items-center rounded-lg border border-border font-bold hover:bg-muted transition-colors text-sm"
                                              >
                                                −
                                              </button>
                                              <span data-testid={`text-quantity-${category.id}-quarter`} className="w-5 text-center text-xs font-bold">
                                                {currentQuarterQty}
                                              </span>
                                            </>
                                          ) : null}
                                          <button
                                            type="button"
                                            aria-label={language === 'ar' ? `زيادة ${category.name} ربع كيلو` : `Add ${category.name} 0.25 kg`}
                                            data-testid={`button-add-${category.id}-quarter`}
                                            disabled={availQuarter <= 0 || currentQuarterQty >= availQuarter}
                                            onClick={() => add(category.id, 'quarter_kilo', 1)}
                                            className="inline-flex items-center gap-1 rounded-lg bg-[hsl(164_31%_24%)] px-2.5 py-1.5 text-xs font-bold text-[hsl(38_74%_63%)] hover:opacity-90 transition-all disabled:cursor-not-allowed disabled:opacity-40"
                                          >
                                            {currentQuarterQty > 0 ? <Plus size={14} /> : t('addQuarterKilo')}
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })()}
                              </div>
                            ) : category.unit === 'amount' ? (
                              (() => {
                                const isAvail =
                                  (category.availableStock !== undefined
                                    ? category.availableStock
                                    : category.stockQuantity) > 0;
                                const minAmt = Math.max(1, category.pricePerUnit || 0);
                                const currentAmt = cart[`${category.id}:amount`] || 0;
                                const basePresets = [50, 100, 150, 200].filter((p) => p >= minAmt);
                                const presets =
                                  category.pricePerUnit > 200
                                    ? [category.pricePerUnit, ...basePresets]
                                    : basePresets.length > 0
                                      ? basePresets
                                      : [minAmt];
                                const errMsg = amountErrors[category.id];
                                return (
                                  <div className="space-y-2.5 w-full">
                                    <div className="flex items-center justify-between gap-2">
                                      <span
                                        className={`text-xs font-semibold ${
                                          isAvail
                                            ? 'text-emerald-700 dark:text-emerald-400'
                                            : 'text-[hsl(3_58%_48%)]'
                                        }`}
                                      >
                                        {isAvail ? t('available') : t('unavailable')}
                                      </span>
                                      {currentAmt > 0 && (
                                        <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 text-[11px] font-bold text-primary">
                                          <span>{formatMoney(currentAmt)}</span>
                                          <button
                                            type="button"
                                            aria-label={language === 'ar' ? `إزالة ${category.name}` : `Remove ${category.name}`}
                                            onClick={() => setAmountLine(category.id, 0)}
                                            className="hover:text-destructive"
                                          >
                                            <X size={12} />
                                          </button>
                                        </span>
                                      )}
                                    </div>

                                    <div className="flex flex-wrap gap-1.5">
                                      {presets.map((preset) => {
                                        const active = currentAmt === preset;
                                        return (
                                          <button
                                            key={preset}
                                            type="button"
                                            disabled={!isAvail}
                                            data-testid={`button-amount-preset-${category.id}-${preset}`}
                                            onClick={() =>
                                              setAmountLine(category.id, active ? 0 : preset)
                                            }
                                            className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all disabled:cursor-not-allowed disabled:opacity-40 ${
                                              active
                                                ? 'bg-primary text-primary-foreground shadow-xs'
                                                : 'border border-border bg-muted/50 text-foreground hover:border-primary/40 hover:bg-muted'
                                            }`}
                                          >
                                            {preset} {t('amountUnit')}
                                          </button>
                                        );
                                      })}
                                    </div>

                                    <div className="flex items-center gap-1.5">
                                      <input
                                        type="number"
                                        min={minAmt}
                                        step="1"
                                        disabled={!isAvail}
                                        data-testid={`input-custom-amount-${category.id}`}
                                        value={customAmounts[category.id] ?? ''}
                                        onChange={(e) => {
                                          const v = e.target.value;
                                          setCustomAmounts((prev) => ({ ...prev, [category.id]: v }));
                                          if (amountErrors[category.id]) {
                                            setAmountErrors((prev) => {
                                              const next = { ...prev };
                                              delete next[category.id];
                                              return next;
                                            });
                                          }
                                        }}
                                        placeholder={t('customAmountPlaceholder')}
                                        className="w-full min-w-0 rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs outline-none focus:border-primary disabled:opacity-40"
                                      />
                                      <button
                                        type="button"
                                        disabled={!isAvail}
                                        data-testid={`button-set-amount-${category.id}`}
                                        onClick={() => {
                                          const raw = Number(
                                            normalizeDigitsToAscii(customAmounts[category.id] || ''),
                                          );
                                          if (!Number.isFinite(raw) || raw < minAmt || raw > 50000) {
                                            setAmountErrors((prev) => ({
                                              ...prev,
                                              [category.id]:
                                                language === 'ar'
                                                  ? `أدخل مبلغاً لا يقل عن ${minAmt} ج.م.`
                                                  : `Enter at least ${minAmt} EGP`,
                                            }));
                                            return;
                                          }
                                          setAmountLine(category.id, raw);
                                        }}
                                        className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                                      >
                                        {t('setAmount')}
                                      </button>
                                    </div>
                                    {errMsg && (
                                      <p className="text-[11px] font-semibold text-destructive">
                                        {errMsg}
                                      </p>
                                    )}
                                  </div>
                                );
                              })()
                            ) : (
                              (() => {
                                const availReg = category.availableStock !== undefined ? category.availableStock : category.stockQuantity;
                                const currentRegQty = cart[`${category.id}:${category.unit}`] || 0;
                                return (
                                  <div className="flex flex-wrap items-center justify-between gap-2 w-full">
                                    <span className={`text-xs font-semibold ${availReg > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[hsl(3_58%_48%)]'}`}>
                                      {availReg > 0 ? t('available') : t('unavailable')}
                                    </span>
                                    <div className="flex items-center gap-1.5 sm:gap-2">
                                      {currentRegQty > 0 ? (
                                        <>
                                          <button
                                            type="button"
                                            aria-label={language === 'ar' ? `تقليل ${category.name}` : `Decrease ${category.name}`}
                                            data-testid={`button-decrease-${category.id}`}
                                            onClick={() => add(category.id, category.unit, -1)}
                                            className="grid size-7 sm:size-8 place-items-center rounded-lg border border-border font-bold hover:bg-muted transition-colors text-sm"
                                          >
                                            −
                                          </button>
                                          <span data-testid={`text-quantity-${category.id}`} className="w-5 text-center text-xs sm:text-sm font-bold">
                                            {currentRegQty}
                                          </span>
                                        </>
                                      ) : null}
                                      <button
                                        type="button"
                                        aria-label={language === 'ar' ? `إضافة ${category.name}` : `Add ${category.name}`}
                                        data-testid={`button-add-${category.id}`}
                                        disabled={availReg <= 0 || currentRegQty >= availReg}
                                        onClick={() => add(category.id, category.unit, 1)}
                                        className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1.5 sm:px-3 sm:py-2 text-xs font-bold text-primary-foreground hover:bg-primary/90 transition-all disabled:cursor-not-allowed disabled:opacity-40"
                                      >
                                        {currentRegQty > 0 ? <Plus size={14} /> : t('addToBox')}
                                      </button>
                                    </div>
                                  </div>
                                );
                              })()
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <aside className="h-fit rounded-2xl border border-border bg-card p-4 sm:p-5 lg:sticky lg:top-24">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-bold uppercase tracking-[0.16em] text-muted-foreground">{t('yourBox')}</p>
                  {cartLines.length > 0 && (
                    <button
                      type="button"
                      data-testid="button-clear-cart"
                      onClick={clearCart}
                      className="inline-flex items-center gap-1 rounded-lg border border-destructive/25 bg-destructive/5 px-2 py-1 text-[11px] font-bold text-destructive hover:bg-destructive/15 transition-colors"
                    >
                      <Trash2 size={12} />
                      <span>{language === 'ar' ? 'إفراغ السلة' : 'Clear All'}</span>
                    </button>
                  )}
                </div>
                {cartLines.length === 0 ? (
                  <div className="py-8 sm:py-10 text-center">
                    <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-muted text-muted-foreground">
                      <ShoppingBag size={20} />
                    </div>
                    <p className="mt-3 text-sm font-semibold">{t('nothingYet')}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('addSweet')}</p>
                  </div>
                ) : (
                  <>
                    <div className="mt-4 sm:mt-5 space-y-2.5 sm:space-y-3">
                      {cartLines.map((line) => (
                        <div key={line.key} className="flex items-center justify-between text-xs sm:text-sm gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <img
                              src={line.category.imageUrl || getCategoryFallbackImage(line.category.name)}
                              alt=""
                              className="size-7 sm:size-8 rounded-lg object-cover border border-border shrink-0"
                              onError={(e) => {
                                const target = e.currentTarget;
                                if (target.dataset.fallbackApplied) return;
                                target.dataset.fallbackApplied = '1';
                                target.src = getCategoryFallbackImage(line.category.name);
                              }}
                            />
                            <div className="min-w-0">
                              <span className="truncate block font-semibold">{line.category.name}</span>
                              <span className="text-[11px] text-muted-foreground block">
                                {line.unit === 'amount'
                                  ? `${t('byAmount')} · ${formatMoney(line.lineTotal)}`
                                  : `${line.quantity} ${getUnitLabel(line.unit, language)} · ${formatMoney(line.unitPrice)}`}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="font-mono-ui text-xs">{formatMoney(line.lineTotal)}</span>
                            <button
                              type="button"
                              data-testid={`button-remove-cart-line-${line.key}`}
                              onClick={() => removeLine(line.key)}
                              title={language === 'ar' ? 'إزالة من السلة' : 'Remove item'}
                              aria-label={language === 'ar' ? `إزالة ${line.category.name}` : `Remove ${line.category.name}`}
                              className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="my-4 sm:my-5 border-t border-dashed border-border" />
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold">{t('estimatedTotal')}</span>
                      <span data-testid="text-cart-total" className="font-display text-xl sm:text-2xl">{formatMoney(total)}</span>
                    </div>
                    <button
                      type="button"
                      data-testid="button-checkout"
                      onClick={() => setStep('details')}
                      className="mt-4 sm:mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[hsl(9_54%_55%)] px-4 py-3 text-sm font-bold text-white transition-transform hover:scale-[1.01]"
                    >
                      {t('deliveryDetailsBtn')} <ArrowRight size={16} className="rtl:rotate-180" />
                    </button>
                  </>
                )}
              </aside>
            </section>

            {cartLines.length > 0 && (
              <div className="fixed bottom-4 inset-x-3.5 sm:inset-x-4 z-40 lg:hidden animate-in fade-in slide-in-from-bottom-4 duration-300">
                <div className="flex items-center justify-between gap-2 rounded-2xl bg-[hsl(164_31%_18%)] p-3 text-[hsl(39_45%_94%)] shadow-2xl border border-[hsl(38_74%_63%/0.3)]">
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-[hsl(38_74%_63%)]">{cartLines.length} {t('selections')}</p>
                    <p className="font-display text-base sm:text-lg font-bold text-white truncate">{formatMoney(total)}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      data-testid="button-mobile-clear-cart"
                      onClick={clearCart}
                      title={language === 'ar' ? 'إفراغ السلة' : 'Clear Box'}
                      className="inline-flex items-center gap-1 rounded-xl border border-white/20 bg-white/10 px-2.5 py-2 text-xs font-bold text-white hover:bg-red-500/80 transition-colors"
                    >
                      <Trash2 size={13} />
                      <span>{language === 'ar' ? 'إفراغ' : 'Clear'}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="button-mobile-checkout"
                      onClick={() => setStep('details')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[hsl(9_54%_55%)] px-3.5 py-2 text-xs font-bold text-white hover:bg-[hsl(9_54%_48%)] transition-colors shrink-0 shadow-md"
                    >
                      <span>{t('deliveryDetailsBtn')}</span>
                      <ArrowRight size={14} className="rtl:rotate-180" />
                    </button>
                  </div>
                </div>
              </div>
            )}

            <footer className="mt-14 border-t border-border/60 pt-6 pb-4 text-center text-xs text-muted-foreground">
              <div className="flex flex-wrap justify-center items-center gap-3 mb-2">
                <Link href="/track" className="hover:underline inline-flex items-center gap-1">
                  <ClipboardList size={13} /> {t('trackOrder')}
                </Link>
              </div>
              <p className="text-[11px]">
                {language === 'ar'
                  ? `© ${new Date().getFullYear()} حلويات فتوح — لخدمتكم طوال أيام العيد`
                  : `© ${new Date().getFullYear()} Fatouh Sweets — Fresh Eid Sweets`}
              </p>
              <div className="mt-3">
                <StorefrontDeveloperCredit language={language} />
              </div>
            </footer>
          </>
        )}
        {step === 'details' && (
          <OrderDetails
            customer={customer}
            setCustomer={setCustomer}
            total={total}
            cartLines={cartLines}
            onBack={() => {
              createOrder.reset();
              setStep('shop');
            }}
            onRemoveLine={(key) => {
              removeLine(key);
              if (cartLines.length <= 1) {
                createOrder.reset();
                setStep('shop');
              }
            }}
            onClearCart={() => {
              clearCart();
              createOrder.reset();
              setStep('shop');
            }}
            onSubmit={submit}
            isPending={createOrder.isPending}
            error={createOrder.isError}
            errorMessage={
              createOrder.isError
                ? extractCleanApiError(createOrder.error, t('saveError'))
                : undefined
            }
            honeypot={botProtection.honeypot}
            onHoneypotChange={botProtection.setHoneypot}
            turnstileSiteKey={botProtection.turnstileSiteKey}
            turnstileReady={botProtection.turnstileReady}
            turnstileResetSignal={botProtection.resetSignal}
            onTurnstileVerify={botProtection.setTurnstileToken}
          />
        )}
        {step === 'success' && completedOrder && <OrderSuccess order={completedOrder} onReset={resetOrder} />}
      </main>
    </div>
  );
}

function OrderDetails({
  customer,
  setCustomer,
  total,
  cartLines,
  onBack,
  onRemoveLine,
  onClearCart,
  onSubmit,
  isPending,
  error,
  errorMessage,
  honeypot,
  onHoneypotChange,
  turnstileSiteKey,
  turnstileReady,
  turnstileResetSignal,
  onTurnstileVerify,
}: {
  customer: {
    name: string;
    phone: string;
    date: string;
    time: string;
    notes: string;
    deliveryMethod: 'pickup' | 'delivery';
    deliveryAddress: string;
  };
  setCustomer: React.Dispatch<
    React.SetStateAction<{
      name: string;
      phone: string;
      date: string;
      time: string;
      notes: string;
      deliveryMethod: 'pickup' | 'delivery';
      deliveryAddress: string;
    }>
  >;
  total: number;
  cartLines: Array<{
    category: Category;
    unit: 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount';
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    key: string;
  }>;
  onBack: () => void;
  onRemoveLine: (key: string) => void;
  onClearCart: () => void;
  onSubmit: () => void;
  isPending: boolean;
  error: boolean;
  errorMessage?: string;
  honeypot: string;
  onHoneypotChange: (val: string) => void;
  turnstileSiteKey: string;
  turnstileReady: boolean;
  turnstileResetSignal: number;
  onTurnstileVerify: (token: string) => void;
}) {
  const { t, language, formatMoney } = useLanguage();
  const [sightingOffset] = useHijriOffset();
  const update = (key: keyof typeof customer, value: string) =>
    setCustomer((prev) => ({ ...prev, [key]: value }));

  const todayInfo = useMemo(() => getCairoDateInfo(0, sightingOffset), [sightingOffset]);
  const tomorrowInfo = useMemo(() => getCairoDateInfo(1, sightingOffset), [sightingOffset]);
  const weekDays = useMemo(() => [0, 1, 2, 3, 4, 5, 6].map((i) => getCairoDateInfo(i, sightingOffset)), [sightingOffset]);
  const eidMilestones = useMemo(() => getUpcomingEidMilestones(todayInfo.iso, sightingOffset), [todayInfo.iso, sightingOffset]);

  useEffect(() => {
    if (!customer.date) {
      update('date', todayInfo.iso);
    }
  }, [customer.date, todayInfo.iso]);

  const [dateCategory, setDateCategory] = useState<'today' | 'tomorrow' | 'eid' | 'thisWeek' | 'custom'>(() => {
    if (!customer.date || customer.date === todayInfo.iso) return 'today';
    if (customer.date === tomorrowInfo.iso) return 'tomorrow';
    if (eidMilestones.some((m) => m.isoDate === customer.date)) return 'eid';
    if (weekDays.some((w) => w.iso === customer.date)) return 'thisWeek';
    return 'custom';
  });

  const [timePeriod, setTimePeriod] = useState<'all' | 'morning' | 'afternoon' | 'evening'>('all');

  const filteredSlots = useMemo(() => {
    if (timePeriod === 'all') return PICKUP_TIME_SLOTS;
    return PICKUP_TIME_SLOTS.filter((s) => s.period === timePeriod);
  }, [timePeriod]);

  const selectDatePreset = (category: 'today' | 'tomorrow' | 'eid' | 'thisWeek' | 'custom', targetDate?: string) => {
    setDateCategory(category);
    if (category === 'today') {
      update('date', todayInfo.iso);
    } else if (category === 'tomorrow') {
      update('date', tomorrowInfo.iso);
    } else if (category === 'eid' && targetDate) {
      update('date', targetDate);
    }
  };

  const isDelivery = customer.deliveryMethod === 'delivery';
  const phoneValidation = validateEgyptianMobileNumber(customer.phone);
  const showPhoneError = customer.phone.trim().length > 0 && !phoneValidation.valid;
  const valid =
    cartLines.length > 0 &&
    cartLines.length <= 50 &&
    customer.name.trim().length >= 2 &&
    phoneValidation.valid &&
    Boolean(customer.date) &&
    Boolean(customer.time) &&
    (!isDelivery || customer.deliveryAddress.trim().length >= 5);

  return (
    <section className="mx-auto max-w-4xl py-6 sm:py-10 md:py-16">
      <button
        type="button"
        data-testid="button-back-shop"
        onClick={onBack}
        className="mb-6 sm:mb-8 inline-flex items-center gap-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowRight size={15} className="ltr:rotate-180 rtl:rotate-0" /> {t('backToSweets')}
      </button>

      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !isPending && turnstileReady) {
            onSubmit();
          }
        }}
        className="grid gap-8 lg:grid-cols-[1fr_320px]"
      >
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">
            {t('almostThere')}
          </p>
          <h1 className="mt-2 font-display text-3xl sm:text-4xl">
            {isDelivery ? t('deliveryTitle') : t('meetYou')}
          </h1>
          <p className="mt-2 sm:mt-3 text-sm text-muted-foreground">
            {isDelivery ? t('deliverySubtitle') : t('holdOrder')}
          </p>

          <div className="mt-6 sm:mt-8 space-y-6">
            {/* Fulfillment Selector: Store Pickup vs Home Delivery */}
            <div className="space-y-3 rounded-2xl border border-border/80 bg-card/60 p-4 sm:p-5">
              <p className="text-sm font-bold flex items-center gap-2">
                {isDelivery ? (
                  <Truck size={17} className="text-[hsl(9_54%_63%)]" />
                ) : (
                  <Store size={17} className="text-[hsl(153_28%_48%)]" />
                )}
                <span>{t('fulfillmentMethod')}</span>
              </p>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  aria-pressed={!isDelivery}
                  data-testid="button-fulfillment-pickup"
                  onClick={() => update('deliveryMethod', 'pickup')}
                  className={`flex items-start gap-3 rounded-xl border p-3.5 text-start transition-all ${
                    !isDelivery
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <div
                    className={`grid size-9 shrink-0 place-items-center rounded-xl ${
                      !isDelivery
                        ? 'bg-[hsl(38_74%_63%/0.2)] text-[hsl(38_74%_63%)]'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    <Store size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-bold">
                      <span>{t('storePickup')}</span>
                      {!isDelivery && <Check size={14} className="text-[hsl(38_74%_63%)] shrink-0" />}
                    </div>
                    <p
                      className={`mt-0.5 text-[11px] leading-4 ${
                        !isDelivery ? 'text-[hsl(39_28%_80%)]' : 'text-muted-foreground'
                      }`}
                    >
                      {t('storePickupSub')}
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  aria-pressed={isDelivery}
                  data-testid="button-fulfillment-delivery"
                  onClick={() => update('deliveryMethod', 'delivery')}
                  className={`flex items-start gap-3 rounded-xl border p-3.5 text-start transition-all ${
                    isDelivery
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <div
                    className={`grid size-9 shrink-0 place-items-center rounded-xl ${
                      isDelivery
                        ? 'bg-[hsl(38_74%_63%/0.2)] text-[hsl(38_74%_63%)]'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    <Truck size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-bold">
                      <span>{t('homeDelivery')}</span>
                      {isDelivery && <Check size={14} className="text-[hsl(38_74%_63%)] shrink-0" />}
                    </div>
                    <p
                      className={`mt-0.5 text-[11px] leading-4 ${
                        isDelivery ? 'text-[hsl(39_28%_80%)]' : 'text-muted-foreground'
                      }`}
                    >
                      {t('homeDeliverySub')}
                    </p>
                  </div>
                </button>
              </div>

              {isDelivery && (
                <div className="pt-2 border-t border-border/60 animate-in fade-in slide-in-from-top-1 duration-200">
                  <label htmlFor="input-delivery-address" className="block text-sm font-bold">
                    <span className="flex items-center gap-1.5">
                      <MapPin size={15} className="text-[hsl(9_54%_63%)] shrink-0" />
                      <span>{t('deliveryAddressLabel')} *</span>
                    </span>
                    <textarea
                      id="input-delivery-address"
                      data-testid="input-delivery-address"
                      rows={3}
                      maxLength={300}
                      autoComplete="street-address"
                      required
                      value={customer.deliveryAddress}
                      onChange={(e) => update('deliveryAddress', e.target.value)}
                      placeholder={t('deliveryAddressPlaceholder')}
                      className="mt-2 w-full resize-none rounded-xl border border-input bg-card px-4 py-3 text-sm font-normal outline-none focus:border-primary focus:ring-2 focus:ring-ring/30"
                    />
                  </label>
                  <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
                    {t('deliveryFeeNotice')}
                  </p>
                </div>
              )}
            </div>

            <label htmlFor="input-customer-name" className="block text-sm font-bold">
              {t('yourName')}
              <input
                id="input-customer-name"
                data-testid="input-customer-name"
                type="text"
                autoComplete="name"
                maxLength={160}
                required
                value={customer.name}
                onChange={(e) => update('name', e.target.value)}
                placeholder={t('namePlaceholder')}
                className="mt-2 w-full rounded-xl border border-input bg-card px-4 py-3 font-normal outline-none focus:border-primary focus:ring-2 focus:ring-ring/30"
              />
            </label>

            <label htmlFor="input-customer-phone" className="block text-sm font-bold">
              {t('mobileNumber')}
              <input
                id="input-customer-phone"
                data-testid="input-customer-phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                maxLength={32}
                required
                value={customer.phone}
                onChange={(e) => update('phone', normalizeDigitsToAscii(e.target.value))}
                placeholder={t('phonePlaceholder')}
                className="mt-2 w-full rounded-xl border border-input bg-card px-4 py-3 font-normal outline-none focus:border-primary focus:ring-2 focus:ring-ring/30"
              />
              {showPhoneError && (
                <span
                  data-testid="error-checkout-phone"
                  className="mt-1.5 block text-xs font-semibold text-destructive"
                >
                  {language === 'ar' ? phoneValidation.errorAr : phoneValidation.errorEn}
                </span>
              )}
            </label>

            {/* Pickup / Delivery Date Categories */}
            <div className="space-y-3.5 rounded-2xl border border-border/80 bg-card/60 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="input-pickup-date" className="text-sm font-bold flex items-center gap-2">
                  <CalendarDays size={17} className="text-[hsl(9_54%_63%)]" />
                  <span>{isDelivery ? t('deliveryDate') : t('pickupDate')}</span>
                </label>
                {customer.date && (
                  <span className="rounded-full bg-[hsl(38_74%_63%/0.15)] px-3 py-1 text-xs font-semibold text-[hsl(34_65%_34%)] dark:text-[hsl(38_74%_63%)] flex items-center gap-1.5">
                    <span>🌙</span>
                    <span>{formatDualDate(customer.date, language, sightingOffset)}</span>
                  </span>
                )}
              </div>

              {/* Date Presets Grid */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <button
                  type="button"
                  aria-pressed={dateCategory === 'today' && customer.date === todayInfo.iso}
                  data-testid="button-date-today"
                  onClick={() => selectDatePreset('today')}
                  className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border p-2.5 sm:p-3 text-xs font-bold transition-all ${
                    dateCategory === 'today' && customer.date === todayInfo.iso
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <span className="text-xs sm:text-sm">{t('todayLabel')}</span>
                  <span className="text-[10px] font-medium opacity-80">
                    {language === 'ar' ? todayInfo.formattedAr : todayInfo.formattedEn}
                  </span>
                  <span
                    className={`text-[10px] font-semibold ${
                      dateCategory === 'today' && customer.date === todayInfo.iso
                        ? 'text-[hsl(38_74%_63%)]'
                        : 'text-[hsl(34_65%_34%)] dark:text-[hsl(38_74%_63%)]'
                    }`}
                  >
                    🌙 {language === 'ar' ? todayInfo.hijriFormattedAr : todayInfo.hijriFormattedEn}
                  </span>
                </button>

                <button
                  type="button"
                  aria-pressed={dateCategory === 'tomorrow' && customer.date === tomorrowInfo.iso}
                  data-testid="button-date-tomorrow"
                  onClick={() => selectDatePreset('tomorrow')}
                  className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border p-2.5 sm:p-3 text-xs font-bold transition-all ${
                    dateCategory === 'tomorrow' && customer.date === tomorrowInfo.iso
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <span className="text-xs sm:text-sm">{t('tomorrowLabel')}</span>
                  <span className="text-[10px] font-medium opacity-80">
                    {language === 'ar' ? tomorrowInfo.formattedAr : tomorrowInfo.formattedEn}
                  </span>
                  <span
                    className={`text-[10px] font-semibold ${
                      dateCategory === 'tomorrow' && customer.date === tomorrowInfo.iso
                        ? 'text-[hsl(38_74%_63%)]'
                        : 'text-[hsl(34_65%_34%)] dark:text-[hsl(38_74%_63%)]'
                    }`}
                  >
                    🌙 {language === 'ar' ? tomorrowInfo.hijriFormattedAr : tomorrowInfo.hijriFormattedEn}
                  </span>
                </button>

                <button
                  type="button"
                  aria-pressed={dateCategory === 'thisWeek'}
                  data-testid="button-date-this-week"
                  onClick={() => selectDatePreset('thisWeek')}
                  className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border p-2.5 sm:p-3 text-xs font-bold transition-all ${
                    dateCategory === 'thisWeek'
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <span className="text-xs sm:text-sm">{t('thisWeekLabel')}</span>
                  <span className="text-[10px] font-medium opacity-80">
                    7 {language === 'ar' ? 'أيام بالتاريخين' : 'days dual'}
                  </span>
                </button>

                <button
                  type="button"
                  aria-pressed={dateCategory === 'custom'}
                  data-testid="button-date-custom"
                  onClick={() => selectDatePreset('custom')}
                  className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border p-2.5 sm:p-3 text-xs font-bold transition-all ${
                    dateCategory === 'custom'
                      ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-1 ring-[hsl(38_74%_63%)]'
                      : 'border-border bg-card text-foreground hover:bg-muted/70'
                  }`}
                >
                  <span className="text-xs sm:text-sm">{t('customDateLabel')}</span>
                  <span className="text-[10px] font-medium opacity-80">
                    {customer.date && dateCategory === 'custom' ? customer.date : '📅'}
                  </span>
                </button>
              </div>

              {/* Eid Milestones Quick Presets */}
              {eidMilestones.length > 0 && (
                <div className="rounded-xl border border-[hsl(38_74%_63%/0.35)] bg-gradient-to-r from-[hsl(38_74%_63%/0.08)] to-transparent p-3 sm:p-4 animate-in fade-in duration-200">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <Sparkles size={16} className="text-[hsl(38_74%_63%)]" />
                      <span className="text-xs font-bold text-foreground">
                        {t('eidMilestonesTitle')}
                      </span>
                    </div>
                    <span className="text-[10px] font-semibold text-muted-foreground">
                      {t('eidDirectBooking')}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {eidMilestones.map((milestone) => {
                      const isSelected = customer.date === milestone.isoDate;
                      return (
                        <button
                          key={milestone.id}
                          type="button"
                          aria-pressed={isSelected}
                          data-testid={`button-eid-${milestone.id}`}
                          onClick={() => selectDatePreset('eid', milestone.isoDate)}
                          className={`relative flex flex-col items-center justify-center gap-1 rounded-xl border p-2.5 sm:p-3 text-center transition-all ${
                            isSelected
                              ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-md ring-2 ring-[hsl(38_74%_63%)]'
                              : 'border-[hsl(38_74%_63%/0.3)] bg-card/90 text-foreground hover:border-[hsl(38_74%_63%)] hover:bg-[hsl(38_74%_63%/0.05)]'
                          }`}
                        >
                          <span className="text-xs sm:text-sm font-bold">
                            {language === 'ar' ? milestone.titleAr : milestone.titleEn}
                          </span>
                          <span
                            className={`text-[10px] font-semibold ${
                              isSelected
                                ? 'text-[hsl(38_74%_63%)]'
                                : 'text-[hsl(34_65%_34%)] dark:text-[hsl(38_74%_63%)]'
                            }`}
                          >
                            {language === 'ar' ? milestone.subtitleAr : milestone.subtitleEn}
                          </span>
                          <span className="text-[10px] opacity-80 font-mono">
                            {language === 'ar'
                              ? `${milestone.dayNameAr} ${milestone.gregorianFormattedAr}`
                              : `${milestone.dayNameEn}, ${milestone.gregorianFormattedEn}`}
                          </span>
                          {isSelected && (
                            <span className="absolute -top-1.5 -end-1.5 grid size-5 place-items-center rounded-full bg-[hsl(38_74%_63%)] text-[hsl(164_31%_18%)] shadow-xs">
                              <Check size={11} strokeWidth={3} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Days of this week list */}
              {dateCategory === 'thisWeek' && (
                <div className="rounded-xl border border-border/80 bg-muted/40 p-3 animate-in fade-in duration-200">
                  <p className="mb-2.5 text-[11px] font-bold text-muted-foreground">
                    {isDelivery ? t('selectDeliveryDay') : t('selectPickupDay')}
                  </p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-7">
                    {weekDays.map((day) => {
                      const isSelected = customer.date === day.iso;
                      return (
                        <button
                          key={day.iso}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => update('date', day.iso)}
                          className={`flex flex-col items-center justify-center rounded-lg p-2 text-center transition-all ${
                            isSelected
                              ? 'border border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white font-bold shadow-sm'
                              : 'border border-border/70 bg-card text-foreground hover:border-primary/50'
                          }`}
                        >
                          <span className="text-xs font-bold">
                            {language === 'ar' ? day.dayNameAr : day.dayNameEn}
                          </span>
                          <span className="text-[10px] opacity-80 mt-0.5">
                            {language === 'ar' ? day.formattedAr : day.formattedEn}
                          </span>
                          <span
                            className={`text-[9px] font-semibold mt-0.5 ${
                              isSelected ? 'text-[hsl(38_74%_63%)]' : 'text-[hsl(34_65%_34%)] dark:text-[hsl(38_74%_63%)]'
                            }`}
                          >
                            🌙 {language === 'ar' ? day.hijriFormattedAr : day.hijriFormattedEn}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Calendar Date Input (hidden from tab order when not custom) */}
              {dateCategory === 'custom' && (
                <div className="block animate-in fade-in duration-200">
                  <input
                    id="input-pickup-date"
                    data-testid="input-pickup-date"
                    type="date"
                    value={customer.date}
                    onChange={(e) => update('date', e.target.value)}
                    min={todayInfo.iso}
                    className="w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none focus:border-primary focus:ring-2 focus:ring-ring/30"
                  />
                  {customer.date && (
                    <p className="mt-2 text-xs text-muted-foreground flex items-center gap-1.5 font-medium">
                      <span>🌙</span>
                      <span>{formatDualDate(customer.date, language, sightingOffset)}</span>
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Pickup / Delivery Time Slots */}
            <div className="space-y-3 rounded-2xl border border-border/80 bg-card/60 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="select-pickup-time" className="text-sm font-bold flex items-center gap-2">
                  <Clock3 size={17} className="text-[hsl(9_54%_63%)]" />
                  <span>{isDelivery ? t('deliveryTimeSlot') : t('pickupTimeSlot')}</span>
                </label>
                {customer.time && (
                  <span className="rounded-full bg-[hsl(164_31%_18%/0.1)] dark:bg-[hsl(38_74%_63%/0.15)] px-2.5 py-1 text-xs font-bold text-[hsl(164_31%_24%)] dark:text-[hsl(38_74%_63%)]">
                    {formatPickupTimeSlot(customer.time, language)}
                  </span>
                )}
              </div>

              {/* Period Tabs */}
              <div className="flex flex-wrap gap-1.5 text-xs font-semibold">
                <button
                  type="button"
                  aria-pressed={timePeriod === 'all'}
                  onClick={() => setTimePeriod('all')}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${
                    timePeriod === 'all'
                      ? 'bg-primary text-primary-foreground font-bold shadow-xs'
                      : 'bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('allSlots')}
                </button>
                <button
                  type="button"
                  aria-pressed={timePeriod === 'morning'}
                  onClick={() => setTimePeriod('morning')}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${
                    timePeriod === 'morning'
                      ? 'bg-primary text-primary-foreground font-bold shadow-xs'
                      : 'bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('morningSlot')}
                </button>
                <button
                  type="button"
                  aria-pressed={timePeriod === 'afternoon'}
                  onClick={() => setTimePeriod('afternoon')}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${
                    timePeriod === 'afternoon'
                      ? 'bg-primary text-primary-foreground font-bold shadow-xs'
                      : 'bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('afternoonSlot')}
                </button>
                <button
                  type="button"
                  aria-pressed={timePeriod === 'evening'}
                  onClick={() => setTimePeriod('evening')}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${
                    timePeriod === 'evening'
                      ? 'bg-primary text-primary-foreground font-bold shadow-xs'
                      : 'bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('eveningSlot')}
                </button>
              </div>

              {/* Time Slots Grid */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
                {filteredSlots.map((slot) => {
                  const isSelected = customer.time === slot.time;
                  return (
                    <button
                      key={slot.time}
                      type="button"
                      aria-pressed={isSelected}
                      data-testid={`slot-${slot.time}`}
                      onClick={() => update('time', slot.time)}
                      className={`flex items-center justify-center gap-1 rounded-xl border p-2.5 text-xs font-bold transition-all ${
                        isSelected
                          ? 'border-[hsl(38_74%_63%)] bg-[hsl(164_31%_18%)] text-white shadow-sm ring-1 ring-[hsl(38_74%_63%)]'
                          : 'border-border bg-card text-foreground hover:border-primary/50 hover:bg-muted/50'
                      }`}
                    >
                      {isSelected && <Check size={13} className="text-[hsl(38_74%_63%)] shrink-0" />}
                      <span>{language === 'ar' ? slot.labelAr : slot.labelEn}</span>
                    </button>
                  );
                })}
              </div>

              {/* Exact time select dropdown */}
              <div className="flex items-center gap-2 pt-2 border-t border-border/60">
                <label htmlFor="select-pickup-time" className="text-xs text-muted-foreground shrink-0">
                  {t('customTimeOption')}:
                </label>
                <select
                  id="select-pickup-time"
                  data-testid="select-pickup-time"
                  value={customer.time}
                  onChange={(e) => update('time', e.target.value)}
                  className="flex-1 rounded-lg border border-input bg-card px-3 py-1.5 text-xs font-normal outline-none focus:border-primary"
                >
                  {PICKUP_TIME_SLOTS.map((s) => (
                    <option key={s.time} value={s.time}>
                      {language === 'ar' ? s.labelAr : s.labelEn} ({s.time})
                    </option>
                  ))}
                  {!PICKUP_TIME_SLOTS.some((s) => s.time === customer.time) && customer.time && (
                    <option value={customer.time}>{customer.time}</option>
                  )}
                </select>
              </div>
            </div>

            {/* Selected Time Banner */}
            {customer.date && customer.time && (
              <div className="flex items-center gap-2.5 rounded-xl border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.12)] p-3 text-xs">
                <Clock3 size={16} className="text-[hsl(9_54%_63%)] shrink-0" />
                <div className="text-foreground">
                  <span className="font-bold text-[hsl(164_31%_18%)] dark:text-[hsl(38_74%_63%)]">
                    {isDelivery ? t('selectedDeliveryNotice') : t('selectedPickupNotice')}:
                  </span>{' '}
                  <span className="font-bold underline decoration-[hsl(38_74%_63%)] decoration-2 underline-offset-2">
                    {formatDualDate(customer.date, language, sightingOffset)} — {formatPickupTimeSlot(customer.time, language)}
                  </span>
                </div>
              </div>
            )}

            {/* Notes */}
            <label htmlFor="input-order-notes" className="block text-sm font-bold">
              {t('kitchenNote')} <span className="font-normal text-muted-foreground">{t('optional')}</span>
              <textarea
                id="input-order-notes"
                data-testid="input-order-notes"
                maxLength={500}
                value={customer.notes}
                onChange={(e) => update('notes', e.target.value)}
                placeholder={t('notePlaceholder')}
                rows={3}
                className="mt-2 w-full resize-none rounded-xl border border-input bg-card px-4 py-3 font-normal outline-none focus:border-primary focus:ring-2 focus:ring-ring/30"
              />
            </label>

            {error && (
              <div
                role="alert"
                className="lg:hidden rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs font-semibold text-destructive"
              >
                {errorMessage || t('saveError')}
              </div>
            )}
          </div>
        </div>

        <aside className="h-fit rounded-2xl bg-[hsl(164_31%_18%)] p-5 text-[hsl(39_45%_94%)] sticky top-24 shadow-xl border border-[hsl(38_74%_63%/0.25)]">
          <div className="mb-4 flex items-center justify-between gap-2 border-b border-[hsl(39_45%_94%/0.15)] pb-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-[hsl(38_74%_63%)]">
                {t('orderSummary')}
              </p>
              <p className="mt-0.5 text-xs text-[hsl(39_18%_69%)]">
                {cartLines.length} {t('selections')}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="button-clear-cart-details"
                onClick={onClearCart}
                title={language === 'ar' ? 'إفراغ السلة' : 'Clear Box'}
                className="inline-flex items-center gap-1 rounded-lg bg-red-500/20 px-2 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/35 transition-colors"
              >
                <Trash2 size={12} />
                <span>{language === 'ar' ? 'إفراغ' : 'Clear'}</span>
              </button>
              <button
                type="button"
                data-testid="button-edit-box-aside"
                onClick={onBack}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[hsl(39_45%_94%/0.1)] px-2.5 py-1.5 text-xs font-semibold text-[hsl(38_74%_63%)] hover:bg-[hsl(39_45%_94%/0.2)] transition-colors"
              >
                <Pencil size={12} />
                <span>{t('editBox')}</span>
              </button>
            </div>
          </div>

          {/* Itemized List */}
          <div className="max-h-64 overflow-y-auto space-y-3 pe-1 divide-y divide-[hsl(39_45%_94%/0.1)]">
            {cartLines.map((line) => (
              <div key={line.key} className="pt-2.5 first:pt-0 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 min-w-0">
                  <img
                    src={line.category.imageUrl || getCategoryFallbackImage(line.category.name)}
                    alt=""
                    className="size-10 rounded-lg object-cover border border-[hsl(39_45%_94%/0.2)] shrink-0"
                    onError={(e) => {
                      const target = e.currentTarget;
                      if (target.dataset.fallbackApplied) return;
                      target.dataset.fallbackApplied = '1';
                      target.src = getCategoryFallbackImage(line.category.name);
                    }}
                  />
                  <div className="min-w-0">
                    <p className="font-semibold text-white truncate text-xs sm:text-sm">{line.category.name}</p>
                    <p className="text-[11px] text-[hsl(39_18%_69%)]">
                      {line.unit === 'amount'
                        ? t('byAmount')
                        : `${line.quantity} ${getUnitLabel(line.unit, language)} × ${formatMoney(line.unitPrice)}`}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="font-mono-ui font-bold text-[hsl(38_74%_63%)] text-sm">
                    {formatMoney(line.lineTotal)}
                  </span>
                  <button
                    type="button"
                    data-testid={`button-remove-details-line-${line.key}`}
                    onClick={() => onRemoveLine(line.key)}
                    title={language === 'ar' ? 'إزالة من السلة' : 'Remove item'}
                    aria-label={language === 'ar' ? `إزالة ${line.category.name}` : `Remove ${line.category.name}`}
                    className="grid size-6 place-items-center rounded-md text-white/60 hover:bg-red-500/30 hover:text-white transition-colors"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="my-4 border-t border-dashed border-[hsl(39_45%_94%/0.2)]" />

          {/* Total Section */}
          <div className="flex items-baseline justify-between">
            <span className="text-xs uppercase tracking-wider text-[hsl(39_18%_69%)] font-bold">{t('grandTotal')}</span>
            <span data-testid="text-aside-grand-total" className="font-display text-3xl font-bold text-[hsl(38_74%_63%)]">
              {formatMoney(total)}
            </span>
          </div>

          <p className="mt-3 text-xs leading-5 text-[hsl(39_18%_69%)]">
            {isDelivery ? t('deliveryFeeNotice') : t('paymentInPerson')}
          </p>

          <HoneypotField value={honeypot} onChange={onHoneypotChange} fieldId="hp-order-website" />
          <TurnstileWidget
            siteKey={turnstileSiteKey}
            language={language}
            action="order"
            resetSignal={turnstileResetSignal}
            onVerify={onTurnstileVerify}
            className="mt-3"
          />

          <button
            type="submit"
            data-testid="button-place-order"
            disabled={!valid || isPending || !turnstileReady}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[hsl(38_74%_63%)] px-4 py-3 text-sm font-bold text-[hsl(164_31%_18%)] transition-transform hover:scale-[1.01] disabled:opacity-45 shadow-lg"
          >
            {isPending ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
            {isPending
              ? t('sendingRequest')
              : isDelivery
              ? t('placeDeliveryRequest')
              : t('placeRequest')}
          </button>
          {error && (
            <p role="alert" className="mt-3 text-xs font-semibold text-[hsl(9_82%_76%)]">
              {errorMessage || t('saveError')}
            </p>
          )}
        </aside>

        {/* Mobile Floating Sticky Checkout Dock */}
        <div className="fixed bottom-4 inset-x-3.5 z-40 lg:hidden animate-in fade-in slide-in-from-bottom-3">
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-[hsl(164_31%_18%)] p-3 px-4 text-white shadow-2xl border border-[hsl(38_74%_63%/0.3)] backdrop-blur-md">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-[hsl(38_74%_63%)]">{t('grandTotal')}</p>
              <p className="font-display text-xl font-bold text-white">{formatMoney(total)}</p>
            </div>
            <button
              type="button"
              data-testid="button-place-order-mobile"
              disabled={!valid || isPending || !turnstileReady}
              onClick={onSubmit}
              className="inline-flex items-center gap-2 rounded-xl bg-[hsl(38_74%_63%)] px-5 py-2.5 text-xs font-bold text-[hsl(164_31%_18%)] hover:brightness-95 disabled:opacity-45 shadow-md active:scale-95 transition-all"
            >
              {isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
              <span>
                {isPending
                  ? t('sendingRequest')
                  : isDelivery
                  ? t('placeDeliveryRequest')
                  : t('placeRequest')}
              </span>
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

function OnScreenReceipt({ order }: { order: Order }) {
  const { t, language, formatMoney } = useLanguage();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const formattedDate = order.createdAt ? String(order.createdAt).slice(0, 10) : '';
  const isDelivery = order.deliveryMethod === 'delivery';

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copyOrderNumber = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard
        .writeText(order.orderNumber)
        .then(() => {
          setCopied(true);
          if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
        })
        .catch(() => {});
    }
  };

  return (
    <div
      data-testid="on-screen-receipt"
      className="mx-auto mt-8 w-full max-w-xl text-start rounded-3xl border border-border bg-card p-6 sm:p-8 shadow-xl transition-all"
    >
      {/* Receipt Top Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-6">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-2 rounded-full bg-[hsl(153_28%_48%)]" />
            <span className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">
              {t('receiptCardTitle')}
            </span>
          </div>
          <h2 className="mt-1 font-display text-2xl sm:text-3xl font-bold text-foreground">
            {language === 'ar' ? 'حلويات فتوح' : 'Fatouh Sweets'}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('receiptSubtitle')}</p>
        </div>
        <div className="flex flex-col items-end">
          <div className="inline-flex items-center gap-1.5 rounded-xl bg-muted px-3 py-1.5 text-xs font-bold font-mono">
            <span className="text-muted-foreground">#</span>
            <span className="text-primary">{order.orderNumber}</span>
            <button
              type="button"
              onClick={copyOrderNumber}
              aria-label={language === 'ar' ? 'نسخ رقم الطلب' : 'Copy order number'}
              className="ms-1 text-muted-foreground hover:text-foreground transition-colors"
              title={language === 'ar' ? 'نسخ رقم الطلب' : 'Copy order number'}
            >
              {copied ? <Check size={13} className="text-green-600" /> : <Copy size={13} />}
            </button>
          </div>
          <span className="mt-1.5 text-[11px] text-muted-foreground">{formattedDate}</span>
        </div>
      </div>

      {/* Customer & Pickup / Delivery Details */}
      <div className="mt-6 rounded-2xl bg-muted/40 p-4 border border-border/60">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
            {t('customerDetails')}
          </p>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
              isDelivery
                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {isDelivery ? <Truck size={12} /> : <Store size={12} />}
            <span>{isDelivery ? t('homeDelivery') : t('storePickup')}</span>
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 text-xs">
          <div>
            <span className="text-muted-foreground block">{t('yourName')}:</span>
            <strong className="text-foreground text-sm font-semibold">{order.customerName}</strong>
          </div>
          <div>
            <span className="text-muted-foreground block">{t('mobileNumber')}:</span>
            <strong className="text-foreground text-sm font-mono" dir="ltr">
              {order.phoneNumber}
            </strong>
          </div>
          <div className="sm:col-span-2 flex items-center gap-2 pt-2 border-t border-border/40">
            <Clock3 size={15} className="text-[hsl(9_54%_63%)] shrink-0" />
            <div className="text-xs">
              <span className="text-muted-foreground">
                {isDelivery ? t('deliveryDate') : t('pickupDate')}:{' '}
              </span>
              <strong className="text-foreground font-semibold">
                {formatDualDate(order.pickupDate, language)} — {formatPickupTimeSlot(order.pickupTime, language)}
              </strong>
            </div>
          </div>
          {isDelivery && order.deliveryAddress && (
            <div
              data-testid="receipt-card-delivery-address"
              className="sm:col-span-2 flex items-start gap-2 rounded-xl border border-sky-500/25 bg-sky-500/8 p-2.5 text-xs"
            >
              <MapPin size={14} className="text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-bold text-foreground block">{t('deliveryAddressLabel')}:</span>
                <span className="text-foreground/90 leading-5">{order.deliveryAddress}</span>
              </div>
            </div>
          )}
          {order.notes && (
            <div className="sm:col-span-2 pt-2 border-t border-border/40 text-xs italic text-muted-foreground">
              <span>{t('kitchenNote')}: </span>
              <span className="text-foreground">“{order.notes}”</span>
            </div>
          )}
        </div>
      </div>

      {/* Ordered Items Table */}
      <div className="mt-6">
        <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-3">
          {t('orderedItems')}
        </p>
        <div className="overflow-x-auto rounded-2xl border border-border">
          <table className="w-full text-xs">
            <thead className="bg-muted text-muted-foreground font-semibold border-b border-border">
              <tr>
                <th className="py-2.5 px-3 text-start">{t('item')}</th>
                <th className="py-2.5 px-3 text-center">{t('qty')}</th>
                <th className="py-2.5 px-3 text-end">{t('subtotal')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border bg-card">
              {order.items.map((item) => (
                <tr key={item.id} className="hover:bg-muted/20">
                  <td className="py-3 px-3">
                    <div className="font-semibold text-foreground">{item.categoryName}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {getUnitLabel(item.unit, language)}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-center font-bold text-foreground">
                    {item.quantity} {getUnitLabel(item.unit, language)}
                  </td>
                  <td className="py-3 px-3 text-end font-mono font-bold text-foreground" dir="ltr">
                    {formatMoney(item.subtotal)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Financials & Totals */}
      <div className="mt-6 space-y-2 border-t border-border pt-4">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t('paymentMethod')}:</span>
          <strong className="text-foreground">{isDelivery ? t('cashOnDelivery') : t('cashAtPickup')}</strong>
        </div>
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t('paymentStatus')}:</span>
          <strong className="text-foreground">{isDelivery ? t('unpaidDeliveryNotice') : t('unpaidPickupNotice')}</strong>
        </div>
        <div className="my-2 border-t border-dashed border-border" />
        <div className="flex items-baseline justify-between pt-1">
          <span className="text-sm font-bold text-foreground">{t('grandTotal')}:</span>
          <span className="font-display text-2xl sm:text-3xl font-bold text-primary" dir="ltr">
            {formatMoney(order.totalPrice)}
          </span>
        </div>
        {isDelivery && (
          <p
            data-testid="receipt-delivery-fee-notice"
            className="mt-2 rounded-xl bg-sky-500/8 px-3 py-2 text-[11px] font-medium text-sky-800 dark:text-sky-200 border border-sky-500/20"
          >
            {t('deliveryFeeNotice')}
          </p>
        )}
      </div>

      {/* Footer Reminder */}
      <div className="mt-6 rounded-2xl bg-[hsl(38_74%_63%/0.12)] p-3.5 border border-[hsl(38_74%_63%/0.35)] flex items-start gap-2.5 text-xs text-foreground">
        <ShieldCheck size={18} className="text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)] shrink-0 mt-0.5" />
        <div>
          <p className="font-bold text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)]">
            {isDelivery ? t('keepOrderNumberDelivery') : t('keepOrderNumber')}
          </p>
          <p className="mt-0.5 text-muted-foreground text-[11px]">
            {language === 'ar'
              ? 'يمكنك دائماً متابعة وتتبع حالة طلبك باستخدام رقم الطلب أو رقم الهاتف.'
              : 'You can track the progress of your order anytime using your order number or phone.'}
          </p>
        </div>
      </div>
    </div>
  );
}

function OrderSuccess({ order, onReset }: { order: Order; onReset: () => void }) {
  const { t } = useLanguage();
  const isDelivery = order.deliveryMethod === 'delivery';
  return (
    <section className="mx-auto max-w-2xl py-12 sm:py-16 text-center">
      <div className="mx-auto grid size-16 place-items-center rounded-[22px] bg-[hsl(153_28%_48%/0.16)] text-[hsl(153_38%_30%)] shadow-sm">
        <Check size={30} />
      </div>
      <p className="mt-7 text-xs font-bold uppercase tracking-[0.2em] text-[hsl(9_54%_63%)]">
        {t('requestReceived')}
      </p>
      <h1 className="mt-3 font-display text-4xl sm:text-5xl">{t('sweetsOnList')}</h1>
      <p className="mx-auto mt-4 max-w-md leading-7 text-muted-foreground">
        {isDelivery ? t('requestSentDelivery') : t('requestSent')}
      </p>

      {/* On-Screen Full Receipt Breakdown */}
      <OnScreenReceipt order={order} />

      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <button
          type="button"
          data-testid="button-print-receipt"
          onClick={() => window.print()}
          className="inline-flex items-center gap-2 rounded-xl bg-[hsl(9_54%_55%)] px-5 py-3 text-sm font-bold text-white shadow-md hover:bg-[hsl(9_54%_48%)] transition-colors"
        >
          <Printer size={16} /> {isDelivery ? t('printDeliveryReceipt') : t('printReceipt')}
        </button>
        <Link
          href={`/track?orderNumber=${encodeURIComponent(order.orderNumber)}`}
          data-testid="link-track-success"
          className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground shadow-md hover:bg-primary/90 transition-colors"
        >
          {t('trackOrder')} <ArrowRight size={16} className="rtl:rotate-180" />
        </Link>
        <button
          type="button"
          data-testid="link-order-another"
          onClick={onReset}
          className="rounded-xl border border-border bg-card px-5 py-3 text-sm font-bold hover:bg-muted transition-colors"
        >
          {t('orderAnother')}
        </button>
      </div>

      <PrintableReceipt order={order} />
    </section>
  );
}

function TrackPage() {
  const { t, language } = useLanguage();
  const initialQuery = useMemo(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      const orderNumber = normalizeDigitsToAscii((sp.get('orderNumber') || '').trim().replace(/^#+/, ''));
      const phone = normalizeDigitsToAscii((sp.get('phone') || '').trim());
      return { orderNumber, phone };
    } catch {
      return { orderNumber: '', phone: '' };
    }
  }, []);

  const [mode, setMode] = useState<'orderNumber' | 'phone'>(
    initialQuery.phone && !initialQuery.orderNumber ? 'phone' : 'orderNumber',
  );
  const [value, setValue] = useState(initialQuery.orderNumber || initialQuery.phone);
  const [params, setParams] = useState<{ orderNumber?: string; phone?: string }>(() =>
    initialQuery.orderNumber
      ? { orderNumber: initialQuery.orderNumber }
      : initialQuery.phone
      ? { phone: initialQuery.phone }
      : {},
  );
  const trackQuery = useTrackOrder(params, {
    query: { enabled: Boolean(params.orderNumber || params.phone), queryKey: getTrackOrderQueryKey(params) },
  });
  const orders = Array.isArray(trackQuery.data) ? trackQuery.data : [];

  const handleTrackSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned =
      mode === 'orderNumber'
        ? normalizeDigitsToAscii(value.trim()).replace(/^#+/, '')
        : normalizeDigitsToAscii(value.trim());
    if (!cleaned) return;
    const nextParams = mode === 'orderNumber' ? { orderNumber: cleaned } : { phone: cleaned };
    const isSame =
      nextParams.orderNumber === params.orderNumber && nextParams.phone === params.phone;
    if (isSame) {
      void trackQuery.refetch();
    } else {
      setParams(nextParams);
    }
  };

  const trackErrorMsg = trackQuery.isError
    ? extractCleanApiError(trackQuery.error, '')
    : '';
  const isClientStatusError =
    trackQuery.error instanceof ApiError &&
    trackQuery.error.status >= 400 &&
    trackQuery.error.status < 500 &&
    Boolean(trackErrorMsg);

  return (
    <div className="min-h-[100dvh] bg-background surface-grid">
      <PublicHeader />
      <main className="mx-auto max-w-4xl px-5 pb-20 pt-12 md:px-10 md:pt-24">
        <div className="mx-auto max-w-xl text-center">
          <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-[hsl(38_74%_63%/0.25)] text-[hsl(164_31%_18%)]">
            <Search size={22} />
          </div>
          <p className="mt-6 text-xs font-bold uppercase tracking-[0.2em] text-[hsl(9_54%_63%)]">
            {t('pickupStarts')}
          </p>
          <h1 className="mt-3 font-display text-5xl">{t('findOrder')}</h1>
          <p className="mt-4 text-sm leading-6 text-muted-foreground">{t('trackHelp')}</p>
          <div className="mt-8 rounded-2xl border border-border bg-card p-2 shadow-sm">
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
              <button
                type="button"
                aria-pressed={mode === 'orderNumber'}
                data-testid="button-track-order-number"
                onClick={() => setMode('orderNumber')}
                className={`rounded-lg py-2 text-xs font-bold transition-colors ${
                  mode === 'orderNumber' ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t('orderNumber')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'phone'}
                data-testid="button-track-phone"
                onClick={() => setMode('phone')}
                className={`rounded-lg py-2 text-xs font-bold transition-colors ${
                  mode === 'phone' ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t('mobile')}
              </button>
            </div>
            <form onSubmit={handleTrackSubmit} className="mt-3 flex gap-2">
              <input
                aria-label={mode === 'orderNumber' ? t('orderNumber') : t('mobile')}
                type={mode === 'phone' ? 'tel' : 'text'}
                inputMode={mode === 'phone' ? 'tel' : 'text'}
                data-testid="input-track-value"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={
                  mode === 'orderNumber'
                    ? language === 'ar'
                      ? 'مثال: 83921'
                      : 'e.g. 83921'
                    : language === 'ar'
                    ? 'مثال: 010 1234 5678'
                    : 'e.g. 010 1234 5678'
                }
                className="min-w-0 flex-1 rounded-xl border border-input bg-background px-4 py-3 text-sm outline-none focus:border-primary"
              />
              <button
                type="submit"
                data-testid="button-find-order"
                disabled={!value.trim() || trackQuery.isFetching}
                className="rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/90 active:scale-95 transition-all disabled:opacity-40"
              >
                {trackQuery.isFetching ? <Loader2 size={17} className="animate-spin" /> : t('find')}
              </button>
            </form>
          </div>
        </div>
        {trackQuery.isError && (
          <div className="mx-auto mt-8 max-w-xl">
            {isClientStatusError ? (
              <div
                role="alert"
                className="rounded-2xl border border-destructive/30 bg-destructive/10 p-5 text-center text-sm font-semibold text-destructive"
              >
                {trackErrorMsg}
              </div>
            ) : (
              <QueryError retry={() => trackQuery.refetch()} />
            )}
          </div>
        )}
        {params.orderNumber || params.phone ? (
          !trackQuery.isLoading && !trackQuery.isError && orders.length === 0 ? (
            <div className="mx-auto mt-8 max-w-xl rounded-2xl border border-dashed border-border p-10 text-center">
              <p className="font-display text-2xl">{t('noOrder')}</p>
              <p className="mt-2 text-sm text-muted-foreground">{t('checkDetails')}</p>
            </div>
          ) : (
            <div className="mt-10 space-y-4">
              {orders.map((order) => (
                <TrackCard key={order.id} order={order} />
              ))}
            </div>
          )
        ) : null}

        <footer className="mt-14 border-t border-border/60 pt-6 pb-4 text-center text-xs text-muted-foreground">
          <p className="text-[11px]">
            {language === 'ar'
              ? `© ${new Date().getFullYear()} حلويات فتوح — لخدمتكم طوال أيام العيد`
              : `© ${new Date().getFullYear()} Fatouh Sweets — Fresh Eid Sweets`}
          </p>
          <div className="mt-3">
            <StorefrontDeveloperCredit language={language} />
          </div>
        </footer>
      </main>
    </div>
  );
}

function TrackCard({ order }: { order: Order }) {
  const { language, t, formatMoney } = useLanguage();
  const statuses: OrderStatus[] = ['pending', 'accepted', 'preparing', 'ready', 'delivered'];
  const currentIndex = statuses.indexOf(order.status);
  const deposit = order.depositAmount ?? 0;
  const remaining = order.remainingBalance !== undefined ? order.remainingBalance : Math.max(0, order.totalPrice - deposit);
  const isPaid = order.paymentStatus === 'paid' || (remaining <= 0 && order.totalPrice > 0);
  const isRejected = order.status === 'rejected';

  return (
    <article data-testid={`card-tracked-order-${order.id}`} className="rounded-2xl border border-border bg-card p-5 md:p-7 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="font-mono-ui text-xs text-muted-foreground">{order.orderNumber}</p>
          <h2 className="mt-1 font-display text-3xl">{getStatusLabel(order.status, language)}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold ${
              order.deliveryMethod === 'delivery'
                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {order.deliveryMethod === 'delivery' ? <Truck size={12} /> : <Store size={12} />}
            <span>{order.deliveryMethod === 'delivery' ? t('deliveryBadge') : t('pickupBadge')}</span>
          </span>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${isPaid ? 'bg-[hsl(153_28%_48%/0.15)] text-[hsl(153_38%_30%)]' : deposit > 0 ? 'bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)]' : 'bg-muted text-muted-foreground'}`}>
            {getPaymentStatusLabel(order.paymentStatus || (isPaid ? 'paid' : deposit > 0 ? 'partially_paid' : 'unpaid'), language)}
          </span>
          <StatusPill status={order.status} />
        </div>
      </div>
      {isRejected ? (
        <div className="mt-6 rounded-xl border border-destructive/30 bg-destructive/8 p-4 text-center">
          <p className="text-sm font-bold text-destructive">{t('orderDeclinedTitle')}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t('orderDeclinedHint')}</p>
        </div>
      ) : (
        <div className="mt-8 grid grid-cols-5 items-start">
          {statuses.map((status, index) => (
            <div key={status} className="relative flex flex-col items-center gap-2 text-center">
              {index < statuses.length - 1 && (
                <span
                  aria-hidden="true"
                  className={`absolute top-4 start-1/2 w-full h-0.5 transition-colors pointer-events-none ${
                    index < currentIndex ? 'bg-[hsl(38_74%_63%)]' : 'bg-border'
                  }`}
                />
              )}
              <div
                className={`relative z-10 grid size-8 place-items-center rounded-full border-2 bg-card ${
                  index <= currentIndex
                    ? 'border-[hsl(38_74%_63%)] bg-[hsl(38_74%_63%)] text-[hsl(164_31%_18%)]'
                    : 'border-border text-muted-foreground'
                }`}
              >
                {index < currentIndex ? <Check size={14} /> : <span className="text-[10px]">{index + 1}</span>}
              </div>
              <span className="text-[10px] font-bold leading-4 text-muted-foreground px-0.5">{getStatusLabel(status, language)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-7 grid gap-3 border-t border-border pt-5 text-sm sm:grid-cols-4">
        <div>
          <p className="text-xs text-muted-foreground">
            {order.deliveryMethod === 'delivery' ? t('deliveryDate') : t('pickup')}
          </p>
          <p className="mt-1 font-semibold">{formatDualDate(order.pickupDate, language)} — {formatPickupTimeSlot(order.pickupTime, language)}</p>
          {order.deliveryMethod === 'delivery' && (
            <p className="mt-1 text-[11px] text-muted-foreground flex items-center gap-1">
              <MapPin size={11} className="shrink-0" />
              <span className="truncate">{t('deliveryScheduledBadge')}</span>
            </p>
          )}
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{t('forCustomer')}</p>
          <p className="mt-1 font-semibold">{order.customerName}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{t('total')}</p>
          <p className="mt-1 font-mono-ui text-xs font-bold text-primary">{formatMoney(order.totalPrice)}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{language === 'ar' ? 'العربون / المتبقي' : 'Deposit / Remaining'}</p>
          <p className="mt-1 font-mono-ui text-xs font-bold">
            {deposit > 0 ? (
              <span className="text-[hsl(38_74%_45%)]">{formatMoney(deposit)}</span>
            ) : (
              <span className="text-muted-foreground">{language === 'ar' ? 'بدون عربون' : 'No deposit'}</span>
            )}
            {' · '}
            <span className={remaining > 0 ? 'text-[hsl(9_54%_55%)]' : 'text-[hsl(153_38%_30%)]'}>
              {remaining > 0 ? (language === 'ar' ? `باقي ${formatMoney(remaining)}` : `${formatMoney(remaining)} left`) : (language === 'ar' ? 'مسدد' : 'Paid')}
            </span>
          </p>
        </div>
      </div>
    </article>
  );
}

function MetricCard({
  label,
  value,
  detail,
  icon: Icon,
  tone = 'gold',
  href,
}: {
  label: string;
  value: string | number;
  detail: string;
  icon: typeof BarChart3;
  tone?: 'gold' | 'rose' | 'green' | 'blue';
  href?: string;
}) {
  const colors = {
    gold: 'bg-[hsl(38_74%_63%/0.17)] text-[hsl(34_65%_35%)]',
    rose: 'bg-[hsl(9_54%_63%/0.14)] text-[hsl(9_54%_45%)]',
    green: 'bg-[hsl(153_28%_48%/0.14)] text-[hsl(153_38%_28%)]',
    blue: 'bg-[hsl(207_42%_88%)] text-[hsl(207_42%_28%)]',
  };
  const content = (
    <>
      <div className="flex items-start justify-between gap-2">
        <span className={`grid size-9 place-items-center rounded-xl ${colors[tone]}`}>
          <Icon size={17} />
        </span>
        {href && (
          <ArrowRight
            size={15}
            className="mt-1 rtl:rotate-180 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5"
          />
        )}
      </div>
      <p className="mt-5 text-xs font-bold ltr:uppercase ltr:tracking-[0.12em] rtl:tracking-normal text-muted-foreground">
        {label}
      </p>
      <p className="mt-1 font-display text-3xl font-bold tabular-nums text-foreground">{value}</p>
      <p className="mt-2 text-xs text-muted-foreground">{detail}</p>
    </>
  );

  const testId = `metric-${label.toLowerCase().replaceAll(' ', '-')}`;
  if (href) {
    return (
      <Link
        href={href}
        data-testid={testId}
        className="group lift block rounded-2xl border border-border bg-card p-5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        {content}
      </Link>
    );
  }

  return (
    <div data-testid={testId} className="rounded-2xl border border-border bg-card p-5">
      {content}
    </div>
  );
}

function AdminOverview() {
  const { t, language, formatMoney } = useLanguage();
  const access = useStaffAccess();
  const isOwner = access.role === 'owner';
  const canOrder = hasPermission(access, 'orders');
  const summaryQuery = useGetDashboardSummary({
    query: {
      queryKey: getGetDashboardSummaryQueryKey(),
      refetchInterval: 10_000,
    },
  });
  const shiftsOverviewQuery = useQuery<ShiftsOverviewResponse>({
    queryKey: ['/api/shifts/overview'],
    enabled: isOwner,
    refetchInterval: 15_000,
    queryFn: async () => {
      const res = await fetch('/api/shifts/overview', {
        headers: getStaffAuthHeaders(),
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to load staff shifts');
      return res.json();
    },
  });
  const todayAnalyticsParams: GetDashboardAnalyticsParams = {
    timeframe: 'today',
    statusMode: 'delivered',
  };
  const todayAnalyticsQuery = useGetDashboardAnalytics(todayAnalyticsParams, {
    query: {
      queryKey: getGetDashboardAnalyticsQueryKey(todayAnalyticsParams),
      refetchInterval: 15_000,
    },
  });
  const todayLocal = () => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };
  const todayStr = todayLocal();
  const displayDateLabel = useMemo(() => formatCairoDisplayDate(language), [language]);

  const ordersQuery = useListOrders(undefined, {
    query: {
      enabled: canOrder,
      queryKey: getListOrdersQueryKey(),
      refetchInterval: 10_000,
    },
  });
  const summary = summaryQuery.data as DashboardSummary | undefined;
  const [printingOrder, setPrintingOrder] = useState<Order | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [forceClosingShiftId, setForceClosingShiftId] = useState<number | null>(null);
  const [pendingStatusOverride, setPendingStatusOverride] = useState<{ order: Order; status: OrderStatus } | null>(null);
  const [overviewOverrideSubmitting, setOverviewOverrideSubmitting] = useState(false);
  const [overviewOverrideError, setOverviewOverrideError] = useState('');
  const [overviewOverrideCode, setOverviewOverrideCode] = useState<string | undefined>(undefined);
  const selectedQuery = useGetOrder(selectedId ?? 0, {
    query: {
      enabled: canOrder && selectedId !== null,
      queryKey: getGetOrderQueryKey(selectedId ?? 0),
    },
  });
  const updateOrder = useUpdateOrder();

  useEffect(() => {
    if (!printingOrder) return;
    const handleAfterPrint = () => {
      setPrintingOrder(null);
    };
    window.addEventListener('afterprint', handleAfterPrint);
    const timer = window.setTimeout(() => {
      window.print();
    }, 80);
    return () => {
      window.removeEventListener('afterprint', handleAfterPrint);
      window.clearTimeout(timer);
    };
  }, [printingOrder]);

  const handleForceEndShift = async (shiftId: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const confirmMsg = language === 'ar'
      ? 'هل تريد إنهاء هذه الوردية المفتوحة يدوياً وحفظ إيرادها الحالي؟'
      : 'Force-close this active shift now and lock its delivered revenue?';
    if (!window.confirm(confirmMsg)) return;
    setForceClosingShiftId(shiftId);
    try {
      const res = await fetch(`/api/shifts/${shiftId}/force-end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getStaffAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ notes: language === 'ar' ? 'إغلاق يدوي بواسطة المالك' : 'Force-closed by owner' }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to force-close shift');
      }
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
    } catch (err: any) {
      alert(err?.message || (language === 'ar' ? 'تعذر إنهاء الوردية.' : 'Failed to close shift.'));
    } finally {
      setForceClosingShiftId(null);
    }
  };

  const handleStatusChange = (order: Order, status: OrderStatus) => {
    if (status === order.status) return;
    if (!isOwner && order.status === 'delivered') {
      setOverviewOverrideError('');
      setOverviewOverrideCode(undefined);
      setPendingStatusOverride({ order, status });
      return;
    }
    updateOrder.mutate(
      {
        orderId: order.id,
        data: { status },
      },
      {
        onSuccess: (updated) => {
          if (updated) {
            queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
          }
          ordersQuery.refetch();
          summaryQuery.refetch();
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey({ status: 'pending' }) });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
          queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
        },
        onError: (err) => {
          alert(
            extractCleanApiError(
              err,
              language === 'ar'
                ? 'تعذر تحديث حالة الطلب. برجاء المحاولة لاحقاً.'
                : 'Failed to update order status. Please try again.',
            ),
          );
        },
      },
    );
  };

  const handleConfirmOverviewOverride = async (password: string, reason: string) => {
    if (!pendingStatusOverride || overviewOverrideSubmitting) return;
    const { order, status } = pendingStatusOverride;
    setOverviewOverrideSubmitting(true);
    setOverviewOverrideError('');
    setOverviewOverrideCode(undefined);
    try {
      const updated = await patchOrderWithOverride(order.id, { status }, password, reason);
      if (updated) {
        queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
      }
      ordersQuery.refetch();
      summaryQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey({ status: 'pending' }) });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
      setPendingStatusOverride(null);
    } catch (err) {
      const apiErr = err as OverrideApiError;
      setOverviewOverrideError(apiErr.message || (language === 'ar' ? 'فشل تأكيد التعديل.' : 'Override failed.'));
      setOverviewOverrideCode(apiErr.code);
    } finally {
      setOverviewOverrideSubmitting(false);
    }
  };

  const handlePrint = (order: Order) => {
    setPrintingOrder(order);
  };

  const allOrders = Array.isArray(ordersQuery.data) ? ordersQuery.data : [];
  const queueOrders = useMemo(() => {
    // Show orders that need attention:
    // 1. All pending orders (new pickup requests waiting for staff confirmation)
    // 2. Orders with pickup scheduled for today or created today
    // 3. Active orders currently preparing or ready
    const activeOrRelevant = allOrders.filter((order) => {
      const isPending = order.status === 'pending';
      const isTodayPickup = order.pickupDate === todayStr;
      const isTodayCreated = order.createdAt ? getCairoDateStr(order.createdAt) === todayStr : false;
      const isActive = ['accepted', 'preparing', 'ready'].includes(order.status);
      return isPending || isTodayPickup || isTodayCreated || isActive;
    });

    const list = activeOrRelevant.length > 0 ? activeOrRelevant : allOrders;
    return [...list].sort((a, b) => {
      // Pending orders always at the top
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (b.status === 'pending' && a.status !== 'pending') return 1;
      // Then newest created first
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [allOrders, todayStr]);

  const visibleQueueOrders = queueOrders.slice(0, 8);
  const pendingCount = summary?.pendingOrders ?? 0;
  const lowStockCount = summary?.lowStockCount ?? 0;

  if (summaryQuery.isLoading) return <PageLoader label={t('loading')} />;
  if (summaryQuery.isError) return <QueryError retry={() => summaryQuery.refetch()} />;
  return (
    <div className="mx-auto max-w-[1440px]">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-[hsl(9_54%_48%)]">
            {displayDateLabel}
          </p>
          <h1 className="mt-1.5 font-display text-3xl sm:text-4xl md:text-5xl font-bold">{t('counterOverview')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t('overviewDescription')}</p>
        </div>
        {hasPermission(access, 'orders') && (
          <Link
            href="/admin/orders"
            data-testid="link-open-queue"
            className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-sm font-bold text-foreground shadow-2xs hover:bg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            {t('openQueue')} <ArrowRight size={16} className="rtl:rotate-180" />
          </Link>
        )}
      </div>
      <div className="mt-7 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label={t('needsReply')}
          value={pendingCount}
          detail={t('newPickupRequests')}
          icon={Bell}
          tone={pendingCount > 0 ? 'gold' : 'green'}
          href={hasPermission(access, 'orders') ? '/admin/orders?status=pending' : undefined}
        />
        <MetricCard
          label={t('todaysPickups')}
          value={summary?.todayOrders ?? 0}
          detail={t('allTimeSlots')}
          icon={CalendarDays}
          tone="blue"
          href={hasPermission(access, 'orders') ? '/admin/orders?timeframe=today' : undefined}
        />
        <MetricCard
          label={t('acceptedRevenue')}
          value={formatMoney(summary?.acceptedRevenue ?? 0)}
          detail={t('confirmedOrders')}
          icon={TrendingUp}
          tone="green"
          href="/admin/analytics"
        />
        <MetricCard
          label={t('lowStockItems')}
          value={lowStockCount}
          detail={t('worthChecking')}
          icon={Package}
          tone={lowStockCount > 0 ? 'rose' : 'green'}
          href={hasPermission(access, 'inventory') ? '/admin/categories' : undefined}
        />
      </div>
      <div className="mt-8 grid gap-5 xl:grid-cols-[1.25fr_.75fr]">
        <section className="rounded-2xl border border-border bg-card p-4 sm:p-5 md:p-6 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-muted-foreground">
                {t('pickupQueue')}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <h2 className="font-display text-2xl font-bold">{t('activeQueueTitle')}</h2>
                {queueOrders.length > 0 && (
                  <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-bold text-muted-foreground tabular-nums">
                    {queueOrders.length > visibleQueueOrders.length
                      ? language === 'ar'
                        ? `عرض ${visibleQueueOrders.length} من ${queueOrders.length}`
                        : `Showing ${visibleQueueOrders.length} of ${queueOrders.length}`
                      : queueOrders.length}
                  </span>
                )}
              </div>
            </div>
            {canOrder && (
              <Link
                href="/admin/orders"
                data-testid="link-view-all-orders"
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-bold text-[hsl(9_54%_45%)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{t('viewAll')}</span>
                <ArrowRight size={13} className="rtl:rotate-180" />
              </Link>
            )}
          </div>
          {!canOrder ? (
            <div className="my-8 rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
              {language === 'ar'
                ? 'عرض تفاصيل الطلبيات متاح فقط للموظفين المصرح لهم بإدارة الطلبات.'
                : 'Detailed order queue requires the Orders permission.'}
            </div>
          ) : ordersQuery.isLoading ? (
            <PageLoader label={t('loadingOrders')} />
          ) : queueOrders.length === 0 ? (
            <EmptyQueue />
          ) : (
            <div className="mt-5 divide-y divide-border">
              {visibleQueueOrders.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  onClick={() => setSelectedId(order.id)}
                  onPrint={() => handlePrint(order)}
                />
              ))}
            </div>
          )}
        </section>
        <div className="space-y-5">
          <section className="rounded-2xl bg-[hsl(164_31%_18%)] p-6 text-[hsl(39_45%_94%)]">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-[hsl(38_74%_63%)]">
                  {t('eidReadiness')}
                </p>
                <h2 className="mt-2 font-display text-3xl">{t('keepJoy')}</h2>
              </div>
              <Sparkles size={24} className="text-[hsl(38_74%_63%)]" />
            </div>
            <div className="mt-10 flex items-end gap-3">
              <span className="font-display text-7xl text-[hsl(38_74%_63%)] tabular-nums">
                {summary?.daysUntilEid ?? '—'}
              </span>
              <span className="pb-3 text-sm text-[hsl(39_18%_69%)]">{t('daysUntilEid')}</span>
            </div>
            <div className="mt-6 border-t border-sidebar-border pt-5">
              <div className="flex justify-between text-sm">
                <span className="text-[hsl(39_18%_69%)]">{t('topSeller')}</span>
                <span className="font-semibold">{summary?.topCategory || t('notEnoughData')}</span>
              </div>
              <Link
                href="/admin/analytics"
                data-testid="link-see-analytics"
                className="mt-5 inline-flex items-center gap-2 text-sm font-bold text-[hsl(38_74%_63%)] hover:underline"
              >
                {t('seePicture')} <ArrowRight size={15} className="rtl:rotate-180" />
              </Link>
            </div>
          </section>

          {/* Today's Top Sold Sweets Velocity Card */}
          <section className="rounded-2xl border border-border bg-card p-4 sm:p-5 md:p-6 overflow-hidden" data-testid="section-today-top-sold">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-muted-foreground">
                  {t('todayTopSold')}
                </p>
                <h3 className="mt-1 font-display text-lg font-bold">{t('todayTopSoldSubtitle')}</h3>
              </div>
              <div className="grid size-9 place-items-center rounded-xl bg-primary/10 text-primary">
                <TrendingUp size={18} />
              </div>
            </div>

            {todayAnalyticsQuery.isLoading ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                <Loader2 className="mx-auto size-5 animate-spin text-primary" />
              </div>
            ) : (() => {
              const activeSold = (todayAnalyticsQuery.data?.categoryTotals || [])
                .filter((cat) => (cat.totalWeightKg ?? 0) > 0 || (cat.boxesSold ?? 0) > 0 || (cat.piecesSold ?? 0) > 0 || (cat.ordersCount ?? 0) > 0)
                .slice(0, 4);

              if (activeSold.length === 0) {
                return (
                  <div className="mt-4 rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                    {t('noSalesInPeriod')}
                  </div>
                );
              }

              return (
                <div className="mt-4 divide-y divide-border">
                  {activeSold.map((item) => (
                    <div key={item.categoryName} className="py-2.5 first:pt-0 last:pb-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          {item.imageUrl ? (
                            <img
                              src={item.imageUrl}
                              alt={item.categoryName}
                              className="size-8 rounded-lg object-cover shrink-0"
                            />
                          ) : (
                            <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-xs">
                              <Package size={14} className="text-muted-foreground" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <p className="truncate text-xs font-bold">{item.categoryName}</p>
                            <p className="text-[11px] text-muted-foreground tabular-nums">
                              {item.unit === 'box'
                                ? `${item.boxesSold ?? item.totalWeightKg ?? 0} ${t('box')}`
                                : item.unit === 'piece'
                                ? `${item.piecesSold ?? item.totalWeightKg ?? 0} ${t('piece')}`
                                : `${(item.totalWeightKg ?? 0).toFixed(1)} ${language === 'ar' ? 'كجم' : 'kg'} (${item.kilosSold ?? 0}×1 + ${item.halfKilosSold ?? 0}×½)`}
                            </p>
                          </div>
                        </div>
                        <div className="text-end shrink-0 ps-1.5">
                          <p className="text-xs font-bold text-foreground tabular-nums">
                            {formatMoney(item.revenue)}
                          </p>
                          <p className="text-[11px] text-muted-foreground tabular-nums">
                            {item.ordersCount ?? 0} {t('ordersCol')}
                          </p>
                        </div>
                      </div>
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-secondary">
                        <div
                          className="h-full bg-primary transition-all duration-300"
                          style={{ width: `${Math.min(100, item.revenueShare ?? 0)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}

            <div className="mt-4 border-t border-border pt-3">
              <Link
                href="/admin/analytics?timeframe=today"
                className="flex items-center justify-between text-xs font-bold text-primary hover:underline"
              >
                <span>{t('viewFullReport')}</span>
                <ArrowRight size={13} className="rtl:rotate-180" />
              </Link>
            </div>
          </section>
        </div>
      </div>

      {/* Owner-Only: Today's Staff Shifts & Delivered Revenue */}
      {isOwner && (
        <section
          data-testid="section-owner-staff-shifts"
          className="mt-6 rounded-2xl border border-border bg-card p-5 md:p-6 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
            <div className="flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
                <Users size={19} />
              </span>
              <div>
                <h2 className="font-display text-xl font-bold">{t('staffShiftsToday')}</h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {language === 'ar'
                    ? `${shiftsOverviewQuery.data?.summary.totalActiveShifts ?? 0} نشطة · ${shiftsOverviewQuery.data?.summary.totalClosedShifts ?? 0} منتهية · إجمالي الإيراد المسلّم: ${formatMoney(shiftsOverviewQuery.data?.summary.totalDeliveredRevenue ?? 0)}`
                    : `${shiftsOverviewQuery.data?.summary.totalActiveShifts ?? 0} active · ${shiftsOverviewQuery.data?.summary.totalClosedShifts ?? 0} closed · Total Delivered: ${formatMoney(shiftsOverviewQuery.data?.summary.totalDeliveredRevenue ?? 0)}`}
                </p>
              </div>
            </div>
            <Link
              href="/admin/team"
              className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2 text-xs font-bold text-foreground hover:bg-muted transition-colors"
            >
              <span>{t('manageTeam')}</span>
              <ArrowRight size={13} className="rtl:rotate-180" />
            </Link>
          </div>

          {shiftsOverviewQuery.isLoading ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              <Loader2 className="mx-auto size-5 animate-spin text-primary" />
            </div>
          ) : (() => {
            const combinedShifts = [
              ...(shiftsOverviewQuery.data?.activeShifts ?? []),
              ...(shiftsOverviewQuery.data?.closedShifts ?? []),
            ];
            if (combinedShifts.length === 0) {
              return (
                <div className="mt-4 rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                  {t('noShiftsRecorded')}
                </div>
              );
            }
            return (
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {combinedShifts.map((shift) => (
                  <article
                    key={shift.id}
                    data-testid={`card-overview-shift-${shift.id}`}
                    className="group lift flex flex-col justify-between rounded-2xl border border-border bg-muted/25 p-4 hover:border-primary/40 transition-colors"
                  >
                    <Link
                      href={`/admin/team/${encodeURIComponent(shift.userId)}`}
                      className="block flex-1"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-bold text-sm text-foreground">
                            {shift.employeeName || `@${shift.employeeUsername || shift.userId}`}
                          </p>
                          <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                            {formatShiftClockTime(shift.startedAt, language)} —{' '}
                            {shift.status === 'active'
                              ? language === 'ar'
                                ? 'الآن'
                                : 'Active'
                              : formatShiftClockTime(shift.endedAt, language)}
                          </p>
                        </div>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            shift.status === 'active'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-secondary text-muted-foreground'
                          }`}
                        >
                          {shift.status === 'active'
                            ? t('activeShift')
                            : language === 'ar'
                            ? 'مغلقة'
                            : 'Closed'}
                        </span>
                      </div>

                      <div className="mt-3 flex items-baseline justify-between border-t border-border/60 pt-2.5">
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {shift.deliveredOrdersCount}{' '}
                          {language === 'ar' ? 'طلبات مسلّمة' : 'delivered'}
                        </span>
                        <span className="font-display text-lg font-bold text-primary tabular-nums">
                          {formatMoney(shift.deliveredRevenue ?? 0)}
                        </span>
                      </div>
                    </Link>

                    {shift.status === 'active' && (
                      <button
                        type="button"
                        data-testid={`button-force-end-shift-${shift.id}`}
                        disabled={forceClosingShiftId === shift.id}
                        onClick={(e) => handleForceEndShift(shift.id, e)}
                        className="mt-3 w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-[11px] font-bold text-destructive hover:bg-destructive/15 disabled:opacity-50 transition-colors"
                      >
                        {forceClosingShiftId === shift.id ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Square size={11} className="fill-current" />
                        )}
                        <span>{language === 'ar' ? 'إنهاء الوردية يدوياً' : 'Force Close Shift'}</span>
                      </button>
                    )}
                  </article>
                ))}
              </div>
            );
          })()}
        </section>
      )}
      {selectedId !== null && (
        <OrderDetail
          order={selectedQuery.data || allOrders.find((o) => o.id === selectedId)}
          isLoading={selectedQuery.isLoading && !allOrders.some((o) => o.id === selectedId)}
          onClose={() => setSelectedId(null)}
          onStatus={handleStatusChange}
        />
      )}
      {printingOrder && <PrintableReceipt order={printingOrder} printedByUsername={access.username || access.name} />}
      <OverridePasswordPromptModal
        isOpen={Boolean(pendingStatusOverride)}
        language={language}
        actionSummary={
          pendingStatusOverride
            ? language === 'ar'
              ? `أنت على وشك تغيير حالة الطلب رقم ${pendingStatusOverride.order.orderNumber} من «${getStatusLabel(pendingStatusOverride.order.status, language)}» إلى «${getStatusLabel(pendingStatusOverride.status, language)}».`
              : `You are about to change Order #${pendingStatusOverride.order.orderNumber} from "${getStatusLabel(pendingStatusOverride.order.status, language)}" to "${getStatusLabel(pendingStatusOverride.status, language)}".`
            : ''
        }
        isSubmitting={overviewOverrideSubmitting}
        errorMessage={overviewOverrideError}
        errorCode={overviewOverrideCode}
        onClose={() => {
          if (!overviewOverrideSubmitting) setPendingStatusOverride(null);
        }}
        onConfirm={handleConfirmOverviewOverride}
      />
    </div>
  );
}

function EmptyQueue() {
  const { t } = useLanguage();
  return <div className="my-8 rounded-xl border border-dashed border-border p-8 text-center"><Clock3 className="mx-auto text-muted-foreground" size={23} /><p className="mt-3 font-semibold">{t('queueClear')}</p><p className="mt-1 text-sm text-muted-foreground">{t('newRequestsHere')}</p></div>;
}

function OrderRow({ order, onClick, onPrint }: { order: Order; onClick?: () => void; onPrint?: () => void }) {
  const { language, formatMoney } = useLanguage();
  const itemCount = Array.isArray(order.items) ? order.items.length : 0;
  const itemsLabel =
    itemCount > 0
      ? language === 'ar'
        ? itemCount === 1
          ? 'صنف واحد'
          : itemCount === 2
          ? 'صنفان'
          : `${itemCount} أصناف`
        : `${itemCount} ${itemCount === 1 ? 'item' : 'items'}`
      : null;

  return (
    <div
      data-testid={`row-order-${order.id}`}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.();
        }
      }}
      className="flex flex-col sm:flex-row w-full sm:items-center justify-between gap-2.5 sm:gap-3 rounded-xl px-2.5 -mx-2.5 py-3 text-start cursor-pointer hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors"
    >
      <div className="flex items-center justify-between gap-2 min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3 text-start">
          <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-secondary text-xs font-bold text-foreground">
            {order.customerName.split(' ').map((n) => n[0]).slice(0, 2).join('')}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold text-foreground">{order.customerName}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span className="font-mono-ui">{order.orderNumber}</span>
              {order.pickupDate && (
                <>
                  <span>·</span>
                  <span>{order.pickupDate}</span>
                </>
              )}
              {order.pickupTime && (
                <>
                  <span>·</span>
                  <span className="font-mono-ui">{order.pickupTime}</span>
                </>
              )}
              {itemsLabel && (
                <>
                  <span>·</span>
                  <span>{itemsLabel}</span>
                </>
              )}
            </p>
          </div>
        </div>
        <div className="flex sm:hidden items-center gap-2 shrink-0">
          <StatusPill status={order.status} />
          <span className="text-xs font-bold text-primary tabular-nums">{formatMoney(order.totalPrice)}</span>
        </div>
      </div>

      <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0 pt-1.5 sm:pt-0 border-t border-border/40 sm:border-t-0">
        <div className="flex items-center gap-1.5 sm:gap-2 sm:border-e sm:border-border/60 sm:pe-3">
          <a
            href={getWhatsAppLink(order, language)}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            title={language === 'ar' ? 'إرسال إشعار واتساب للعميل' : 'Send WhatsApp update'}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[hsl(153_28%_48%/0.4)] bg-[hsl(153_28%_48%/0.1)] px-2.5 py-1.5 text-[11px] font-bold text-[hsl(153_38%_26%)] hover:bg-[hsl(153_28%_48%/0.2)] shadow-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MessageSquare size={13} />
            <span>{language === 'ar' ? 'واتساب' : 'WhatsApp'}</span>
          </a>
          {onPrint && (
            <button
              type="button"
              data-testid={`button-quick-print-${order.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onPrint();
              }}
              onKeyDown={(e) => e.stopPropagation()}
              title={language === 'ar' ? 'طباعة إيصال العميل (72mm)' : 'Print customer receipt (72mm)'}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[11px] font-bold text-foreground hover:bg-muted shadow-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Printer size={13} className="text-[hsl(38_74%_50%)]" />
              <span>{language === 'ar' ? 'طباعة' : 'Print'}</span>
            </button>
          )}
        </div>
        <div className="hidden sm:flex items-center gap-2.5">
          <StatusPill status={order.status} />
          <span className="min-w-[82px] text-end text-xs font-bold text-foreground tabular-nums">
            {formatMoney(order.totalPrice)}
          </span>
        </div>
      </div>
    </div>
  );
}

function OrdersPage() {
  const { language, t } = useLanguage();
  const access = useStaffAccess();
  const isOwner = access.role === 'owner';
  const queryClient = useQueryClient();
  const [pendingOverride, setPendingOverride] = useState<
    | { kind: 'status'; order: Order; nextStatus: OrderStatus }
    | { kind: 'bulk'; orderIds: number[]; status: OrderStatus; deliveredCount: number }
    | null
  >(null);
  const [overrideSubmitting, setOverrideSubmitting] = useState(false);
  const [overrideError, setOverrideError] = useState('');
  const [overrideCode, setOverrideCode] = useState<string | undefined>(undefined);
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const initialQuery = useMemo(() => parseOrdersQueryParams(searchString), [searchString]);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<OrderStatus | undefined>(() => initialQuery.status as OrderStatus | undefined);
  const [deliveryFilter, setDeliveryFilter] = useState<'all' | 'pickup' | 'delivery' | 'cashier'>('all');
  const [timeframe, setTimeframe] = useState<'all' | 'today' | 'week' | 'month' | 'custom'>(
    () => initialQuery.timeframe ?? 'all',
  );
  const [customDate, setCustomDate] = useState<string>('');
  const [selectedId, setSelectedId] = useState<number | null>(() => initialQuery.orderId ?? null);

  useEffect(() => {
    const parsed = parseOrdersQueryParams(searchString);
    if (parsed.status !== undefined) {
      setStatus(parsed.status as OrderStatus);
    } else if (searchString.includes('timeframe=')) {
      setStatus(undefined);
    }
    if (parsed.timeframe !== undefined) {
      setTimeframe(parsed.timeframe);
    }
    if (parsed.orderId !== undefined) {
      setSelectedId(parsed.orderId);
    }
  }, [searchString]);

  const handleStatusFilterChange = (nextStatus: OrderStatus | undefined) => {
    setStatus(nextStatus);
    const nextParams = new URLSearchParams(searchString.startsWith('?') ? searchString.slice(1) : searchString);
    if (nextStatus) {
      nextParams.set('status', nextStatus);
    } else {
      nextParams.delete('status');
    }
    const qs = nextParams.toString();
    setLocation(qs ? `/admin/orders?${qs}` : '/admin/orders', { replace: true });
  };
  const [startWithDepositEdit, setStartWithDepositEdit] = useState(false);
  const [quickPrintOrder, setQuickPrintOrder] = useState<Order | null>(null);

  const getTodayCairo = () => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };

  const getCairoDateStr = (dateVal: string | Date | undefined | null) => {
    if (!dateVal) return '';
    try {
      const d = typeof dateVal === 'string' ? new Date(dateVal) : dateVal;
      if (isNaN(d.getTime())) return String(dateVal).slice(0, 10);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
    } catch {
      return String(dateVal).slice(0, 10);
    }
  };

  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const params = useMemo(() => ({
    ...(debouncedSearch ? { search: debouncedSearch } : {}),
    ...(status ? { status } : {}),
    ...(deliveryFilter === 'pickup' || deliveryFilter === 'delivery' ? { deliveryMethod: deliveryFilter } : {}),
    ...(deliveryFilter === 'cashier' ? { source: 'cashier' } : {}),
    ...(timeframe !== 'all' && timeframe !== 'custom' ? { timeframe } : {}),
    ...(customDate && timeframe === 'custom' ? { date: customDate } : {}),
  }), [debouncedSearch, status, deliveryFilter, timeframe, customDate]);

  const ordersQuery = useListOrders(params as any, {
    query: {
      queryKey: getListOrdersQueryKey(params as any),
      refetchInterval: 30_000,
    },
  });
  const exportQuery = useExportOrders({ range: 'week' }, { query: { enabled: false, queryKey: getExportOrdersQueryKey({ range: 'week' }) } });
  const updateOrder = useUpdateOrder();
  const bulkUpdateOrder = useBulkUpdateOrderStatus();
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<number>>(new Set());
  const [bulkTargetStatus, setBulkTargetStatus] = useState<OrderStatus | null>(null);
  const [isConfirmingBulk, setIsConfirmingBulk] = useState(false);
  useEscapeKey(isConfirmingBulk && !bulkUpdateOrder.isPending, () => {
    setIsConfirmingBulk(false);
    setBulkTargetStatus(null);
  });
  const selectedQuery = useGetOrder(selectedId ?? 0, { query: { enabled: selectedId !== null, queryKey: getGetOrderQueryKey(selectedId ?? 0) } });
  const rawOrders = Array.isArray(ordersQuery.data) ? ordersQuery.data : [];

  const displayOrders = useMemo(() => {
    return rawOrders.filter((order) => {
      if (deliveryFilter === 'cashier') {
        if (!isCashierOrder(order)) return false;
      } else if (deliveryFilter !== 'all' && (order.deliveryMethod || 'pickup') !== deliveryFilter) {
        return false;
      }
      const todayStr = getTodayCairo();
      const createdCairo = getCairoDateStr(order.createdAt);

      if (timeframe === 'today') {
        return order.pickupDate === todayStr || createdCairo === todayStr;
      }
      if (timeframe === 'week') {
        const createdMs = order.createdAt ? new Date(order.createdAt).getTime() : NaN;
        if (!isNaN(createdMs) && (Date.now() - createdMs) <= 7 * 86400000 && (Date.now() - createdMs) >= -86400000) {
          return true;
        }
        if (order.pickupDate) {
          const pickupMs = new Date(`${order.pickupDate}T12:00:00Z`).getTime();
          if (!isNaN(pickupMs) && pickupMs >= Date.now() - 7 * 86400000 && pickupMs <= Date.now() + 7 * 86400000) {
            return true;
          }
        }
        return false;
      }
      if (timeframe === 'month') {
        const createdMs = order.createdAt ? new Date(order.createdAt).getTime() : NaN;
        if (!isNaN(createdMs) && (Date.now() - createdMs) <= 31 * 86400000 && (Date.now() - createdMs) >= -86400000) {
          return true;
        }
        if (order.pickupDate) {
          const pickupMs = new Date(`${order.pickupDate}T12:00:00Z`).getTime();
          if (!isNaN(pickupMs) && pickupMs >= Date.now() - 31 * 86400000 && pickupMs <= Date.now() + 31 * 86400000) {
            return true;
          }
        }
        return false;
      }
      if (timeframe === 'custom' && customDate) {
        return order.pickupDate === customDate || createdCairo === customDate;
      }
      return true;
    });
  }, [rawOrders, deliveryFilter, timeframe, customDate]);

  const paramsKey = useMemo(() => JSON.stringify(params), [params]);
  const lastParamsKeyRef = useRef<string>(paramsKey);
  const knownOrderIdsRef = useRef<Set<number>>(new Set());
  const initializedRef = useRef(false);

  useEffect(() => {
    if (lastParamsKeyRef.current !== paramsKey) {
      lastParamsKeyRef.current = paramsKey;
      initializedRef.current = false;
      knownOrderIdsRef.current.clear();
      setSelectedOrderIds(new Set());
    }
  }, [paramsKey]);

  useEffect(() => {
    if (Array.isArray(ordersQuery.data)) {
      const incomingIds = ordersQuery.data.map((o) => o.id);
      if (initializedRef.current) {
        const hasNew = incomingIds.some((id) => !knownOrderIdsRef.current.has(id));
        let soundOn = true;
        try {
          soundOn = localStorage.getItem('order_sound_enabled') !== 'false';
        } catch {}
        if (hasNew && soundOn) {
          playOrderChime();
        }
      }
      incomingIds.forEach((id) => knownOrderIdsRef.current.add(id));
      initializedRef.current = true;
    }
  }, [ordersQuery.data]);

  useEffect(() => {
    if (!quickPrintOrder) return;
    const handleAfterPrint = () => {
      setQuickPrintOrder(null);
    };
    window.addEventListener('afterprint', handleAfterPrint);
    const timer = window.setTimeout(() => {
      window.print();
    }, 80);
    return () => {
      window.removeEventListener('afterprint', handleAfterPrint);
      window.clearTimeout(timer);
    };
  }, [quickPrintOrder]);

  const handlePrintOrder = (order: Order) => {
    setQuickPrintOrder(order);
  };

  const changeStatus = (order: Order, next: OrderStatus) => {
    if (next === order.status) return;
    if (!isOwner && order.status === 'delivered') {
      setOverrideError('');
      setOverrideCode(undefined);
      setPendingOverride({ kind: 'status', order, nextStatus: next });
      return;
    }
    updateOrder.mutate(
      { orderId: order.id, data: { status: next } },
      {
        onSuccess: (updated) => {
          if (updated) {
            queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
          }
          queryClient.invalidateQueries({ queryKey: ['orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey({ status: 'pending' }) });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
          queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
        },
        onError: () => {
          alert(language === 'ar' ? 'تعذر تحديث حالة الطلب. برجاء المحاولة لاحقاً.' : 'Failed to update order status. Please try again.');
        },
      },
    );
  };
  const exportCsv = async () => {
    const result = await exportQuery.refetch();
    if (result.isError) {
      alert(language === 'ar' ? 'تعذر تصدير الطلبات حالياً. يرجى المحاولة مرة أخرى.' : 'Failed to export orders CSV. Please try again.');
      return;
    }
    if (result.data) {
      const url = URL.createObjectURL(new Blob([result.data], { type: 'text/csv' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'saffron-seed-orders.csv';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const allVisibleSelected = displayOrders.length > 0 && displayOrders.every((o) => selectedOrderIds.has(o.id));
  const someVisibleSelected = displayOrders.some((o) => selectedOrderIds.has(o.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedOrderIds((prev) => {
        const next = new Set(prev);
        for (const o of displayOrders) {
          next.delete(o.id);
        }
        return next;
      });
    } else {
      setSelectedOrderIds((prev) => {
        const next = new Set(prev);
        for (const o of displayOrders) {
          next.add(o.id);
        }
        return next;
      });
    }
  };

  const toggleSelectOrder = (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedOrderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedOrderIds(new Set());
  };

  const initiateBulkStatus = (target: OrderStatus) => {
    setBulkTargetStatus(target);
    setIsConfirmingBulk(true);
  };

  const executeBulkStatus = () => {
    if (!bulkTargetStatus || selectedOrderIds.size === 0) return;
    const visibleIdSet = new Set(displayOrders.map((o) => o.id));
    const orderIds = Array.from(selectedOrderIds).filter((id) => visibleIdSet.has(id));
    if (orderIds.length === 0) {
      setSelectedOrderIds(new Set());
      setIsConfirmingBulk(false);
      setBulkTargetStatus(null);
      return;
    }
    const ordersById = new Map(displayOrders.map((o) => [o.id, o]));
    const deliveredCount = orderIds.filter((id) => ordersById.get(id)?.status === 'delivered').length;
    if (!isOwner && deliveredCount > 0) {
      setIsConfirmingBulk(false);
      setBulkTargetStatus(null);
      setOverrideError('');
      setOverrideCode(undefined);
      setPendingOverride({ kind: 'bulk', orderIds, status: bulkTargetStatus, deliveredCount });
      return;
    }

    bulkUpdateOrder.mutate(
      {
        data: {
          orderIds,
          status: bulkTargetStatus,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: ['orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          queryClient.invalidateQueries({ queryKey: ['/api/dashboard/analytics'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
          queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
          setSelectedOrderIds(new Set());
          setIsConfirmingBulk(false);
          setBulkTargetStatus(null);
        },
        onError: () => {
          alert(language === 'ar' ? 'تعذر تحديث حالة الطلبات المحددة. برجاء المحاولة لاحقاً.' : 'Failed to update selected orders. Please try again.');
        },
      }
    );
  };

  const handleConfirmOrdersOverride = async (password: string, reason: string) => {
    if (!pendingOverride || overrideSubmitting) return;
    setOverrideSubmitting(true);
    setOverrideError('');
    setOverrideCode(undefined);
    try {
      if (pendingOverride.kind === 'status') {
        const updated = await patchOrderWithOverride(
          pendingOverride.order.id,
          { status: pendingOverride.nextStatus },
          password,
          reason,
        );
        if (updated) {
          queryClient.setQueryData(getGetOrderQueryKey(pendingOverride.order.id), updated);
        }
        queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(pendingOverride.order.id) });
      } else {
        await bulkUpdateStatusWithOverride(
          pendingOverride.orderIds,
          pendingOverride.status,
          password,
          reason,
        );
        setSelectedOrderIds(new Set());
      }
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey({ status: 'pending' }) });
      queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
      queryClient.invalidateQueries({ queryKey: ['/api/dashboard/analytics'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
      setPendingOverride(null);
    } catch (err) {
      const apiErr = err as OverrideApiError;
      setOverrideError(apiErr.message || (language === 'ar' ? 'فشل تأكيد التعديل.' : 'Override failed.'));
      setOverrideCode(apiErr.code);
    } finally {
      setOverrideSubmitting(false);
    }
  };

  return <div className="mx-auto max-w-[1440px]">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">{t('operations')}</p>
        <h1 className="mt-2 font-display text-4xl">{t('orderQueue')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('queueDescription')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          data-testid="button-orders-quick-pos"
          onClick={() => window.dispatchEvent(new CustomEvent('open-quick-pos'))}
          className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground shadow-xs hover:bg-primary/90 transition-all active:scale-95"
        >
          <Zap size={16} className="fill-current text-primary-foreground" />
          <span>{t('quickPosOrder')}</span>
        </button>
        <button type="button" data-testid="button-export-orders" onClick={exportCsv} disabled={exportQuery.isFetching} className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm font-bold text-foreground hover:bg-muted active:scale-95 transition-all disabled:opacity-50">{exportQuery.isFetching ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />} {t('exportWeek')}</button>
      </div>
    </div>

    {/* Search & Status Bar */}
    <div className="mt-6 flex flex-col gap-3 rounded-2xl border border-border bg-card p-3 md:flex-row">
      <div className="relative flex-1">
        <Search size={17} className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
        <input data-testid="input-order-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('searchOrders')} className="w-full rounded-xl bg-muted py-3 ps-10 pe-4 text-sm outline-none focus:ring-2 focus:ring-ring/30" />
      </div>
      <div className="flex items-center gap-2 overflow-auto">
        <Filter size={15} className="ms-2 shrink-0 text-muted-foreground" />
        <button type="button" data-testid="button-filter-all" onClick={() => handleStatusFilterChange(undefined)} className={`whitespace-nowrap rounded-lg px-3 py-2 text-xs font-bold ${!status ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}>{t('allOrders')}</button>
        {(['pending', 'accepted', 'preparing', 'ready', 'delivered', 'rejected'] as OrderStatus[]).map((item) => <button key={item} type="button" data-testid={`button-filter-${item}`} onClick={() => handleStatusFilterChange(item)} className={`whitespace-nowrap rounded-lg px-3 py-2 text-xs font-bold ${status === item ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}>{getStatusLabel(item, language)}</button>)}
      </div>
    </div>

    {/* Timeframe, Delivery Method & Date Search Toolbar */}
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-3 shadow-xs">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 rounded-xl border border-border bg-muted/50 p-1">
          <button
            type="button"
            data-testid="button-filter-delivery-all"
            onClick={() => setDeliveryFilter('all')}
            className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              deliveryFilter === 'all'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'الكل' : 'All'}
          </button>
          <button
            type="button"
            data-testid="button-filter-delivery-pickup"
            onClick={() => setDeliveryFilter('pickup')}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              deliveryFilter === 'pickup'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Store size={12} />
            <span>{t('pickupBadge')}</span>
          </button>
          <button
            type="button"
            data-testid="button-filter-delivery-delivery"
            onClick={() => setDeliveryFilter('delivery')}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              deliveryFilter === 'delivery'
                ? 'bg-sky-600 text-white shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Truck size={12} />
            <span>{t('deliveryBadge')}</span>
          </button>
          <button
            type="button"
            data-testid="button-filter-delivery-cashier"
            onClick={() => setDeliveryFilter('cashier')}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              deliveryFilter === 'cashier'
                ? 'bg-amber-600 text-white shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Zap size={12} />
            <span>{language === 'ar' ? 'كاشير' : 'Cashier'}</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 text-xs font-bold text-muted-foreground me-1">
          <CalendarDays size={15} className="text-primary" />
          <span>{language === 'ar' ? 'تصفية بالموعد:' : 'Time Period:'}</span>
        </div>

        <button
          type="button"
          data-testid="button-timeframe-all"
          onClick={() => { setTimeframe('all'); setCustomDate(''); }}
          className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
            timeframe === 'all'
              ? 'bg-primary text-primary-foreground shadow-xs'
              : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
          }`}
        >
          {language === 'ar' ? 'الكل' : 'All Time'}
        </button>

        <button
          type="button"
          data-testid="button-timeframe-today"
          onClick={() => { setTimeframe('today'); setCustomDate(''); }}
          className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all flex items-center gap-1.5 ${
            timeframe === 'today'
              ? 'bg-[hsl(9_54%_55%)] text-white shadow-xs'
              : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
          }`}
        >
          <Clock3 size={13} />
          <span>{language === 'ar' ? 'اليوم (Day)' : 'Today'}</span>
        </button>

        <button
          type="button"
          data-testid="button-timeframe-week"
          onClick={() => { setTimeframe('week'); setCustomDate(''); }}
          className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
            timeframe === 'week'
              ? 'bg-[hsl(38_74%_45%)] text-white shadow-xs'
              : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
          }`}
        >
          {language === 'ar' ? 'هذا الأسبوع (Week)' : 'This Week'}
        </button>

        <button
          type="button"
          data-testid="button-timeframe-month"
          onClick={() => { setTimeframe('month'); setCustomDate(''); }}
          className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
            timeframe === 'month'
              ? 'bg-[hsl(164_31%_25%)] text-white shadow-xs'
              : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
          }`}
        >
          {language === 'ar' ? 'هذا الشهر (Month)' : 'This Month'}
        </button>

        {/* Custom date input */}
        <div className="flex items-center gap-1.5 rounded-xl border border-border bg-muted/60 px-2.5 py-1 text-xs">
          <span className="text-[11px] text-muted-foreground">{language === 'ar' ? 'يوم محدد:' : 'Date:'}</span>
          <input
            type="date"
            value={customDate}
            onChange={(e) => {
              setCustomDate(e.target.value);
              if (e.target.value) setTimeframe('custom');
              else setTimeframe('all');
            }}
            className="bg-transparent text-xs font-bold outline-none cursor-pointer text-foreground"
          />
          {customDate && (
            <button
              type="button"
              onClick={() => { setCustomDate(''); setTimeframe('all'); }}
              className="text-muted-foreground hover:text-foreground p-0.5"
              title={language === 'ar' ? 'إلغاء تحديد التاريخ' : 'Clear date'}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Financial Metrics Summary for Filtered View */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="font-semibold">
          {language === 'ar' ? 'المعروض:' : 'Showing:'}{' '}
          <strong className="text-foreground font-mono-ui font-bold">{displayOrders.length}</strong> {language === 'ar' ? 'طلب' : 'orders'}
        </span>
        <span className="text-border">|</span>
        <span>
          {language === 'ar' ? 'الإجمالي:' : 'Total:'}{' '}
          <strong className="text-primary font-mono-ui font-bold">
            {money.format(displayOrders.reduce((sum, o) => sum + o.totalPrice, 0))}
          </strong>
        </span>
        <span className="text-border">|</span>
        <span className="text-[hsl(38_74%_40%)] font-semibold">
          {language === 'ar' ? 'العربونات المحصلة:' : 'Deposits:'}{' '}
          <strong className="font-mono-ui font-bold">
            {money.format(displayOrders.reduce((sum, o) => sum + (o.depositAmount ?? 0), 0))}
          </strong>
        </span>
        <span className="text-border">|</span>
        <span className="text-[hsl(9_54%_55%)] font-semibold">
          {language === 'ar' ? 'المتبقي:' : 'Remaining:'}{' '}
          <strong className="font-mono-ui font-bold">
            {money.format(displayOrders.reduce((sum, o) => sum + (o.remainingBalance !== undefined ? o.remainingBalance : Math.max(0, o.totalPrice - (o.depositAmount ?? 0))), 0))}
          </strong>
        </span>
      </div>
    </div>

    <div className="mt-5 overflow-hidden rounded-2xl border border-border bg-card">
      {ordersQuery.isLoading ? <PageLoader label={t('loadingOrders')} /> : ordersQuery.isError && rawOrders.length === 0 ? <div className="p-6"><QueryError retry={() => ordersQuery.refetch()} /></div> : displayOrders.length === 0 ? <div className="p-14 text-center"><Archive className="mx-auto text-muted-foreground" size={25} /><p className="mt-3 font-display text-2xl">{t('noOrdersView')}</p><p className="mt-1 text-sm text-muted-foreground">{language === 'ar' ? 'لا توجد طلبات تطابق هذه التصفية أو التاريخ المختار.' : t('clearSearch')}</p></div> : <>
        {/* Desktop Table Header (>= 1280px) */}
        <div className="hidden grid-cols-[38px_1.2fr_.8fr_.6fr_.65fr_.6fr_.45fr_.45fr] items-center gap-3 border-b border-border bg-muted/60 px-5 py-3 text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground xl:grid">
          <div className="flex items-center justify-center">
            <button
              type="button"
              data-testid="checkbox-select-all"
              onClick={toggleSelectAll}
              title={t('selectAllOrders')}
              className="grid size-5 place-items-center rounded-md border border-border bg-card transition-colors hover:border-primary cursor-pointer"
            >
              {allVisibleSelected ? (
                <CheckSquare size={16} className="text-primary fill-primary/10" />
              ) : someVisibleSelected ? (
                <Minus size={14} className="text-primary" />
              ) : (
                <Square size={16} className="text-muted-foreground" />
              )}
            </button>
          </div>
          <span>{t('customer')}</span>
          <span>{t('pickup')}</span>
          <span>{t('status')}</span>
          <span>{language === 'ar' ? 'السداد والعربون' : 'Payment & Deposit'}</span>
          <span className="text-end">{t('total')}</span>
          <span className="text-center">واتساب</span>
          <span className="text-center">{language === 'ar' ? 'طباعة' : 'Print'}</span>
        </div>

        {/* Mobile & Tablet Header with Select-All (< 1280px) */}
        <div className="flex items-center justify-between border-b border-border bg-muted/60 px-4 py-2.5 text-xs font-semibold text-muted-foreground xl:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              data-testid="checkbox-select-all-mobile"
              onClick={toggleSelectAll}
              title={t('selectAllOrders')}
              className="grid size-5 place-items-center rounded-md border border-border bg-card transition-colors hover:border-primary cursor-pointer"
            >
              {allVisibleSelected ? (
                <CheckSquare size={16} className="text-primary fill-primary/10" />
              ) : someVisibleSelected ? (
                <Minus size={14} className="text-primary" />
              ) : (
                <Square size={16} className="text-muted-foreground" />
              )}
            </button>
            <span>{allVisibleSelected ? (language === 'ar' ? 'إلغاء تحديد الكل' : 'Deselect all') : (language === 'ar' ? 'تحديد كل الطلبات' : 'Select all')}</span>
          </div>
          <span className="font-mono-ui text-[11px] font-bold text-foreground">
            {displayOrders.length} {language === 'ar' ? 'طلب' : 'orders'}
          </span>
        </div>
        <div className="divide-y divide-border">
          {displayOrders.map((order) => {
            const deposit = order.depositAmount ?? 0;
            const remaining = order.remainingBalance !== undefined ? order.remainingBalance : Math.max(0, order.totalPrice - deposit);
            const isPaid = order.paymentStatus === 'paid' || (remaining <= 0 && order.totalPrice > 0);
            const isSelected = selectedOrderIds.has(order.id);
            return (
              <div
                key={order.id}
                className={`transition-colors ${
                  isSelected ? 'bg-primary/5' : 'hover:bg-muted/30'
                }`}
              >
                {/* Mobile & Tablet Card Layout (< 1280px) */}
                <div className="flex flex-col gap-3 p-4 xl:hidden">
                  {/* Top Row: Customer Info & Status/Price */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <button
                        type="button"
                        data-testid={`checkbox-order-${order.id}`}
                        onClick={(e) => toggleSelectOrder(order.id, e)}
                        className="grid size-5 shrink-0 place-items-center rounded-md border border-border bg-card transition-colors hover:border-primary cursor-pointer"
                        aria-label={t('selectAllOrders')}
                      >
                        {isSelected ? (
                          <CheckSquare size={16} className="text-primary fill-primary/10" />
                        ) : (
                          <Square size={16} className="text-muted-foreground" />
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid={`button-open-order-${order.id}`}
                        onClick={() => { setSelectedId(order.id); setStartWithDepositEdit(false); }}
                        className="flex min-w-0 items-center gap-2.5 text-start"
                      >
                        <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-secondary text-xs font-bold text-foreground">
                          {order.customerName.split(' ').map((n) => n[0]).slice(0, 2).join('')}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <p className="truncate text-sm font-bold text-foreground">{order.customerName}</p>
                            <span
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold ${
                                order.deliveryMethod === 'delivery'
                                  ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                  : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              {order.deliveryMethod === 'delivery' ? <Truck size={10} /> : <Store size={10} />}
                              <span>{order.deliveryMethod === 'delivery' ? t('deliveryBadge') : t('pickupBadge')}</span>
                            </span>
                            {isCashierOrder(order) && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)] text-[10px] font-bold">
                                {language === 'ar' ? 'كاشير' : 'POS'}
                                {order.orderNumber.includes('-') && (
                                  <span className="opacity-80">
                                    ({language === 'ar' ? `دورة ${order.orderNumber.split('-')[1]}` : `C${order.orderNumber.split('-')[1]}`})
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                          <p className="font-mono-ui text-[11px] text-muted-foreground">{order.orderNumber} · {order.phoneNumber}</p>
                          {order.deliveryMethod === 'delivery' && order.deliveryAddress && (
                            <p className="mt-0.5 flex items-center gap-1 text-[11px] text-sky-700 dark:text-sky-300 truncate max-w-[230px]">
                              <MapPin size={10} className="shrink-0" />
                              <span className="truncate">{order.deliveryAddress}</span>
                            </p>
                          )}
                        </div>
                      </button>
                    </div>

                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <span className="font-mono-ui text-sm font-bold text-foreground">{money.format(order.totalPrice)}</span>
                      <div className="flex items-center gap-1">
                        {!isOwner && order.status === 'delivered' && (
                          <Lock
                            size={12}
                            className="text-amber-600 dark:text-amber-400 shrink-0"
                            aria-label={language === 'ar' ? 'مقفل بكلمة مرور المشرف' : 'Supervisor password protected'}
                          />
                        )}
                        <select
                          data-testid={`select-status-${order.id}`}
                          value={order.status}
                          onChange={(e) => changeStatus(order, e.target.value as OrderStatus)}
                          disabled={updateOrder.isPending || overrideSubmitting}
                          className={`rounded-full border-0 px-2.5 py-1 text-[11px] font-bold outline-none cursor-pointer ${statusTone[order.status]}`}
                        >
                          <option value="pending">{getStatusLabel('pending', language)}</option>
                          <option value="accepted">{getStatusLabel('accepted', language)}</option>
                          <option value="rejected">{getStatusLabel('rejected', language)}</option>
                          <option value="preparing">{getStatusLabel('preparing', language)}</option>
                          <option value="ready">{getStatusLabel('ready', language)}</option>
                          <option value="delivered">{getStatusLabel('delivered', language)}</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  {/* Middle Row: Pickup Date/Hijri & Payment/Deposit */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <CalendarDays size={14} className="text-muted-foreground shrink-0" />
                      <span className="font-semibold text-foreground">{order.pickupDate} · {formatPickupTimeSlot(order.pickupTime, language)}</span>
                      <span className="text-[11px] text-[hsl(38_74%_55%)] font-medium">🌙 {getHijriDateInfo(order.pickupDate).formattedAr}</span>
                    </div>

                    <div className="flex items-center gap-2">
                      {isPaid ? (
                        <span className="inline-flex items-center rounded-full bg-[hsl(153_28%_48%/0.15)] px-2.5 py-0.5 text-[10px] font-bold text-[hsl(153_38%_30%)]">
                          {language === 'ar' ? 'مدفوع بالكامل' : 'Paid in full'}
                        </span>
                      ) : deposit > 0 ? (
                        <span className="inline-flex items-center rounded-full bg-[hsl(38_74%_63%/0.2)] px-2.5 py-0.5 text-[10px] font-bold text-[hsl(34_65%_35%)]">
                          {language === 'ar' ? `عربون: ${deposit}` : `Dep: ${deposit}`}
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                          {language === 'ar' ? 'غير مدفوع' : 'Unpaid'}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedId(order.id);
                          setStartWithDepositEdit(true);
                        }}
                        className="text-[11px] text-primary hover:underline font-bold cursor-pointer"
                      >
                        {language === 'ar' ? (deposit > 0 ? 'تعديل' : '+ عربون') : (deposit > 0 ? 'Edit' : '+ Deposit')}
                      </button>
                    </div>
                  </div>

                  {/* Bottom Row: Actions Toolbar */}
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50">
                    <div className="flex items-center gap-2">
                      <a
                        href={getWhatsAppLink(order, language)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={language === 'ar' ? 'إرسال إشعار واتساب للعميل' : 'Send WhatsApp message'}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[hsl(153_28%_48%/0.4)] bg-[hsl(153_28%_48%/0.1)] px-3 py-1.5 text-xs font-bold text-[hsl(153_38%_30%)] hover:bg-[hsl(153_28%_48%/0.2)] transition-colors"
                      >
                        <MessageSquare size={13} />
                        <span>واتساب</span>
                      </a>

                      <button
                        type="button"
                        data-testid={`button-print-order-${order.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePrintOrder(order);
                        }}
                        title={language === 'ar' ? 'طباعة إيصال العميل (72mm)' : 'Print customer receipt (72mm)'}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted transition-colors cursor-pointer"
                      >
                        <Printer size={13} className="text-[hsl(38_74%_63%)]" />
                        <span>{language === 'ar' ? 'طباعة' : 'Print'}</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => { setSelectedId(order.id); setStartWithDepositEdit(false); }}
                      className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline px-2 py-1 cursor-pointer"
                    >
                      <span>{language === 'ar' ? 'تفاصيل الطلب' : 'Details'}</span>
                      <ArrowRight size={13} className="rtl:rotate-180" />
                    </button>
                  </div>
                </div>

                {/* Desktop Table Row (>= 1280px) */}
                <div className="hidden xl:grid xl:grid-cols-[38px_1.2fr_.8fr_.6fr_.65fr_.6fr_.45fr_.45fr] xl:items-center xl:gap-3 px-5 py-4">
                  {/* Desktop checkbox */}
                  <div className="flex items-center justify-center">
                    <button
                      type="button"
                      aria-label={language === 'ar' ? `تحديد الطلب ${order.orderNumber}` : `Select order ${order.orderNumber}`}
                      data-testid={`checkbox-order-desktop-${order.id}`}
                      onClick={(e) => toggleSelectOrder(order.id, e)}
                      className="grid size-5 place-items-center rounded-md border border-border bg-card transition-colors hover:border-primary cursor-pointer"
                    >
                      {isSelected ? (
                        <CheckSquare size={16} className="text-primary fill-primary/10" />
                      ) : (
                        <Square size={16} className="text-muted-foreground" />
                      )}
                    </button>
                  </div>

                  {/* Customer Column */}
                  <div className="flex min-w-0 items-center gap-2.5">
                    <button
                      type="button"
                      data-testid={`button-open-order-desktop-${order.id}`}
                      onClick={() => { setSelectedId(order.id); setStartWithDepositEdit(false); }}
                      className="flex min-w-0 items-center gap-3 text-start cursor-pointer"
                    >
                      <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-secondary text-xs font-bold">
                        {order.customerName.split(' ').map((n) => n[0]).slice(0, 2).join('')}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="truncate text-sm font-bold">{order.customerName}</p>
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold ${
                              order.deliveryMethod === 'delivery'
                                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {order.deliveryMethod === 'delivery' ? <Truck size={10} /> : <Store size={10} />}
                            <span>{order.deliveryMethod === 'delivery' ? t('deliveryBadge') : t('pickupBadge')}</span>
                          </span>
                          {isCashierOrder(order) && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)] text-[10px] font-bold">
                              {language === 'ar' ? 'كاشير' : 'POS'}
                              {order.orderNumber.includes('-') && (
                                <span className="opacity-80">
                                  ({language === 'ar' ? `دورة ${order.orderNumber.split('-')[1]}` : `C${order.orderNumber.split('-')[1]}`})
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                        <p className="font-mono-ui text-[10px] text-muted-foreground">{order.orderNumber} · {order.phoneNumber}</p>
                        {order.deliveryMethod === 'delivery' && order.deliveryAddress && (
                          <p className="mt-0.5 flex items-center gap-1 text-[10px] text-sky-700 dark:text-sky-300 truncate max-w-[220px]">
                            <MapPin size={10} className="shrink-0" />
                            <span className="truncate">{order.deliveryAddress}</span>
                          </p>
                        )}
                      </div>
                    </button>
                  </div>

                  <div>
                    <div className="flex flex-col">
                      <span className="font-semibold text-sm">{order.pickupDate} · {formatPickupTimeSlot(order.pickupTime, language)}</span>
                      <span className="text-[11px] text-[hsl(38_74%_55%)] font-medium">🌙 {getHijriDateInfo(order.pickupDate).formattedAr}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {!isOwner && order.status === 'delivered' && (
                      <Lock
                        size={12}
                        className="text-amber-600 dark:text-amber-400 shrink-0"
                        aria-label={language === 'ar' ? 'مقفل بكلمة مرور المشرف' : 'Supervisor password protected'}
                      />
                    )}
                    <select
                      aria-label={language === 'ar' ? `حالة الطلب ${order.orderNumber}` : `Status for ${order.orderNumber}`}
                      data-testid={`select-status-desktop-${order.id}`}
                      value={order.status}
                      onChange={(e) => changeStatus(order, e.target.value as OrderStatus)}
                      disabled={updateOrder.isPending || overrideSubmitting}
                      className={`rounded-full border-0 px-2.5 py-1 text-[11px] font-bold outline-none cursor-pointer ${statusTone[order.status]}`}
                    >
                      <option value="pending">{getStatusLabel('pending', language)}</option>
                      <option value="accepted">{getStatusLabel('accepted', language)}</option>
                      <option value="rejected">{getStatusLabel('rejected', language)}</option>
                      <option value="preparing">{getStatusLabel('preparing', language)}</option>
                      <option value="ready">{getStatusLabel('ready', language)}</option>
                      <option value="delivered">{getStatusLabel('delivered', language)}</option>
                    </select>
                  </div>

                  <div>
                    {isPaid ? (
                      <span className="inline-flex items-center rounded-full bg-[hsl(153_28%_48%/0.15)] px-2.5 py-0.5 text-[10px] font-bold text-[hsl(153_38%_30%)]">
                        {language === 'ar' ? 'مدفوع بالكامل' : 'Paid in full'}
                      </span>
                    ) : deposit > 0 ? (
                      <span className="inline-flex items-center rounded-full bg-[hsl(38_74%_63%/0.2)] px-2.5 py-0.5 text-[10px] font-bold text-[hsl(34_65%_35%)]">
                        {language === 'ar' ? `عربون: ${deposit}` : `Dep: ${deposit}`}
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        {language === 'ar' ? 'غير مدفوع' : 'Unpaid'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(order.id);
                        setStartWithDepositEdit(true);
                      }}
                      className="mt-1 block text-[10px] text-primary hover:underline font-bold cursor-pointer"
                    >
                      {language === 'ar' ? (deposit > 0 ? 'تعديل العربون' : '+ تسجيل عربون') : (deposit > 0 ? 'Edit deposit' : '+ Add deposit')}
                    </button>
                  </div>

                  <span className="font-mono-ui text-xs font-bold text-end">{money.format(order.totalPrice)}</span>

                  <div className="flex items-center justify-center">
                    <a
                      href={getWhatsAppLink(order, language)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={language === 'ar' ? 'إرسال إشعار واتساب للعميل' : 'Send WhatsApp message'}
                      className="inline-flex items-center gap-1 rounded-lg border border-[hsl(153_28%_48%/0.4)] bg-[hsl(153_28%_48%/0.1)] px-2.5 py-1.5 text-xs font-bold text-[hsl(153_38%_30%)] hover:bg-[hsl(153_28%_48%/0.2)] shadow-sm transition-colors"
                    >
                      <MessageSquare size={13} />
                      <span className="hidden sm:inline">واتساب</span>
                    </a>
                  </div>

                  <div className="flex items-center justify-center">
                    <button
                      type="button"
                      data-testid={`button-print-order-desktop-${order.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePrintOrder(order);
                      }}
                      title={language === 'ar' ? 'طباعة إيصال العميل (72mm)' : 'Print customer receipt (72mm)'}
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-bold text-foreground hover:bg-muted shadow-sm transition-colors cursor-pointer"
                    >
                      <Printer size={13} className="text-[hsl(38_74%_63%)]" />
                      <span>{language === 'ar' ? 'طباعة' : 'Print'}</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </>}
    </div>

    {/* Floating Bulk Action Dock */}
    {selectedOrderIds.size > 0 && (
      <div
        data-testid="floating-bulk-action-bar"
        className="fixed bottom-0 inset-x-0 sm:bottom-6 sm:inset-x-auto sm:left-1/2 sm:-translate-x-1/2 z-40 flex flex-wrap items-center justify-between gap-2.5 rounded-t-2xl sm:rounded-2xl border-t sm:border border-border bg-card/95 p-3 sm:px-5 shadow-2xl backdrop-blur-md max-w-full sm:max-w-[95vw] animate-in fade-in slide-in-from-bottom-4 duration-200"
      >
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="flex items-center gap-1.5 sm:gap-2">
            <span className="grid size-7 place-items-center rounded-lg bg-primary text-xs font-bold text-primary-foreground font-mono-ui">
              {selectedOrderIds.size}
            </span>
            <span className="text-xs font-bold whitespace-nowrap">
              {t('ordersSelectedCount')}
            </span>
          </div>
          <button
            type="button"
            onClick={clearSelection}
            className="rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors whitespace-nowrap cursor-pointer"
          >
            {t('clearSelection')}
          </button>
        </div>

        <div className="hidden h-5 w-px bg-border sm:block" />

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="hidden text-xs text-muted-foreground font-medium sm:inline whitespace-nowrap">
            {language === 'ar' ? 'تعديل الحالة إلى:' : 'Move to:'}
          </span>

          <button
            type="button"
            data-testid="bulk-action-accepted"
            onClick={() => initiateBulkStatus('accepted')}
            className="rounded-xl bg-[hsl(207_42%_88%)] px-3 py-1.5 text-xs font-bold text-[hsl(207_42%_30%)] hover:opacity-90 transition-opacity cursor-pointer"
          >
            {getStatusLabel('accepted', language)}
          </button>

          <button
            type="button"
            data-testid="bulk-action-preparing"
            onClick={() => initiateBulkStatus('preparing')}
            className="rounded-xl bg-[hsl(38_74%_63%/0.25)] px-3 py-1.5 text-xs font-bold text-[hsl(34_65%_35%)] hover:opacity-90 transition-opacity cursor-pointer"
          >
            {getStatusLabel('preparing', language)}
          </button>

          <button
            type="button"
            data-testid="bulk-action-ready"
            onClick={() => initiateBulkStatus('ready')}
            className="rounded-xl bg-[hsl(153_28%_48%/0.2)] px-3 py-1.5 text-xs font-bold text-[hsl(153_38%_30%)] hover:opacity-90 transition-opacity cursor-pointer"
          >
            {getStatusLabel('ready', language)}
          </button>

          <button
            type="button"
            data-testid="bulk-action-delivered"
            onClick={() => initiateBulkStatus('delivered')}
            className="rounded-xl bg-[hsl(164_31%_18%)] px-3 py-1.5 text-xs font-bold text-[hsl(39_45%_94%)] hover:opacity-90 transition-opacity shadow-xs cursor-pointer"
          >
            {getStatusLabel('delivered', language)}
          </button>

          <button
            type="button"
            data-testid="bulk-action-rejected"
            onClick={() => initiateBulkStatus('rejected')}
            className="rounded-xl bg-[hsl(9_54%_63%/0.15)] px-3 py-1.5 text-xs font-bold text-[hsl(9_54%_50%)] hover:opacity-90 transition-opacity cursor-pointer"
          >
            {getStatusLabel('rejected', language)}
          </button>
        </div>
      </div>
    )}

    {/* Confirmation Modal */}
    {isConfirmingBulk && bulkTargetStatus && (
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => {
          if (e.target === e.currentTarget && !bulkUpdateOrder.isPending) {
            setIsConfirmingBulk(false);
            setBulkTargetStatus(null);
          }
        }}
        className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-xs animate-in fade-in"
      >
        <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl animate-in zoom-in-95">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-xl">{t('confirmBulkStatusTitle')}</h3>
            <button
              type="button"
              aria-label={t('cancel')}
              disabled={bulkUpdateOrder.isPending}
              onClick={() => { setIsConfirmingBulk(false); setBulkTargetStatus(null); }}
              className="rounded-lg p-1 text-muted-foreground hover:bg-muted cursor-pointer disabled:opacity-50"
            >
              <X size={18} />
            </button>
          </div>

          <div className="mt-4 space-y-3">
            <p className="text-sm text-foreground">
              {t('confirmBulkStatusQuestion')}{' '}
              <strong className="font-mono-ui font-bold text-primary">{selectedOrderIds.size}</strong>{' '}
              {t('ordersTo')}{' '}
              <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-bold ${statusTone[bulkTargetStatus]}`}>
                {getStatusLabel(bulkTargetStatus, language)}
              </span>
              ؟
            </p>

            {bulkTargetStatus === 'rejected' && (
              <div className="rounded-xl border border-destructive/20 bg-destructive/10 p-3 text-xs text-destructive">
                <p className="font-bold flex items-center gap-1.5">
                  <AlertCircle size={15} />
                  <span>{t('rejectStockRefundNotice')}</span>
                </p>
              </div>
            )}
          </div>

          <div className="mt-6 flex items-center justify-end gap-2.5">
            <button
              type="button"
              disabled={bulkUpdateOrder.isPending}
              onClick={() => { setIsConfirmingBulk(false); setBulkTargetStatus(null); }}
              className="rounded-xl border border-border px-4 py-2 text-xs font-bold hover:bg-muted cursor-pointer"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              data-testid="button-confirm-bulk-apply"
              disabled={bulkUpdateOrder.isPending}
              onClick={executeBulkStatus}
              className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-primary/90 disabled:opacity-50 cursor-pointer"
            >
              {bulkUpdateOrder.isPending && <Loader2 size={14} className="animate-spin" />}
              <span>{t('confirmAndApply')}</span>
            </button>
          </div>
        </div>
      </div>
    )}

    {selectedId !== null && (
      <OrderDetail
        order={selectedQuery.data || displayOrders.find((o) => o.id === selectedId)}
        isLoading={selectedQuery.isLoading && !displayOrders.some((o) => o.id === selectedId)}
        isStatusUpdating={updateOrder.isPending || overrideSubmitting}
        onClose={() => {
          setSelectedId(null);
          setStartWithDepositEdit(false);
          if (searchString.includes('orderId=')) {
            const nextParams = new URLSearchParams(searchString.startsWith('?') ? searchString.slice(1) : searchString);
            nextParams.delete('orderId');
            if (status) {
              nextParams.set('status', status);
            } else {
              nextParams.delete('status');
            }
            const qs = nextParams.toString();
            setLocation(qs ? `/admin/orders?${qs}` : '/admin/orders', { replace: true });
          }
        }}
        onStatus={changeStatus}
        startEditingDeposit={startWithDepositEdit}
      />
    )}
    {quickPrintOrder && <PrintableReceipt order={quickPrintOrder} printedByUsername={access.username || access.name} />}
    <OverridePasswordPromptModal
      isOpen={Boolean(pendingOverride)}
      language={language}
      actionSummary={
        pendingOverride
          ? pendingOverride.kind === 'status'
            ? language === 'ar'
              ? `أنت على وشك تغيير حالة الطلب رقم ${pendingOverride.order.orderNumber} من «${getStatusLabel(pendingOverride.order.status, language)}» إلى «${getStatusLabel(pendingOverride.nextStatus, language)}».`
              : `You are about to change Order #${pendingOverride.order.orderNumber} from "${getStatusLabel(pendingOverride.order.status, language)}" to "${getStatusLabel(pendingOverride.nextStatus, language)}".`
            : language === 'ar'
            ? `أنت على وشك تحديث حالة ${pendingOverride.orderIds.length} طلبات (تتضمن ${pendingOverride.deliveredCount} طلب مُسلَّم) إلى «${getStatusLabel(pendingOverride.status, language)}».`
            : `You are about to update ${pendingOverride.orderIds.length} orders (including ${pendingOverride.deliveredCount} collected) to "${getStatusLabel(pendingOverride.status, language)}".`
          : ''
      }
      isSubmitting={overrideSubmitting}
      errorMessage={overrideError}
      errorCode={overrideCode}
      onClose={() => {
        if (!overrideSubmitting) setPendingOverride(null);
      }}
      onConfirm={handleConfirmOrdersOverride}
    />
  </div>;
}

function parseCleanAmount(val: unknown): number {
  if (typeof val === 'number') return isNaN(val) ? 0 : Math.max(0, val);
  if (!val) return 0;
  const cleaned = String(val)
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/٫|,/g, '.')
    .replace(/[^0-9.]/g, '');
  const n = parseFloat(cleaned);
  return isNaN(n) ? 0 : Math.max(0, n);
}

function OrderDetail({
  order,
  isLoading,
  isStatusUpdating = false,
  onClose,
  onStatus,
  startEditingDeposit = false,
}: {
  order?: Order;
  isLoading: boolean;
  isStatusUpdating?: boolean;
  onClose: () => void;
  onStatus: (order: Order, status: OrderStatus) => void;
  startEditingDeposit?: boolean;
}) {
  const { language, t } = useLanguage();
  const access = useStaffAccess();
  const isOwner = access.role === 'owner';
  const queryClient = useQueryClient();
  const updateOrder = useUpdateOrder();

  const deposit = order?.depositAmount ?? 0;
  const remaining = order ? (order.remainingBalance !== undefined ? order.remainingBalance : Math.max(0, order.totalPrice - deposit)) : 0;
  const isPaid = order ? (order.paymentStatus === 'paid' || (remaining <= 0 && order.totalPrice > 0)) : false;

  const [isEditingDeposit, setIsEditingDeposit] = useState(startEditingDeposit);
  const [depositInput, setDepositInput] = useState<string>(order ? String(order.depositAmount ?? 0) : '0');
  const [paymentMethodInput, setPaymentMethodInput] = useState<string>(order?.paymentMethod || 'cash');
  const [isEditingDelivery, setIsEditingDelivery] = useState(false);
  const [deliveryMethodInput, setDeliveryMethodInput] = useState<'pickup' | 'delivery'>(
    order?.deliveryMethod === 'delivery' ? 'delivery' : 'pickup',
  );
  const [deliveryAddressInput, setDeliveryAddressInput] = useState<string>(order?.deliveryAddress || '');
  const [addressCopied, setAddressCopied] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [pendingPaymentOverride, setPendingPaymentOverride] = useState<{
    kind: 'payment' | 'delivery';
    payload: Record<string, unknown>;
  } | null>(null);
  const [paymentOverrideSubmitting, setPaymentOverrideSubmitting] = useState(false);
  const [paymentOverrideError, setPaymentOverrideError] = useState('');
  const [paymentOverrideCode, setPaymentOverrideCode] = useState<string | undefined>(undefined);
  const saveTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setIsEditingDeposit(Boolean(startEditingDeposit));
    setIsEditingDelivery(false);
    setSaveStatus('idle');
    setErrorMessage('');
  }, [order?.id, startEditingDeposit]);

  const isDetailBusy = isStatusUpdating || updateOrder.isPending || paymentOverrideSubmitting;

  useEscapeKey(!isDetailBusy, onClose);

  useEffect(() => {
    if (startEditingDeposit) {
      setIsEditingDeposit(true);
    }
  }, [startEditingDeposit]);

  useEffect(() => {
    if (order && !isEditingDeposit) {
      setDepositInput(String(order.depositAmount ?? 0));
      setPaymentMethodInput(order.paymentMethod || 'cash');
    }
  }, [order?.id, order?.depositAmount, order?.paymentMethod, isEditingDeposit]);

  useEffect(() => {
    if (order && !isEditingDelivery) {
      setDeliveryMethodInput(order.deliveryMethod === 'delivery' ? 'delivery' : 'pickup');
      setDeliveryAddressInput(order.deliveryAddress || '');
    }
  }, [order?.id, order?.deliveryMethod, order?.deliveryAddress, isEditingDelivery]);

  const handleSaveDelivery = () => {
    if (!order) return;
    setSaveStatus('idle');
    setErrorMessage('');
    const cleanedAddr = deliveryAddressInput.trim();
    if (deliveryMethodInput === 'delivery' && cleanedAddr.length < 5) {
      setSaveStatus('error');
      setErrorMessage(
        language === 'ar'
          ? 'يرجى إدخال عنوان التوصيل بالتفصيل (5 أحرف على الأقل).'
          : 'Please enter a detailed delivery address (at least 5 characters).',
      );
      return;
    }

    const payload = {
      deliveryMethod: deliveryMethodInput,
      deliveryAddress: deliveryMethodInput === 'delivery' ? cleanedAddr : null,
    };

    if (!isOwner && order.status === 'delivered') {
      setPaymentOverrideError('');
      setPaymentOverrideCode(undefined);
      setPendingPaymentOverride({ kind: 'delivery', payload });
      return;
    }

    updateOrder.mutate(
      { orderId: order.id, data: payload },
      {
        onSuccess: (updated) => {
          setSaveStatus('success');
          setIsEditingDelivery(false);
          queryClient.invalidateQueries({ queryKey: ['orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
          queryClient.invalidateQueries({ queryKey: ['/api/orders', order.id] });
          if (updated) {
            queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
          }
          if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 3000);
        },
        onError: (err: any) => {
          setSaveStatus('error');
          setErrorMessage(
            err?.data?.error ||
              (language === 'ar' ? 'تعذر تحديث بيانات التوصيل.' : 'Failed to update delivery details.'),
          );
        },
      },
    );
  };

  const handleMarkPaid = () => {
    if (!order) return;
    setSaveStatus('idle');
    setErrorMessage('');
    const payload = {
      depositAmount: order.totalPrice,
      remainingBalance: 0,
      paymentStatus: 'paid',
    };
    if (!isOwner && order.status === 'delivered') {
      setPaymentOverrideError('');
      setPaymentOverrideCode(undefined);
      setPendingPaymentOverride({ kind: 'payment', payload });
      return;
    }
    updateOrder.mutate(
      {
        orderId: order.id,
        data: payload,
      },
      {
        onSuccess: (updated) => {
          setSaveStatus('success');
          setIsEditingDeposit(false);
          setDepositInput(String(order.totalPrice));
          queryClient.invalidateQueries({ queryKey: ['orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
          queryClient.invalidateQueries({ queryKey: ['/api/orders', order.id] });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
          queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
          if (updated) {
            queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
          }
          if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 3000);
        },
        onError: (err: any) => {
          setSaveStatus('error');
          setErrorMessage(
            err?.data?.error ||
            (language === 'ar' ? 'تعذر تسجيل السداد بالكامل. يرجى المحاولة مرة أخرى.' : 'Failed to mark fully paid. Please try again.')
          );
        },
      },
    );
  };

  const handleSaveDeposit = () => {
    if (!order) return;
    const parsedDep = parseCleanAmount(depositInput);
    const numDep = Math.min(order.totalPrice, Math.max(0, parsedDep));
    const numRem = Math.max(0, order.totalPrice - numDep);
    const newStatus = numDep >= order.totalPrice && order.totalPrice > 0 ? 'paid' : numDep > 0 ? 'partially_paid' : 'unpaid';

    setSaveStatus('idle');
    setErrorMessage('');
    const payload = {
      depositAmount: numDep,
      remainingBalance: numRem,
      paymentMethod: paymentMethodInput,
      paymentStatus: newStatus,
    };

    if (!isOwner && order.status === 'delivered') {
      setPaymentOverrideError('');
      setPaymentOverrideCode(undefined);
      setPendingPaymentOverride({ kind: 'payment', payload });
      return;
    }

    updateOrder.mutate(
      {
        orderId: order.id,
        data: payload,
      },
      {
        onSuccess: (updated) => {
          setSaveStatus('success');
          setIsEditingDeposit(false);
          queryClient.invalidateQueries({ queryKey: ['orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
          queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
          queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
          queryClient.invalidateQueries({ queryKey: ['/api/orders', order.id] });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
          queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
          queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
          if (updated) {
            queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
          }
          if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 3000);
        },
        onError: (err: any) => {
          setSaveStatus('error');
          setErrorMessage(
            err?.data?.error ||
            (language === 'ar' ? 'تعذر حفظ العربون. يرجى المحاولة مرة أخرى.' : 'Failed to save deposit. Please try again.')
          );
        },
      },
    );
  };

  const handleConfirmPaymentOverride = async (password: string, reason: string) => {
    if (!order || !pendingPaymentOverride || paymentOverrideSubmitting) return;
    setPaymentOverrideSubmitting(true);
    setPaymentOverrideError('');
    setPaymentOverrideCode(undefined);
    try {
      const updated = await patchOrderWithOverride(
        order.id,
        pendingPaymentOverride.payload,
        password,
        reason,
      );
      setSaveStatus('success');
      setIsEditingDeposit(false);
      setIsEditingDelivery(false);
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/customers'] });
      queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
      queryClient.invalidateQueries({ queryKey: ['/api/orders', order.id] });
      queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
      if (updated) {
        queryClient.setQueryData(getGetOrderQueryKey(order.id), updated);
      }
      setPendingPaymentOverride(null);
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 3000);
    } catch (err) {
      const apiErr = err as OverrideApiError;
      setPaymentOverrideError(apiErr.message || (language === 'ar' ? 'فشل تأكيد التعديل.' : 'Override failed.'));
      setPaymentOverrideCode(apiErr.code);
    } finally {
      setPaymentOverrideSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isDetailBusy) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-[hsl(164_31%_18%/0.4)] p-0 backdrop-blur-[1px] sm:items-center sm:p-5"
    >
      <div className="max-h-[90dvh] w-full max-w-lg overflow-auto rounded-t-3xl bg-card p-6 shadow-2xl sm:rounded-3xl">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-muted-foreground">{t('orderDetail')}</p>
          {order && <h2 className="mt-1 font-display text-3xl tabular-nums">{order.orderNumber}</h2>}
        </div>
        <button
          type="button"
          data-testid="button-close-order-detail"
          onClick={onClose}
          className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground active:scale-95 transition-all"
          aria-label={language === 'ar' ? 'إغلاق' : 'Close'}
        >
          <X size={17} />
        </button>
      </div>

      {isLoading ? (
        <PageLoader label={t('loadingOrders')} />
      ) : order ? (
        <>
          <div className="mt-6 rounded-2xl bg-muted p-4 space-y-2">
            <div className="flex justify-between items-center gap-2">
              <span className="text-sm font-bold">{order.customerName}</span>
              <div className="flex items-center gap-1.5">
                <span
                  data-testid="badge-order-detail-delivery"
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                    order.deliveryMethod === 'delivery'
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {order.deliveryMethod === 'delivery' ? <Truck size={11} /> : <Store size={11} />}
                  <span>{order.deliveryMethod === 'delivery' ? t('homeDelivery') : t('storePickup')}</span>
                </span>
                <StatusPill status={order.status} />
              </div>
            </div>
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Phone size={13} /> {order.phoneNumber}
            </p>
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <CalendarDays size={13} /> {formatDualDate(order.pickupDate, language)} — {formatPickupTimeSlot(order.pickupTime, language)}
            </p>

            {order.deliveryMethod === 'delivery' && order.deliveryAddress && (
              <div
                data-testid="box-order-detail-address"
                className="mt-2 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-foreground flex items-center gap-1.5">
                    <MapPin size={13} className="text-sky-600 dark:text-sky-400" />
                    <span>{t('deliveryAddressLabel')}:</span>
                  </span>
                  <button
                    type="button"
                    data-testid="button-copy-delivery-address"
                    onClick={() => {
                      if (typeof navigator !== 'undefined' && navigator.clipboard) {
                        navigator.clipboard
                          .writeText(order.deliveryAddress || '')
                          .then(() => {
                            setAddressCopied(true);
                            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                            copyTimerRef.current = window.setTimeout(() => setAddressCopied(false), 2000);
                          })
                          .catch(() => {});
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2 py-1 text-[10px] font-bold hover:bg-muted"
                  >
                    {addressCopied ? <Check size={11} className="text-emerald-600" /> : <Copy size={11} />}
                    <span>{addressCopied ? t('addressCopied') : t('copyAddress')}</span>
                  </button>
                </div>
                <p className="text-foreground leading-5 select-all">{order.deliveryAddress}</p>
              </div>
            )}

            <div className="pt-1 flex justify-end">
              <button
                type="button"
                data-testid="button-toggle-delivery-editor"
                onClick={() => setIsEditingDelivery(!isEditingDelivery)}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1 text-[11px] font-bold text-foreground hover:bg-muted"
              >
                <Pencil size={11} />
                <span>
                  {language === 'ar'
                    ? 'تعديل طريقة الاستلام والعنوان'
                    : 'Edit Fulfillment & Address'}
                </span>
              </button>
            </div>

            {isEditingDelivery && (
              <div className="mt-2 rounded-xl border border-border bg-card p-3 space-y-2.5 text-xs">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="button-edit-fulfillment-pickup"
                    onClick={() => setDeliveryMethodInput('pickup')}
                    className={`flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold ${
                      deliveryMethodInput === 'pickup'
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted/40 text-foreground'
                    }`}
                  >
                    <Store size={13} />
                    <span>{t('storePickup')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="button-edit-fulfillment-delivery"
                    onClick={() => setDeliveryMethodInput('delivery')}
                    className={`flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold ${
                      deliveryMethodInput === 'delivery'
                        ? 'border-sky-600 bg-sky-600 text-white'
                        : 'border-border bg-muted/40 text-foreground'
                    }`}
                  >
                    <Truck size={13} />
                    <span>{t('homeDelivery')}</span>
                  </button>
                </div>
                {deliveryMethodInput === 'delivery' && (
                  <textarea
                    data-testid="input-edit-delivery-address"
                    rows={2}
                    maxLength={300}
                    value={deliveryAddressInput}
                    onChange={(e) => setDeliveryAddressInput(e.target.value)}
                    placeholder={t('deliveryAddressPlaceholder')}
                    className="w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-primary"
                  />
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="button-save-delivery-details"
                    onClick={handleSaveDelivery}
                    disabled={updateOrder.isPending}
                    className="flex-1 rounded-lg bg-primary py-2 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    {updateOrder.isPending
                      ? language === 'ar'
                        ? 'جاري الحفظ...'
                        : 'Saving...'
                      : language === 'ar'
                      ? 'حفظ التوصيل'
                      : 'Save Fulfillment'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingDelivery(false)}
                    className="rounded-lg border border-border px-3 py-2 text-xs font-bold text-muted-foreground hover:bg-muted"
                  >
                    {t('cancel')}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="mt-5 space-y-3">
            {order.items.map((item) => (
              <div key={item.id} className="flex justify-between text-sm">
                <span>{item.quantity} {getUnitLabel(item.unit, language)} · {item.categoryName}</span>
                <span className="font-mono-ui text-xs">{money.format(item.subtotal)}</span>
              </div>
            ))}
          </div>

          {order.notes && (
            <div className="mt-5 border-s-2 border-[hsl(38_74%_63%)] ps-3 text-sm italic text-muted-foreground">
              “{order.notes}”
            </div>
          )}

          {/* Financial Breakdown Section & Deposit Management */}
          <div className="mt-5 rounded-2xl border border-border bg-card p-4 space-y-3 text-xs">
            <div className="flex justify-between items-center text-sm font-bold">
              <span>{t('total')}</span>
              <span className="font-display text-xl text-primary">{money.format(order.totalPrice)}</span>
            </div>

            <div className="flex justify-between items-center text-muted-foreground">
              <span>{language === 'ar' ? 'العربون المدفوع:' : 'Deposit Paid:'}</span>
              <div className="flex items-center gap-2">
                <span className="font-mono-ui font-bold text-sm text-[hsl(38_74%_45%)]">{money.format(deposit)}</span>
                <button
                  type="button"
                  data-testid="button-toggle-deposit-editor"
                  onClick={() => setIsEditingDeposit(!isEditingDeposit)}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 text-[11px] font-bold text-foreground hover:bg-secondary hover:border-primary/40 active:scale-95 transition-all shadow-2xs"
                >
                  <Pencil size={11} />
                  <span>{language === 'ar' ? (deposit > 0 ? 'تعديل العربون' : 'تسجيل عربون') : (deposit > 0 ? 'Edit Deposit' : 'Add Deposit')}</span>
                </button>
              </div>
            </div>

            <div className="flex justify-between text-muted-foreground">
              <span>{language === 'ar' ? 'المتبقي للاستلام:' : 'Remaining Balance:'}</span>
              <span className={`font-mono-ui font-bold text-sm ${remaining > 0 ? 'text-[hsl(9_54%_55%)]' : 'text-[hsl(153_38%_30%)]'}`}>
                {money.format(remaining)}
              </span>
            </div>

            <div className="flex justify-between text-muted-foreground">
              <span>{language === 'ar' ? 'طريقة الدفع:' : 'Payment Method:'}</span>
              <span className="font-semibold">{getPaymentMethodLabel(order.paymentMethod, language)}</span>
            </div>

            <div className="flex justify-between items-center pt-2 border-t border-border">
              <span>{language === 'ar' ? 'حالة السداد:' : 'Payment Status:'}</span>
              <div className="flex items-center gap-2">
                <span className={`rounded-full px-2.5 py-0.5 font-bold ${isPaid ? 'bg-[hsl(153_28%_48%/0.15)] text-[hsl(153_38%_30%)]' : 'bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)]'}`}>
                  {getPaymentStatusLabel(order.paymentStatus || (isPaid ? 'paid' : deposit > 0 ? 'partially_paid' : 'unpaid'), language)}
                </span>
                {!isPaid && (
                  <button
                    type="button"
                    onClick={handleMarkPaid}
                    disabled={updateOrder.isPending}
                    className="rounded-lg bg-[hsl(153_28%_48%)] px-2.5 py-1 text-[10px] font-bold text-white hover:bg-[hsl(153_28%_40%)] hover:shadow-xs active:scale-95 transition-all disabled:opacity-50"
                  >
                    {language === 'ar' ? 'تسجيل سداد المتبقي بالكامل' : 'Mark Fully Paid'}
                  </button>
                )}
              </div>
            </div>

            {/* Status alerts */}
            {saveStatus === 'success' && (
              <div className="mt-2 rounded-xl bg-[hsl(153_28%_48%/0.15)] border border-[hsl(153_28%_48%/0.3)] p-2.5 text-xs text-[hsl(153_38%_30%)] font-bold flex items-center gap-2">
                <Check size={14} />
                <span>{language === 'ar' ? 'تم حفظ التعديلات بنجاح!' : 'Saved successfully!'}</span>
              </div>
            )}
            {saveStatus === 'error' && (
              <div className="mt-2 rounded-xl bg-destructive/10 border border-destructive/30 p-2.5 text-xs text-destructive font-bold flex items-center gap-2">
                <AlertCircle size={14} />
                <span>{errorMessage}</span>
              </div>
            )}

            {/* Interactive Deposit Editor */}
            {isEditingDeposit && (
              <div className="mt-3 rounded-xl border-2 border-[hsl(38_74%_63%/0.5)] bg-[hsl(38_74%_63%/0.08)] p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-foreground text-xs flex items-center gap-1.5">
                    <Wallet size={14} className="text-[hsl(38_74%_63%)]" />
                    {language === 'ar' ? 'تحديد مبلغ العربون وطريقة التحصيل' : 'Set Deposit Amount & Payment Method'}
                  </span>
                  <button type="button" onClick={() => setIsEditingDeposit(false)} className="text-muted-foreground hover:text-foreground">
                    <X size={14} />
                  </button>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-muted-foreground mb-1">
                    {language === 'ar' ? 'مبلغ العربون (جنيه مصري):' : 'Deposit Amount (EGP):'}
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      inputMode="decimal"
                      value={depositInput}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const normalized = raw
                          .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
                          .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
                          .replace(/٫|,/g, ".");
                        setDepositInput(normalized);
                      }}
                      placeholder="0"
                      className="w-full rounded-lg border border-border bg-card ps-3 pe-12 py-2 text-sm font-bold font-mono-ui outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                    />
                    <span className="absolute end-3 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground pointer-events-none">
                      {language === 'ar' ? 'ج.م' : 'EGP'}
                    </span>
                  </div>
                </div>

                {/* Quick Presets */}
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setDepositInput(String(Math.round(order.totalPrice * 0.25)))}
                    className="rounded-md border border-border/80 bg-card px-2 py-1 text-[10px] font-bold hover:bg-muted"
                  >
                    25% ({Math.round(order.totalPrice * 0.25)} ج)
                  </button>
                  <button
                    type="button"
                    onClick={() => setDepositInput(String(Math.round(order.totalPrice * 0.5)))}
                    className="rounded-md border border-border/80 bg-card px-2 py-1 text-[10px] font-bold hover:bg-muted"
                  >
                    50% ({Math.round(order.totalPrice * 0.5)} ج)
                  </button>
                  <button
                    type="button"
                    onClick={() => setDepositInput(String(order.totalPrice))}
                    className="rounded-md border border-[hsl(153_28%_48%/0.5)] bg-[hsl(153_28%_48%/0.1)] px-2 py-1 text-[10px] font-bold text-[hsl(153_38%_30%)] hover:bg-[hsl(153_28%_48%/0.2)]"
                  >
                    {language === 'ar' ? 'كامل المبلغ (100%)' : 'Full (100%)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDepositInput('0')}
                    className="rounded-md border border-border/80 bg-card px-2 py-1 text-[10px] font-bold text-muted-foreground hover:bg-muted"
                  >
                    {language === 'ar' ? 'بدون عربون (0)' : 'No Deposit (0)'}
                  </button>
                </div>

                {/* Payment Method Selector */}
                <div>
                  <label className="block text-[11px] font-semibold text-muted-foreground mb-1">
                    {language === 'ar' ? 'طريقة تحصيل العربون:' : 'Payment Method:'}
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      { id: 'cash', ar: 'نقداً', en: 'Cash' },
                      { id: 'instapay', ar: 'إنستاباي (InstaPay)', en: 'InstaPay' },
                      { id: 'vodafone_cash', ar: 'فودافون كاش', en: 'Vodafone Cash' },
                      { id: 'card', ar: 'فيزا / بطاقة', en: 'Card / POS' },
                    ].map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setPaymentMethodInput(m.id)}
                        className={`rounded-lg border px-2.5 py-1.5 text-xs font-bold transition-all text-center ${
                          paymentMethodInput === m.id
                            ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                            : 'border-border bg-card text-foreground hover:bg-muted'
                        }`}
                      >
                        {language === 'ar' ? m.ar : m.en}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Calculation Preview */}
                {(() => {
                  const parsedDep = parseCleanAmount(depositInput);
                  const numDep = Math.min(order.totalPrice, Math.max(0, parsedDep));
                  const numRem = Math.max(0, order.totalPrice - numDep);
                  return (
                    <div className="rounded-lg bg-card p-2.5 text-[11px] space-y-1 border border-border/70">
                      <div className="flex justify-between">
                        <span>{language === 'ar' ? 'المبلغ المحصل كعربون:' : 'Deposit Collected:'}</span>
                        <span className="font-mono-ui font-bold text-[hsl(38_74%_45%)]">{money.format(numDep)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>{language === 'ar' ? 'المتبقي مطلوب تحصيله عند الاستلام:' : 'Remaining to Collect:'}</span>
                        <span className={`font-mono-ui font-bold ${numRem > 0 ? 'text-[hsl(9_54%_55%)]' : 'text-[hsl(153_38%_30%)]'}`}>
                          {money.format(numRem)}
                        </span>
                      </div>
                    </div>
                  );
                })()}

                {/* Save Deposit Button */}
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="button-save-deposit"
                    onClick={handleSaveDeposit}
                    disabled={updateOrder.isPending}
                    className="flex-1 rounded-xl bg-primary py-2 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50 shadow-sm"
                  >
                    {updateOrder.isPending
                      ? (language === 'ar' ? 'جاري الحفظ...' : 'Saving...')
                      : (language === 'ar' ? 'تأكيد وحفظ العربون' : 'Confirm & Save Deposit')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingDeposit(false)}
                    className="rounded-xl border border-border px-3 py-2 text-xs font-bold text-muted-foreground hover:bg-muted"
                  >
                    {language === 'ar' ? 'إلغاء' : 'Cancel'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Action Buttons */}
          <div className="mt-5 flex flex-wrap gap-2">
            {order.status === 'pending' && (
              <button
                type="button"
                data-testid="button-accept-order"
                disabled={isDetailBusy}
                onClick={() => onStatus(order, 'accepted')}
                className="rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
              >
                {t('accept')}
              </button>
            )}
            {order.status === 'accepted' && (
              <button
                type="button"
                data-testid="button-start-order"
                disabled={isDetailBusy}
                onClick={() => onStatus(order, 'preparing')}
                className="rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
              >
                {t('startPreparing')}
              </button>
            )}
            {order.status === 'preparing' && (
              <button
                type="button"
                data-testid="button-mark-ready"
                disabled={isDetailBusy}
                onClick={() => onStatus(order, 'ready')}
                className="rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
              >
                {t('markReady')}
              </button>
            )}
            {order.status === 'ready' && (
              <button
                type="button"
                data-testid="button-mark-collected"
                disabled={isDetailBusy}
                onClick={() => onStatus(order, 'delivered')}
                className="rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
              >
                {t('markCollected')}
              </button>
            )}
            {!isOwner && order.status === 'delivered' && (
              <div className="w-full rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] font-bold text-amber-800 dark:text-amber-300 flex items-center gap-2">
                <Lock size={13} className="shrink-0" />
                <span>
                  {language === 'ar'
                    ? 'تم استلام هذا الطلب — أي تعديل على الحالة أو السداد يتطلب كلمة مرور المشرف.'
                    : 'Collected order — changing status or payment requires the supervisor override password.'}
                </span>
              </div>
            )}
            <button
              type="button"
              data-testid="button-decline-order"
              disabled={isDetailBusy}
              onClick={() => onStatus(order, 'rejected')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[hsl(3_58%_48%/0.4)] bg-[hsl(3_58%_48%/0.06)] px-4 py-2.5 text-sm font-bold text-[hsl(3_58%_40%)] hover:bg-[hsl(3_58%_48%/0.16)] hover:border-[hsl(3_58%_48%/0.65)] hover:shadow-xs active:scale-95 transition-all disabled:opacity-50"
            >
              {!isOwner && order.status === 'delivered' && <Lock size={13} className="shrink-0" />}
              <span>{t('decline')}</span>
            </button>
            <a
              href={getWhatsAppLink(order, language)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-xl border border-[hsl(153_28%_48%/0.5)] bg-[hsl(153_28%_48%/0.12)] px-4 py-2.5 text-sm font-bold text-[hsl(153_38%_30%)] hover:bg-[hsl(153_28%_48%/0.25)] hover:shadow-xs active:scale-95 transition-all shadow-sm"
            >
              <MessageSquare size={16} />
              <span>{language === 'ar' ? 'إرسال إشعار واتساب' : 'WhatsApp'}</span>
            </a>
            <button
              type="button"
              data-testid="button-print-order-receipt"
              onClick={() => window.print()}
              className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all shadow-sm"
            >
              <Printer size={15} /> <span>{language === 'ar' ? 'طباعة إيصال العميل (72mm)' : 'Print Receipt (72mm)'}</span>
            </button>
          </div>
          <PrintableReceipt order={order} printedByUsername={access.username || access.name} />
          <OverridePasswordPromptModal
            isOpen={Boolean(pendingPaymentOverride)}
            language={language}
            actionSummary={
              pendingPaymentOverride?.kind === 'delivery'
                ? language === 'ar'
                  ? `أنت على وشك تعديل بيانات الاستلام / التوصيل للطلب المستلم رقم ${order.orderNumber}.`
                  : `You are about to modify pickup/delivery details for collected Order #${order.orderNumber}.`
                : language === 'ar'
                ? `أنت على وشك تعديل بيانات السداد للطلب المستلم رقم ${order.orderNumber}.`
                : `You are about to modify payment details for collected Order #${order.orderNumber}.`
            }
            isSubmitting={paymentOverrideSubmitting}
            errorMessage={paymentOverrideError}
            errorCode={paymentOverrideCode}
            onClose={() => {
              if (!paymentOverrideSubmitting) setPendingPaymentOverride(null);
            }}
            onConfirm={handleConfirmPaymentOverride}
          />
        </>
      ) : (
        <QueryError />
      )}
    </div>
  </div>
  );
}

function KitchenPage() {
  const { language } = useLanguage();
  const getTodayDate = () => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };
  const getTomorrowDate = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
    } catch {
      return d.toISOString().slice(0, 10);
    }
  };

  const today = getTodayDate();
  const tomorrow = getTomorrowDate();
  const [sightingOffset] = useHijriOffset();
  const eidMilestones = useMemo(() => getUpcomingEidMilestones(today, sightingOffset), [today, sightingOffset]);
  const [selectedDate, setSelectedDate] = useState<string>(today);
  const [printingKitchenSlip, setPrintingKitchenSlip] = useState(false);

  const ordersQuery = useListOrders({ date: selectedDate, limit: 200 } as any);
  const allOrders = Array.isArray(ordersQuery.data) ? ordersQuery.data : [];
  const productionOrders = useMemo(
    () => allOrders.filter((o) => ['accepted', 'preparing', 'ready'].includes(o.status)),
    [allOrders],
  );
  const pendingCount = useMemo(
    () => allOrders.filter((o) => o.status === 'pending').length,
    [allOrders],
  );

  // Aggregate quantities cleanly by (category, unit) so kilo and half_kilo never collide
  const aggregatedItems = useMemo(
    () => aggregateKitchenItems(productionOrders),
    [productionOrders],
  );

  useEffect(() => {
    if (!printingKitchenSlip) return;
    const handleAfterPrint = () => {
      setPrintingKitchenSlip(false);
    };
    window.addEventListener('afterprint', handleAfterPrint);
    const timer = window.setTimeout(() => {
      window.print();
    }, 60);
    return () => {
      window.removeEventListener('afterprint', handleAfterPrint);
      window.clearTimeout(timer);
    };
  }, [printingKitchenSlip]);

  const handlePrintSlip = () => {
    setPrintingKitchenSlip(true);
  };

  return (
    <div className="mx-auto max-w-[1440px]">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">
            {language === 'ar' ? 'المعمل والخبيز' : 'Kitchen & Production'}
          </p>
          <h1 className="mt-2 font-display text-4xl">
            {language === 'ar' ? 'تشغيل المعمل وتجهيز العلب' : 'Kitchen Production Sheet'}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {language === 'ar'
              ? 'تقرير مجمع بالكميات الإجمالية المطلوبة للخبيز والتعبئة حسب تاريخ الاستلام.'
              : 'Aggregated quantities required for baking and packing by pickup date.'}
          </p>
        </div>

        <button
          type="button"
          onClick={handlePrintSlip}
          disabled={productionOrders.length === 0}
          className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground hover:opacity-90 disabled:opacity-40 shadow-sm"
        >
          <Printer size={16} />
          <span>{language === 'ar' ? 'طباعة إذن تشغيل المعمل' : 'Print Kitchen Slip'}</span>
        </button>
      </div>

      {/* Date Filter Bar */}
      <div className="mt-8 flex flex-wrap items-center gap-2.5 rounded-2xl border border-border bg-card p-4">
        <span className="text-xs font-bold text-muted-foreground flex items-center gap-1.5">
          <CalendarDays size={15} />
          {language === 'ar' ? 'تاريخ تشغيل المعمل:' : 'Production Date:'}
        </span>
        <button
          type="button"
          onClick={() => setSelectedDate(today)}
          className={`rounded-xl px-3.5 py-2 text-xs font-bold transition-colors ${
            selectedDate === today
              ? 'bg-primary text-primary-foreground shadow-sm'
              : 'border border-border hover:bg-muted'
          }`}
        >
          {language === 'ar' ? 'اليوم' : 'Today'} ({today})
        </button>
        <button
          type="button"
          onClick={() => setSelectedDate(tomorrow)}
          className={`rounded-xl px-3.5 py-2 text-xs font-bold transition-colors ${
            selectedDate === tomorrow
              ? 'bg-primary text-primary-foreground shadow-sm'
              : 'border border-border hover:bg-muted'
          }`}
        >
          {language === 'ar' ? 'غدًا' : 'Tomorrow'} ({tomorrow})
        </button>

        {eidMilestones.map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => setSelectedDate(m.isoDate)}
            className={`rounded-xl px-3 py-2 text-xs font-bold transition-all flex items-center gap-1.5 ${
              selectedDate === m.isoDate
                ? 'bg-[hsl(38_74%_63%)] text-[hsl(164_31%_18%)] shadow-xs font-bold ring-1 ring-[hsl(38_74%_63%)]'
                : 'border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.08)] hover:bg-[hsl(38_74%_63%/0.18)] text-foreground'
            }`}
          >
            <span>🌙</span>
            <span>{language === 'ar' ? m.titleAr : m.titleEn}</span>
          </button>
        ))}

        <input
          type="date"
          value={selectedDate}
          onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
          className="rounded-xl border border-input bg-background px-3 py-1.5 text-xs font-semibold outline-none focus:ring-2 focus:ring-primary"
        />

        <span className="rounded-full bg-[hsl(38_74%_63%/0.15)] px-3 py-1 text-xs font-bold text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)] flex items-center gap-1">
          <span>🌙</span>
          <span>{formatDualDate(selectedDate, language, sightingOffset)}</span>
        </span>

        <span className="ms-auto text-xs font-semibold text-muted-foreground">
          {language === 'ar'
            ? `إجمالي الطلبات المقررة: ${productionOrders.length} طلب`
            : `Scheduled orders: ${productionOrders.length}`}
        </span>
      </div>

      {pendingCount > 0 && (
        <div
          data-testid="banner-kitchen-pending-excluded"
          className="mt-4 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs font-semibold text-amber-900 dark:text-amber-300"
        >
          {language === 'ar'
            ? `يوجد ${pendingCount} طلب جديد بانتظار المراجعة — غير مضاف لكميات الخبيز إلا بعد القبول من صفحة الطلبات.`
            : `${pendingCount} pending order(s) awaiting confirmation — excluded from baking quantities until accepted in Orders.`}
        </div>
      )}

      {/* Aggregated Totals Grid */}
      <div className="mt-8">
        <h2 className="mb-4 text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
          <ChefHat size={17} className="text-[hsl(38_74%_63%)]" />
          <span>{language === 'ar' ? 'إجمالي الكميات المطلوبة للخبيز والتجهيز' : 'Total Quantities Required for Baking & Packing'}</span>
        </h2>

        {ordersQuery.isLoading ? (
          <PageLoader label={language === 'ar' ? 'جاري تجميع طلبيات المعمل' : 'Calculating kitchen batches'} />
        ) : ordersQuery.isError ? (
          <QueryError retry={() => ordersQuery.refetch()} />
        ) : aggregatedItems.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border p-12 text-center text-muted-foreground">
            {language === 'ar'
              ? 'لا توجد طلبات تشغيل مسجلة لموعد هذا اليوم.'
              : 'No orders scheduled for kitchen preparation on this date.'}
          </div>
        ) : (
          <div className="space-y-4">
            {allOrders.length >= 200 && (
              <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs font-semibold text-amber-900 dark:text-amber-300">
                {language === 'ar'
                  ? 'تنبيه: تم عرض أول 200 طلب لهذا اليوم فقط. قد توجد طلبات إضافية تتجاوز الحد.'
                  : 'Notice: Showing up to 200 orders for this date. Additional orders may exceed this limit.'}
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {aggregatedItems.map((item) => (
              <div
                key={item.key}
                className="lift rounded-2xl border border-border bg-card p-5 flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-start justify-between">
                    <h3 className="font-bold text-lg">{item.categoryName}</h3>
                    <span className="rounded-full bg-[hsl(38_74%_63%/0.2)] px-2.5 py-0.5 text-xs font-bold text-[hsl(34_65%_35%)]">
                      {item.orderCount} {language === 'ar' ? 'طلب' : 'orders'}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {language === 'ar' ? 'الكمية الإجمالية المطلوبة:' : 'Total Required Quantity:'}
                  </p>
                </div>
                <div className="mt-6 flex items-baseline justify-between border-t border-border pt-4">
                  <span className="font-display text-4xl text-primary font-bold">
                    {item.totalQty}
                  </span>
                  <span className="text-sm font-bold text-muted-foreground">
                    {getUnitLabel(item.unit, language)}
                  </span>
                </div>
              </div>
            ))}
            </div>
          </div>
        )}
      </div>

      {/* Individual Order Pack List */}
      {productionOrders.length > 0 && (
        <div className="mt-10">
          <h2 className="mb-4 text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
            <ClipboardList size={16} />
            <span>{language === 'ar' ? 'قائمة علب وحزم الزبائن المجدولة' : 'Scheduled Customer Order Boxes'}</span>
          </h2>
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {productionOrders.map((order) => (
              <div key={order.id} className="p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-primary">{order.orderNumber}</span>
                    <span className="font-semibold text-sm">{order.customerName}</span>
                    <StatusPill status={order.status} />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    ⏰ {order.pickupTime} · 📞 {order.phoneNumber}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {order.items.map((it) => (
                      <span key={it.id} className="rounded-lg bg-muted px-2.5 py-1 text-xs font-semibold">
                        {it.quantity} {getUnitLabel(it.unit, language)} × {it.categoryName}
                      </span>
                    ))}
                  </div>
                  {order.notes && (
                    <p className="mt-2 text-xs italic text-[hsl(38_74%_63%)]">“{order.notes}”</p>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Printable Kitchen Slip */}
      {printingKitchenSlip && typeof document !== 'undefined' && createPortal(
        <article className="print-receipt" dir="rtl">
          <div className="receipt-header">
            <h1>حلويات فتوح — المعمل</h1>
            <p>إذن تشغيل وخبيز يوم: {formatDualDate(selectedDate, 'ar', sightingOffset)}</p>
          </div>
          <div className="receipt-meta">
            <div><span>التاريخ</span><strong>{formatDualDate(selectedDate, 'ar', sightingOffset)}</strong></div>
            <div><span>عدد الطلبات</span><strong>{productionOrders.length} طلب</strong></div>
          </div>
          <table>
            <thead>
              <tr><th>الصنف</th><th>إجمالي الكمية</th><th>عدد الطلبات</th></tr>
            </thead>
            <tbody>
              {aggregatedItems.map((item) => (
                <tr key={item.key}>
                  <td><strong>{item.categoryName}</strong></td>
                  <td><strong>{item.totalQty} {unitLabelsAr[item.unit] || item.unit}</strong></td>
                  <td>{item.orderCount} طلب</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="receipt-footer">قسم الإنتاج والتجهيز — حلويات فتوح</p>
        </article>,
        document.body,
      )}
    </div>
  );
}

function StockDemandPage() {
  const { language, t } = useLanguage();
  const access = useStaffAccess();
  const canInventory = hasPermission(access, 'inventory');
  const canOrders = hasPermission(access, 'orders');
  const queryClient = useQueryClient();
  const categoriesQuery = useListCategories();
  const ordersQuery = useListOrders({ limit: 200 } as any, {
    query: {
      queryKey: getListOrdersQueryKey({ limit: 200 } as any),
      refetchInterval: 15_000,
    },
  });
  const updateCategory = useUpdateCategory();

  const getTodayDate = () => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };
  const getTomorrowDate = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
    } catch {
      return d.toISOString().slice(0, 10);
    }
  };

  const todayStr = getTodayDate();
  const tomorrowStr = getTomorrowDate();
  const [sightingOffset] = useHijriOffset();
  const eidMilestones = useMemo(() => getUpcomingEidMilestones(todayStr, sightingOffset), [todayStr, sightingOffset]);

  const [dateFilter, setDateFilter] = useState<'all' | 'today' | 'tomorrow' | string>('all');
  const [customDate, setCustomDate] = useState<string>('');
  const [search, setSearch] = useState<string>('');
  const [filterDeficitsOnly, setFilterDeficitsOnly] = useState<boolean>(false);

  // Quick Restock Dialog state
  const [restockTarget, setRestockTarget] = useState<{
    category: Category;
    unit: 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece';
  } | null>(null);
  const [restockAmount, setRestockAmount] = useState<string>('');

  // Drill-down Drawer state
  const [drillDownTarget, setDrillDownTarget] = useState<{
    categoryName: string;
    unit: string;
    orders: Array<{ order: Order; quantity: number }>;
  } | null>(null);

  useEscapeKey(Boolean(restockTarget || drillDownTarget), () => {
    if (restockTarget) setRestockTarget(null);
    if (drillDownTarget) setDrillDownTarget(null);
  });

  const allOrders = Array.isArray(ordersQuery.data) ? ordersQuery.data : [];
  const categories = Array.isArray(categoriesQuery.data) ? categoriesQuery.data : [];
  const catMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  // Active unfulfilled orders only
  const activeOrders = useMemo(() => {
    return allOrders.filter((o) => ['pending', 'accepted', 'preparing', 'ready'].includes(o.status));
  }, [allOrders]);

  // Filtered orders by date
  const filteredOrders = useMemo(() => {
    if (dateFilter === 'all') return activeOrders;
    if (dateFilter === 'today') return activeOrders.filter((o) => o.pickupDate === todayStr);
    if (dateFilter === 'tomorrow') return activeOrders.filter((o) => o.pickupDate === tomorrowStr);
    return activeOrders.filter((o) => o.pickupDate === dateFilter);
  }, [activeOrders, dateFilter, todayStr, tomorrowStr]);

  // Build demand aggregates partitioned by categoryId and unit
  const { kiloDemandMap, halfKiloDemandMap, quarterKiloDemandMap, regularDemandMap } = useMemo(() => {
    const kiloMap = new Map<number, { total: number; orders: Array<{ order: Order; quantity: number }> }>();
    const halfKiloMap = new Map<number, { total: number; orders: Array<{ order: Order; quantity: number }> }>();
    const quarterKiloMap = new Map<number, { total: number; orders: Array<{ order: Order; quantity: number }> }>();
    const regMap = new Map<number, { total: number; orders: Array<{ order: Order; quantity: number }> }>();

    for (const order of filteredOrders) {
      for (const item of order.items) {
        const catId = item.categoryId;
        const parentCat = catMap.get(catId);
        const isKiloCat = parentCat?.unit === 'kilo';

        if (item.unit === 'half_kilo') {
          const entry = halfKiloMap.get(catId) || { total: 0, orders: [] };
          entry.total += item.quantity;
          entry.orders.push({ order, quantity: item.quantity });
          halfKiloMap.set(catId, entry);
        } else if (item.unit === 'quarter_kilo') {
          const entry = quarterKiloMap.get(catId) || { total: 0, orders: [] };
          entry.total += item.quantity;
          entry.orders.push({ order, quantity: item.quantity });
          quarterKiloMap.set(catId, entry);
        } else if (item.unit === 'kilo' || (isKiloCat && !item.unit)) {
          const entry = kiloMap.get(catId) || { total: 0, orders: [] };
          entry.total += item.quantity;
          entry.orders.push({ order, quantity: item.quantity });
          kiloMap.set(catId, entry);
        } else {
          // If no unit or piece/box, treat as regular / default
          const entry = regMap.get(catId) || { total: 0, orders: [] };
          entry.total += item.quantity;
          entry.orders.push({ order, quantity: item.quantity });
          regMap.set(catId, entry);
        }
      }
    }
    return {
      kiloDemandMap: kiloMap,
      halfKiloDemandMap: halfKiloMap,
      quarterKiloDemandMap: quarterKiloMap,
      regularDemandMap: regMap,
    };
  }, [filteredOrders, catMap]);

  // Calculate comparisons for each category
  const comparisonList = useMemo(() => {
    return categories.map((cat) => {
      const isKilo = cat.unit === 'kilo';

      if (isKilo) {
        const kiloStock = Number(cat.stockQuantity) || 0;
        const kiloData = kiloDemandMap.get(cat.id);
        const kiloDemand = kiloData?.total || 0;
        const kiloOrders = kiloData?.orders || [];
        const kiloBalance = kiloStock - kiloDemand;
        const kiloDeficit = kiloBalance < 0 ? Math.abs(kiloBalance) : 0;

        const halfKiloStock = Number(cat.halfKiloStock) || 0;
        const halfKiloData = halfKiloDemandMap.get(cat.id);
        const halfKiloDemand = halfKiloData?.total || 0;
        const halfKiloOrders = halfKiloData?.orders || [];
        const halfKiloBalance = halfKiloStock - halfKiloDemand;
        const halfKiloDeficit = halfKiloBalance < 0 ? Math.abs(halfKiloBalance) : 0;

        const quarterKiloStock = Number(cat.quarterKiloStock) || 0;
        const quarterKiloData = quarterKiloDemandMap.get(cat.id);
        const quarterKiloDemand = quarterKiloData?.total || 0;
        const quarterKiloOrders = quarterKiloData?.orders || [];
        const quarterKiloEnabled = Boolean(cat.quarterKiloEnabled) || quarterKiloDemand > 0;
        const quarterKiloBalance = quarterKiloStock - quarterKiloDemand;
        const quarterKiloDeficit = quarterKiloBalance < 0 ? Math.abs(quarterKiloBalance) : 0;

        const hasDeficit =
          kiloDeficit > 0 || halfKiloDeficit > 0 || (quarterKiloEnabled && quarterKiloDeficit > 0);

        return {
          category: cat,
          isKilo: true,
          kiloStock,
          kiloDemand,
          kiloBalance,
          kiloDeficit,
          kiloOrders,
          halfKiloStock,
          halfKiloDemand,
          halfKiloBalance,
          halfKiloDeficit,
          halfKiloOrders,
          quarterKiloEnabled,
          quarterKiloStock,
          quarterKiloDemand,
          quarterKiloBalance,
          quarterKiloDeficit,
          quarterKiloOrders,
          stock: kiloStock,
          demand: kiloDemand,
          balance: kiloBalance,
          deficit: kiloDeficit,
          orders: kiloOrders,
          hasDeficit,
        };
      } else if (cat.unit === 'amount') {
        const regData = regularDemandMap.get(cat.id);
        const demand = Number((regData?.total || 0).toFixed(2));
        const orders = regData?.orders || [];
        return {
          category: cat,
          isKilo: false,
          isAmount: true,
          kiloStock: 0,
          kiloDemand: 0,
          kiloBalance: 0,
          kiloDeficit: 0,
          kiloOrders: [] as Array<{ order: Order; quantity: number }>,
          halfKiloStock: 0,
          halfKiloDemand: 0,
          halfKiloBalance: 0,
          halfKiloDeficit: 0,
          halfKiloOrders: [] as Array<{ order: Order; quantity: number }>,
          quarterKiloEnabled: false,
          quarterKiloStock: 0,
          quarterKiloDemand: 0,
          quarterKiloBalance: 0,
          quarterKiloDeficit: 0,
          quarterKiloOrders: [] as Array<{ order: Order; quantity: number }>,
          stock: cat.stockQuantity > 0 ? 1 : 0,
          demand,
          balance: 0,
          deficit: 0,
          orders,
          hasDeficit: false,
        };
      } else {
        const stock = Number(cat.stockQuantity) || 0;
        const regData = regularDemandMap.get(cat.id);
        const demand = regData?.total || 0;
        const orders = regData?.orders || [];
        const balance = stock - demand;
        const deficit = balance < 0 ? Math.abs(balance) : 0;
        const hasDeficit = deficit > 0;

        return {
          category: cat,
          isKilo: false,
          isAmount: false,
          kiloStock: stock,
          kiloDemand: demand,
          kiloBalance: balance,
          kiloDeficit: deficit,
          kiloOrders: orders,
          halfKiloStock: 0,
          halfKiloDemand: 0,
          halfKiloBalance: 0,
          halfKiloDeficit: 0,
          halfKiloOrders: [] as Array<{ order: Order; quantity: number }>,
          quarterKiloEnabled: false,
          quarterKiloStock: 0,
          quarterKiloDemand: 0,
          quarterKiloBalance: 0,
          quarterKiloDeficit: 0,
          quarterKiloOrders: [] as Array<{ order: Order; quantity: number }>,
          stock,
          demand,
          balance,
          deficit,
          orders,
          hasDeficit,
        };
      }
    });
  }, [categories, kiloDemandMap, halfKiloDemandMap, quarterKiloDemandMap, regularDemandMap]);

  // Summary KPI statistics
  const kpis = useMemo(() => {
    let deficitCategoriesCount = 0;
    let totalKilosDemanded = 0;
    let totalHalfKilosDemanded = 0;
    let totalDeficitKilos = 0;
    let totalDeficitItems = 0;

    for (const c of comparisonList) {
      if (c.hasDeficit) deficitCategoriesCount += 1;
      if (c.isKilo) {
        totalKilosDemanded += c.kiloDemand;
        totalHalfKilosDemanded += c.halfKiloDemand;
        totalDeficitKilos +=
          c.kiloDeficit + c.halfKiloDeficit * 0.5 + (c.quarterKiloEnabled ? c.quarterKiloDeficit * 0.25 : 0);
      } else {
        totalDeficitItems += c.deficit;
      }
    }

    return {
      deficitCategoriesCount,
      totalActiveOrders: filteredOrders.length,
      totalKilosDemanded,
      totalHalfKilosDemanded,
      totalDeficitKilos: Number(totalDeficitKilos.toFixed(2)),
      totalDeficitItems,
    };
  }, [comparisonList, filteredOrders]);

  // Filtered displayed categories by search and deficits filter
  const displayedCategories = useMemo(() => {
    return comparisonList.filter((item) => {
      if (filterDeficitsOnly && !item.hasDeficit) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        return item.category.name.toLowerCase().includes(q);
      }
      return true;
    });
  }, [comparisonList, filterDeficitsOnly, search]);

  const handleOpenRestock = (
    category: Category,
    unit: 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece',
  ) => {
    setRestockTarget({ category, unit });
    setRestockAmount('');
  };

  const handleConfirmRestock = () => {
    if (!restockTarget) return;
    const rawQty = parseCleanAmount(restockAmount);
    const { category, unit } = restockTarget;
    const isDiscrete = unit === 'box' || unit === 'piece';
    const qtyToAdd = isDiscrete ? Math.floor(rawQty) : Number(rawQty.toFixed(2));
    if (!Number.isFinite(qtyToAdd) || qtyToAdd <= 0 || (isDiscrete && qtyToAdd !== rawQty)) {
      alert(
        language === 'ar'
          ? isDiscrete
            ? 'يرجى إدخال عدد صحيح أكبر من الصفر'
            : 'يرجى إدخال كمية إنتاج صحيحة أكبر من الصفر'
          : isDiscrete
          ? 'Please enter a valid whole number greater than 0'
          : 'Please enter a valid production amount greater than 0',
      );
      return;
    }

    const patchData: Record<string, number> =
      unit === 'half_kilo'
        ? { halfKiloStockDelta: qtyToAdd }
        : unit === 'quarter_kilo'
          ? { quarterKiloStockDelta: qtyToAdd }
          : { stockDelta: qtyToAdd };

    updateCategory.mutate(
      { categoryId: category.id, data: patchData as any },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          setRestockTarget(null);
          setRestockAmount('');
        },
        onError: (err) => {
          alert(
            extractCleanApiError(
              err,
              language === 'ar'
                ? 'تعذر تحديث المخزون، يرجى المحاولة مرة أخرى'
                : 'Failed to update stock, please try again',
            ),
          );
        },
      },
    );
  };

  if (categoriesQuery.isLoading || ordersQuery.isLoading) {
    return <PageLoader label={language === 'ar' ? 'جاري حساب ميزان المخزون والطلبيات...' : 'Calculating stock vs demand balance...'} />;
  }

  if (categoriesQuery.isError || ordersQuery.isError) {
    return (
      <div className="mx-auto max-w-[1440px] py-12">
        <QueryError
          retry={() => {
            categoriesQuery.refetch();
            ordersQuery.refetch();
          }}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1440px]">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">
            {t('stockDemand')}
          </p>
          <h1 className="mt-2 font-display text-4xl">{t('stockDemand')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t('stockDemandSubtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          {canOrders && (
            <Link
              href="/admin/kitchen"
              className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-xs font-bold text-foreground hover:bg-muted shadow-sm transition-colors"
            >
              <ChefHat size={15} className="text-[hsl(38_74%_63%)]" />
              <span>{language === 'ar' ? 'فتح إذن تشغيل المعمل' : 'Open Kitchen Sheet'}</span>
            </Link>
          )}
          {canInventory && (
            <Link
              href="/admin/categories"
              className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-xs font-bold text-foreground hover:bg-muted shadow-sm transition-colors"
            >
              <Package size={15} className="text-primary" />
              <span>{t('categoriesStock')}</span>
            </Link>
          )}
        </div>
      </div>

      {/* KPI Cards Bar */}
      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* Deficit Sweets Alert Card */}
        <div
          className={`rounded-2xl border p-5 transition-all shadow-xs ${
            kpis.deficitCategoriesCount > 0
              ? 'border-destructive/40 bg-destructive/10'
              : 'border-[hsl(153_28%_48%/0.3)] bg-[hsl(153_28%_48%/0.08)]'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {t('deficitItems')}
            </span>
            {kpis.deficitCategoriesCount > 0 ? (
              <span className="grid size-8 place-items-center rounded-xl bg-destructive text-white shadow-xs">
                <AlertCircle size={17} />
              </span>
            ) : (
              <span className="grid size-8 place-items-center rounded-xl bg-[hsl(153_28%_48%)] text-white shadow-xs">
                <Check size={17} />
              </span>
            )}
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span
              className={`font-display text-4xl font-bold ${
                kpis.deficitCategoriesCount > 0 ? 'text-destructive' : 'text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]'
              }`}
            >
              {kpis.deficitCategoriesCount}
            </span>
            <span className="text-xs text-muted-foreground">
              {language === 'ar' ? 'صنف به عجز' : 'sweets in deficit'}
            </span>
          </div>
          <p className="mt-2 text-xs font-semibold text-muted-foreground">
            {kpis.deficitCategoriesCount > 0
              ? language === 'ar'
                ? `مطلوب خبيز وتجهيز ${kpis.totalDeficitKilos} كجم${kpis.totalDeficitItems > 0 ? ` + ${kpis.totalDeficitItems} علبة/قطعة` : ''} إضافية لتغطية الحجوزات`
                : `Need approx ${kpis.totalDeficitKilos} kg${kpis.totalDeficitItems > 0 ? ` + ${kpis.totalDeficitItems} box/pc` : ''} to fulfill active reservations`
              : language === 'ar'
                ? 'جميع الأصناف مغطاة بالكامل بالمخزون المتوفر ✨'
                : 'All sweets are fully covered by stock ✨'}
          </p>
        </div>

        {/* Monitored Active Orders */}
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {t('allActiveOrders')}
            </span>
            <span className="grid size-8 place-items-center rounded-xl bg-primary/10 text-primary">
              <ClipboardList size={17} />
            </span>
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-display text-4xl font-bold">{kpis.totalActiveOrders}</span>
            <span className="text-xs text-muted-foreground">{language === 'ar' ? 'طلب نشط' : 'active orders'}</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {language === 'ar' ? 'طلبات قيد الانتظار، مقبولة وجاري تجهيزها' : 'Pending, accepted, and in-prep orders'}
          </p>
        </div>

        {/* Total 1 kg Demanded */}
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {t('totalKilosDemanded')}
            </span>
            <span className="grid size-8 place-items-center rounded-xl bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)]">
              <Scale size={17} />
            </span>
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-display text-4xl font-bold text-primary">{kpis.totalKilosDemanded}</span>
            <span className="text-xs font-bold text-muted-foreground">{t('kiloUnit')}</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {language === 'ar' ? 'مجموع عبوات الكيلو المطلوب تجهيزها' : 'Total 1 kg packs demanded'}
          </p>
        </div>

        {/* Total 0.5 kg Demanded */}
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {t('totalHalfKilosDemanded')}
            </span>
            <span className="grid size-8 place-items-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <Package size={17} />
            </span>
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-display text-4xl font-bold text-amber-600 dark:text-amber-400">{kpis.totalHalfKilosDemanded}</span>
            <span className="text-xs font-bold text-muted-foreground">{t('halfKiloUnit')}</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {language === 'ar' ? 'مجموع عبوات نصف الكيلو المطلوب تجهيزها' : 'Total 0.5 kg packs demanded'}
          </p>
        </div>
      </div>

      {/* Filter and Date Bar */}
      <div className="mt-6 flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-xs md:flex-row md:items-center md:justify-between">
        {/* Date Filter Buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-bold text-muted-foreground flex items-center gap-1.5 mr-1">
            <CalendarDays size={15} className="text-primary" />
            <span>{language === 'ar' ? 'موعد الاستلام:' : 'Pickup Scope:'}</span>
          </span>
          <button
            type="button"
            data-testid="button-date-all"
            onClick={() => { setDateFilter('all'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              dateFilter === 'all'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'كل الطلبات النشطة' : 'All Active'}
          </button>
          <button
            type="button"
            data-testid="button-date-today"
            onClick={() => { setDateFilter('today'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all flex items-center gap-1.5 ${
              dateFilter === 'today'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            <Clock3 size={13} />
            <span>{language === 'ar' ? 'اليوم' : 'Today'} ({todayStr})</span>
          </button>
          <button
            type="button"
            data-testid="button-date-tomorrow"
            onClick={() => { setDateFilter('tomorrow'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              dateFilter === 'tomorrow'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'غداً' : 'Tomorrow'} ({tomorrowStr})
          </button>

          {eidMilestones.map((m) => (
            <button
              key={m.id}
              type="button"
              data-testid={`button-date-${m.id}`}
              onClick={() => { setDateFilter(m.isoDate); setCustomDate(''); }}
              className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all flex items-center gap-1.5 ${
                dateFilter === m.isoDate
                  ? 'bg-[hsl(38_74%_63%)] text-[hsl(164_31%_18%)] shadow-xs ring-1 ring-[hsl(38_74%_63%)]'
                  : 'border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.08)] hover:bg-[hsl(38_74%_63%/0.18)] text-foreground'
              }`}
            >
              <span>🌙</span>
              <span>{language === 'ar' ? m.titleAr : m.titleEn}</span>
            </button>
          ))}

          <input
            type="date"
            value={customDate}
            onChange={(e) => {
              const val = e.target.value;
              setCustomDate(val);
              if (val) setDateFilter(val);
            }}
            className="rounded-xl border border-input bg-background px-3 py-1 text-xs font-semibold outline-none focus:ring-2 focus:ring-primary"
          />

          {dateFilter !== 'all' && (
            <span className="rounded-full bg-[hsl(38_74%_63%/0.15)] px-3 py-1 text-xs font-bold text-[hsl(34_65%_35%)] dark:text-[hsl(38_74%_63%)] flex items-center gap-1">
              <span>🌙</span>
              <span>
                {formatDualDate(
                  dateFilter === 'today' ? todayStr : dateFilter === 'tomorrow' ? tomorrowStr : dateFilter,
                  language,
                  sightingOffset
                )}
              </span>
            </span>
          )}
        </div>

        {/* Search & Deficits Filter Toggle */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[200px] flex-1 sm:flex-initial">
            <Search size={15} className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <input
              type="text"
              data-testid="input-search-demand"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={language === 'ar' ? 'بحث عن صنف...' : 'Search sweets...'}
              className="w-full rounded-xl bg-muted py-2 ps-9 pe-3 text-xs outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>

          <button
            type="button"
            data-testid="button-toggle-deficits-only"
            onClick={() => setFilterDeficitsOnly((prev) => !prev)}
            className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold transition-all ${
              filterDeficitsOnly
                ? 'bg-destructive text-white shadow-xs'
                : 'border border-border bg-card text-foreground hover:bg-muted'
            }`}
          >
            <AlertCircle size={14} />
            <span>{filterDeficitsOnly ? t('filterDeficitsOnly') : (language === 'ar' ? 'عرض الأصناف التي بها عجز فقط' : 'Show Deficits Only')}</span>
          </button>
        </div>
      </div>

      {/* Sweets Balance Cards Grid */}
      <div className="mt-8 space-y-4">
        {displayedCategories.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-border bg-card p-12 text-center text-muted-foreground">
            <Package size={36} className="mx-auto text-muted-foreground/50 mb-3" />
            <p className="font-display text-2xl font-bold">
              {filterDeficitsOnly
                ? (language === 'ar' ? 'لا يوجد أي عجز في الأصناف المعروضة 🎉' : 'No sweets currently in deficit 🎉')
                : (language === 'ar' ? 'لم يتم العثور على أصناف مطابقة للبحث' : 'No matching sweets found')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {filterDeficitsOnly
                ? (language === 'ar' ? 'المخزون الحالي كافٍ لتغطية كافة الطلبيات النشطة المحددة.' : 'Current inventory is sufficient for all active orders.')
                : (language === 'ar' ? 'جرب تغيير معايير البحث أو تصفية التاريخ.' : 'Try adjusting your search or date filter.')}
            </p>
          </div>
        ) : (
          displayedCategories.map((item) => (
            <div
              key={item.category.id}
              data-testid={`card-stock-demand-${item.category.id}`}
              className={`rounded-3xl border bg-card p-5 transition-all shadow-xs ${
                item.hasDeficit ? 'border-destructive/40 bg-destructive/[0.02]' : 'border-border'
              }`}
            >
              {/* Sweet Title & Thumbnail Header */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-4">
                <div className="flex items-center gap-3">
                  {item.category.imageUrl ? (
                    <img
                      src={item.category.imageUrl}
                      alt={item.category.name}
                      className="size-14 rounded-2xl object-cover border border-border shadow-2xs"
                    />
                  ) : (
                    <div className="grid size-14 place-items-center rounded-2xl bg-secondary text-xl">
                      🍰
                    </div>
                  )}
                  <div>
                    <h2 className="font-display text-xl font-bold">{item.category.name}</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {item.isKilo
                        ? item.quarterKiloEnabled
                          ? (language === 'ar'
                              ? 'يباع بالكيلو ونصف وربع الكيلو (مخزون مستقل)'
                              : 'Sold in 1 kg, 0.5 kg and 0.25 kg (Separated Stocks)')
                          : (language === 'ar'
                              ? 'يباع بالكيلو ونصف الكيلو (مخزون مستقل)'
                              : 'Sold in 1 kg and 0.5 kg (Separated Stocks)')
                        : `${getUnitLabel(item.category.unit, language)}`}
                    </p>
                  </div>
                </div>

                <div>
                  {item.hasDeficit ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/15 px-3 py-1 text-xs font-bold text-destructive">
                      <AlertCircle size={14} />
                      <span>{language === 'ar' ? 'عجز في المخزون مطلوب خبيزه' : 'Deficit — Baking Needed'}</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[hsl(153_28%_48%/0.4)] bg-[hsl(153_28%_48%/0.12)] px-3 py-1 text-xs font-bold text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]">
                      <Check size={14} />
                      <span>{language === 'ar' ? 'المخزون متوفر ومغطى بالكامل' : 'Covered & Available'}</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Sub-panels: Kilo, Half-Kilo, and optional Quarter-Kilo */}
              {item.isKilo ? (
                <div className={`mt-4 grid gap-4 ${item.quarterKiloEnabled ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
                  {/* 1 kg Section */}
                  <div className="rounded-2xl border border-primary/20 bg-primary/[0.03] p-4 flex flex-col justify-between">
                    <div>
                      <div className="flex items-center justify-between border-b border-border/40 pb-2.5">
                        <span className="text-xs font-bold uppercase tracking-wider text-primary flex items-center gap-1.5">
                          <Scale size={14} />
                          <span>{language === 'ar' ? '1 كجم (كيلو كامل)' : '1 kg Specifications'}</span>
                        </span>
                        <span className="text-xs font-semibold text-muted-foreground">
                          {money.format(item.category.pricePerUnit)} / {t('kiloUnit')}
                        </span>
                      </div>

                      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                        <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            {t('currentStock')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold block">
                            {item.kiloStock}
                          </span>
                        </div>
                        <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            {t('activeDemand')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold text-primary block">
                            {item.kiloDemand}
                          </span>
                        </div>
                        <div
                          className={`rounded-xl p-2.5 border ${
                            item.kiloBalance < 0
                              ? 'bg-destructive/15 border-destructive/40 text-destructive'
                              : 'bg-[hsl(153_28%_48%/0.15)] border-[hsl(153_28%_48%/0.4)] text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]'
                          }`}
                        >
                          <span className="text-[10px] font-bold uppercase block opacity-85">
                            {item.kiloBalance < 0 ? t('deficitShortage') : t('surplusAvailable')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold block">
                            {item.kiloBalance < 0 ? `-${item.kiloDeficit}` : `+${item.kiloBalance}`}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/40 pt-3">
                      <button
                        type="button"
                        data-testid={`button-drilldown-kilo-${item.category.id}`}
                        onClick={() =>
                          setDrillDownTarget({
                            categoryName: item.category.name,
                            unit: 'kilo',
                            orders: item.kiloOrders,
                          })
                        }
                        disabled={item.kiloOrders.length === 0}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40 shadow-2xs transition-colors"
                      >
                        <ClipboardList size={13} className="text-muted-foreground" />
                        <span>
                          {language === 'ar'
                            ? `عرض ${item.kiloOrders.length} طلب`
                            : `View ${item.kiloOrders.length} orders`}
                        </span>
                      </button>

                      {canInventory && (
                        <button
                          type="button"
                          data-testid={`button-quick-restock-kilo-${item.category.id}`}
                          onClick={() => handleOpenRestock(item.category, 'kilo')}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground hover:opacity-90 shadow-2xs transition-opacity"
                        >
                          <Plus size={13} />
                          <span>{t('quickRestock')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 0.5 kg Section */}
                  <div className="rounded-2xl border border-amber-500/25 bg-amber-500/[0.03] p-4 flex flex-col justify-between">
                    <div>
                      <div className="flex items-center justify-between border-b border-border/40 pb-2.5">
                        <span className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                          <Package size={14} />
                          <span>{language === 'ar' ? '0.5 كجم (نصف كيلو)' : '0.5 kg Specifications'}</span>
                        </span>
                        <span className="text-xs font-semibold text-muted-foreground">
                          {money.format(item.category.halfKiloPrice || Math.round(item.category.pricePerUnit / 2))} / {t('halfKiloUnit')}
                        </span>
                      </div>

                      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                        <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            {t('currentStock')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold block">
                            {item.halfKiloStock}
                          </span>
                        </div>
                        <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                          <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                            {t('activeDemand')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold text-amber-600 dark:text-amber-400 block">
                            {item.halfKiloDemand}
                          </span>
                        </div>
                        <div
                          className={`rounded-xl p-2.5 border ${
                            item.halfKiloBalance < 0
                              ? 'bg-destructive/15 border-destructive/40 text-destructive'
                              : 'bg-[hsl(153_28%_48%/0.15)] border-[hsl(153_28%_48%/0.4)] text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]'
                          }`}
                        >
                          <span className="text-[10px] font-bold uppercase block opacity-85">
                            {item.halfKiloBalance < 0 ? t('deficitShortage') : t('surplusAvailable')}
                          </span>
                          <span className="mt-1 font-display text-xl font-bold block">
                            {item.halfKiloBalance < 0 ? `-${item.halfKiloDeficit}` : `+${item.halfKiloBalance}`}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/40 pt-3">
                      <button
                        type="button"
                        data-testid={`button-drilldown-half-kilo-${item.category.id}`}
                        onClick={() =>
                          setDrillDownTarget({
                            categoryName: item.category.name,
                            unit: 'half_kilo',
                            orders: item.halfKiloOrders,
                          })
                        }
                        disabled={item.halfKiloOrders.length === 0}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40 shadow-2xs transition-colors"
                      >
                        <ClipboardList size={13} className="text-muted-foreground" />
                        <span>
                          {language === 'ar'
                            ? `عرض ${item.halfKiloOrders.length} طلب`
                            : `View ${item.halfKiloOrders.length} orders`}
                        </span>
                      </button>

                      {canInventory && (
                        <button
                          type="button"
                          data-testid={`button-quick-restock-half-kilo-${item.category.id}`}
                          onClick={() => handleOpenRestock(item.category, 'half_kilo')}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 dark:bg-amber-500 px-3 py-1.5 text-xs font-bold text-white hover:opacity-90 shadow-2xs transition-opacity"
                        >
                          <Plus size={13} />
                          <span>{t('quickRestock')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {item.quarterKiloEnabled && (
                    /* 0.25 kg Section */
                    <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.03] p-4 flex flex-col justify-between">
                      <div>
                        <div className="flex items-center justify-between border-b border-border/40 pb-2.5">
                          <span className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                            <Package size={14} />
                            <span>{language === 'ar' ? '0.25 كجم (ربع كيلو)' : '0.25 kg Specifications'}</span>
                          </span>
                          <span className="text-xs font-semibold text-muted-foreground">
                            {money.format(getQuarterKiloPrice(item.category))} / {t('quarterKiloUnit')}
                          </span>
                        </div>

                        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                          <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                            <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                              {t('currentStock')}
                            </span>
                            <span className="mt-1 font-display text-xl font-bold block">
                              {item.quarterKiloStock}
                            </span>
                          </div>
                          <div className="rounded-xl bg-background/80 p-2.5 border border-border/60">
                            <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                              {t('activeDemand')}
                            </span>
                            <span className="mt-1 font-display text-xl font-bold text-emerald-700 dark:text-emerald-400 block">
                              {item.quarterKiloDemand}
                            </span>
                          </div>
                          <div
                            className={`rounded-xl p-2.5 border ${
                              item.quarterKiloBalance < 0
                                ? 'bg-destructive/15 border-destructive/40 text-destructive'
                                : 'bg-[hsl(153_28%_48%/0.15)] border-[hsl(153_28%_48%/0.4)] text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]'
                            }`}
                          >
                            <span className="text-[10px] font-bold uppercase block opacity-85">
                              {item.quarterKiloBalance < 0 ? t('deficitShortage') : t('surplusAvailable')}
                            </span>
                            <span className="mt-1 font-display text-xl font-bold block">
                              {item.quarterKiloBalance < 0 ? `-${item.quarterKiloDeficit}` : `+${item.quarterKiloBalance}`}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/40 pt-3">
                        <button
                          type="button"
                          data-testid={`button-drilldown-quarter-kilo-${item.category.id}`}
                          onClick={() =>
                            setDrillDownTarget({
                              categoryName: item.category.name,
                              unit: 'quarter_kilo',
                              orders: item.quarterKiloOrders,
                            })
                          }
                          disabled={item.quarterKiloOrders.length === 0}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40 shadow-2xs transition-colors"
                        >
                          <ClipboardList size={13} className="text-muted-foreground" />
                          <span>
                            {language === 'ar'
                              ? `عرض ${item.quarterKiloOrders.length} طلب`
                              : `View ${item.quarterKiloOrders.length} orders`}
                          </span>
                        </button>

                        {canInventory && (
                          <button
                            type="button"
                            data-testid={`button-quick-restock-quarter-kilo-${item.category.id}`}
                            onClick={() => handleOpenRestock(item.category, 'quarter_kilo')}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 dark:bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:opacity-90 shadow-2xs transition-opacity"
                          >
                            <Plus size={13} />
                            <span>{t('quickRestock')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : item.isAmount ? (
                /* Amount-only section (no stock tracked) */
                <div className="mt-4 rounded-2xl border border-border bg-muted/20 p-4">
                  <div className="grid grid-cols-2 gap-2 text-center">
                    <div className="rounded-xl bg-background p-3 border border-border/60">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        {t('byAmount')}
                      </span>
                      <span
                        className={`mt-1 font-display text-lg font-bold block ${
                          item.stock > 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-destructive'
                        }`}
                      >
                        {item.stock > 0 ? t('available') : t('unavailable')}
                      </span>
                    </div>
                    <div className="rounded-xl bg-background p-3 border border-border/60">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        {t('activeDemand')}
                      </span>
                      <span className="mt-1 font-display text-2xl font-bold text-primary block">
                        {money.format(item.demand)}
                      </span>
                    </div>
                  </div>
                  <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/40 pt-3">
                    <button
                      type="button"
                      data-testid={`button-drilldown-regular-${item.category.id}`}
                      onClick={() =>
                        setDrillDownTarget({
                          categoryName: item.category.name,
                          unit: item.category.unit,
                          orders: item.orders,
                        })
                      }
                      disabled={item.orders.length === 0}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40 shadow-2xs transition-colors"
                    >
                      <ClipboardList size={13} className="text-muted-foreground" />
                      <span>
                        {language === 'ar'
                          ? `عرض ${item.orders.length} طلب`
                          : `View ${item.orders.length} orders`}
                      </span>
                    </button>
                    <span className="text-[11px] font-semibold text-muted-foreground">
                      {t('noStockTracked')}
                    </span>
                  </div>
                </div>
              ) : (
                /* Box / Piece non-kilo section */
                <div className="mt-4 rounded-2xl border border-border bg-muted/20 p-4">
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-xl bg-background p-3 border border-border/60">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        {t('currentStock')}
                      </span>
                      <span className="mt-1 font-display text-2xl font-bold block">
                        {item.stock} {getUnitLabel(item.category.unit, language)}
                      </span>
                    </div>
                    <div className="rounded-xl bg-background p-3 border border-border/60">
                      <span className="text-[10px] font-bold uppercase text-muted-foreground block">
                        {t('activeDemand')}
                      </span>
                      <span className="mt-1 font-display text-2xl font-bold text-primary block">
                        {item.demand} {getUnitLabel(item.category.unit, language)}
                      </span>
                    </div>
                    <div
                      className={`rounded-xl p-3 border ${
                        item.balance < 0
                          ? 'bg-destructive/15 border-destructive/40 text-destructive'
                          : 'bg-[hsl(153_28%_48%/0.15)] border-[hsl(153_28%_48%/0.4)] text-[hsl(153_38%_30%)] dark:text-[hsl(153_48%_65%)]'
                      }`}
                    >
                      <span className="text-[10px] font-bold uppercase block opacity-85">
                        {item.balance < 0 ? t('deficitShortage') : t('surplusAvailable')}
                      </span>
                      <span className="mt-1 font-display text-2xl font-bold block">
                        {item.balance < 0 ? `-${item.deficit}` : `+${item.balance}`} {getUnitLabel(item.category.unit, language)}
                      </span>
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/40 pt-3">
                    <button
                      type="button"
                      data-testid={`button-drilldown-regular-${item.category.id}`}
                      onClick={() =>
                        setDrillDownTarget({
                          categoryName: item.category.name,
                          unit: item.category.unit,
                          orders: item.orders,
                        })
                      }
                      disabled={item.orders.length === 0}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40 shadow-2xs transition-colors"
                    >
                      <ClipboardList size={13} className="text-muted-foreground" />
                      <span>
                        {language === 'ar'
                          ? `عرض ${item.orders.length} طلب`
                          : `View ${item.orders.length} orders`}
                      </span>
                    </button>

                    {canInventory && (
                      <button
                        type="button"
                        data-testid={`button-quick-restock-regular-${item.category.id}`}
                        onClick={() => handleOpenRestock(item.category, item.category.unit as any)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground hover:opacity-90 shadow-2xs transition-opacity"
                      >
                        <Plus size={13} />
                        <span>{t('quickRestock')}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Quick Restock Modal Dialog */}
      {restockTarget && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRestockTarget(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 shadow-2xl animate-in fade-in-50 zoom-in-95">
            <div className="flex items-center justify-between border-b border-border pb-3">
              <div className="flex items-center gap-2">
                <span className="grid size-9 place-items-center rounded-xl bg-primary/10 text-primary">
                  <Plus size={18} />
                </span>
                <h3 className="font-display text-lg font-bold">{t('quickRestock')}</h3>
              </div>
              <button
                type="button"
                aria-label={language === 'ar' ? 'إغلاق' : 'Close'}
                onClick={() => setRestockTarget(null)}
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <div>
                <p className="font-bold text-base">{restockTarget.category.name}</p>
                <p className="text-xs text-muted-foreground">
                  {language === 'ar' ? 'الوحدة المراد زيادتها:' : 'Unit to restock:'}{' '}
                  <span className="font-bold text-primary">
                    {restockTarget.unit === 'half_kilo'
                      ? t('halfKiloUnit')
                      : restockTarget.unit === 'quarter_kilo'
                        ? t('quarterKiloUnit')
                        : restockTarget.unit === 'kilo'
                          ? t('kiloUnit')
                          : getUnitLabel(restockTarget.unit, language)}
                  </span>
                </p>
              </div>

              <div className="rounded-2xl bg-muted/40 p-3.5 border border-border/60 text-xs space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t('currentStock')}:</span>
                  <span className="font-mono font-bold">
                    {restockTarget.unit === 'half_kilo'
                      ? Number(restockTarget.category.halfKiloStock) || 0
                      : restockTarget.unit === 'quarter_kilo'
                        ? Number(restockTarget.category.quarterKiloStock) || 0
                        : Number(restockTarget.category.stockQuantity) || 0}
                  </span>
                </div>
                {parseFloat(restockAmount) > 0 && (
                  <div className="flex justify-between border-t border-border/40 pt-1.5 text-primary font-bold">
                    <span>{language === 'ar' ? 'المخزون الجديد بعد الإضافة:' : 'New Stock Preview:'}</span>
                    <span className="font-mono">
                      {(restockTarget.unit === 'half_kilo'
                        ? Number(restockTarget.category.halfKiloStock) || 0
                        : restockTarget.unit === 'quarter_kilo'
                          ? Number(restockTarget.category.quarterKiloStock) || 0
                          : Number(restockTarget.category.stockQuantity) || 0) + parseFloat(restockAmount)}
                    </span>
                  </div>
                )}
              </div>

              <label className="block">
                <span className="text-xs font-bold text-foreground">
                  {language === 'ar' ? 'كمية الإنتاج المخبوزة للإضافة:' : 'Production Batch to Add:'}
                </span>
                <input
                  type="number"
                  autoFocus
                  min="0.5"
                  step="0.5"
                  value={restockAmount}
                  onChange={(e) => setRestockAmount(e.target.value)}
                  placeholder={language === 'ar' ? 'مثال: 10' : 'e.g. 10'}
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-4 py-2.5 text-base font-bold outline-none focus:ring-2 focus:ring-primary"
                />
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRestockTarget(null)}
                className="rounded-xl border border-border px-4 py-2 text-xs font-bold text-muted-foreground hover:bg-muted"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                disabled={!parseFloat(restockAmount) || updateCategory.isPending}
                onClick={handleConfirmRestock}
                className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-40 shadow-sm"
              >
                {updateCategory.isPending && <Loader2 size={14} className="animate-spin" />}
                <span>{t('confirmRestock')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Drill-down Drawer (Slide-over) */}
      {drillDownTarget && (
        <div
          className="fixed inset-0 z-50 flex justify-end rtl:justify-start bg-black/40 backdrop-blur-xs"
          onClick={() => setDrillDownTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="h-full w-full max-w-lg bg-card p-6 shadow-2xl overflow-y-auto animate-in ltr:slide-in-from-right-5 rtl:slide-in-from-left-5 border-s border-border"
          >
            <div className="flex items-center justify-between border-b border-border pb-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-primary">
                  {t('ordersRequiringSweet')}
                </p>
                <h3 className="mt-1 font-display text-2xl font-bold">
                  {drillDownTarget.categoryName}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {language === 'ar' ? 'الوحدة المطلوبة:' : 'Unit:'}{' '}
                  <span className="font-bold text-foreground">
                    {drillDownTarget.unit === 'half_kilo'
                      ? t('halfKiloUnit')
                      : drillDownTarget.unit === 'quarter_kilo'
                        ? t('quarterKiloUnit')
                        : drillDownTarget.unit === 'kilo'
                          ? t('kiloUnit')
                          : getUnitLabel(drillDownTarget.unit, language)}
                  </span>
                </p>
              </div>
              <button
                type="button"
                aria-label={language === 'ar' ? 'إغلاق' : 'Close'}
                onClick={() => setDrillDownTarget(null)}
                className="rounded-xl p-2 text-muted-foreground hover:bg-muted"
              >
                <X size={20} />
              </button>
            </div>

            <div className="mt-4 rounded-2xl bg-muted/40 p-3 border border-border/60 text-xs font-semibold text-muted-foreground">
              {language === 'ar'
                ? `إجمالي الكمية المطلوبة في هذه الطلبات: ${drillDownTarget.orders.reduce((acc, curr) => acc + curr.quantity, 0)} ${getUnitLabel(drillDownTarget.unit, language)} عبر ${drillDownTarget.orders.length} طلب`
                : `Total Demanded: ${drillDownTarget.orders.reduce((acc, curr) => acc + curr.quantity, 0)} ${getUnitLabel(drillDownTarget.unit, language)} across ${drillDownTarget.orders.length} orders`}
            </div>

            <div className="mt-5 space-y-3">
              {drillDownTarget.orders.map(({ order, quantity }, idx) => (
                <div
                  key={`${order.id}-${idx}`}
                  className="rounded-2xl border border-border bg-background p-4 shadow-2xs hover:border-primary/50 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-primary">
                          {order.orderNumber}
                        </span>
                        <StatusPill status={order.status} />
                      </div>
                      <p className="mt-1 text-sm font-bold">{order.customerName}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground flex items-center gap-1">
                        <span>📞 {order.phoneNumber}</span>
                      </p>
                    </div>

                    <div className="text-end">
                      <span className="rounded-xl bg-primary/10 px-2.5 py-1 text-xs font-bold text-primary block">
                        {quantity}{' '}
                        {drillDownTarget.unit === 'half_kilo'
                          ? t('halfKiloUnit')
                          : drillDownTarget.unit === 'quarter_kilo'
                            ? t('quarterKiloUnit')
                            : drillDownTarget.unit === 'kilo'
                              ? t('kiloUnit')
                              : getUnitLabel(drillDownTarget.unit, language)}
                      </span>
                    </div>
                  </div>

                  <div className="mt-3 flex items-center justify-between border-t border-border/40 pt-2.5 text-xs text-muted-foreground">
                    <span>
                      ⏰ {order.pickupDate} · {order.pickupTime}
                    </span>
                    <div className="flex items-center gap-2">
                      <a
                        href={getWhatsAppLink(order, language)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-[hsl(153_28%_48%/0.5)] bg-[hsl(153_28%_48%/0.1)] px-2 py-1 text-[11px] font-bold text-[hsl(153_38%_30%)] hover:bg-[hsl(153_28%_48%/0.2)] shadow-2xs transition-colors"
                      >
                        <MessageSquare size={12} />
                        <span>واتساب</span>
                      </a>
                      {canOrders && (
                        <Link
                          href={`/admin/orders?orderId=${order.id}`}
                          onClick={() => setDrillDownTarget(null)}
                          className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-bold text-foreground hover:bg-muted shadow-2xs transition-colors"
                        >
                          <span>{language === 'ar' ? 'فتح الطلب' : 'Open'}</span>
                          <ArrowRight size={11} className="rtl:rotate-180" />
                        </Link>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CategoriesPage() {
  const { language, t } = useLanguage();
  const queryClient = useQueryClient();
  const categoriesQuery = useListCategories();
  const createCategory = useCreateCategory();
  const updateCategory = useUpdateCategory();
  const deleteCategory = useDeleteCategory();
  const [editing, setEditing] = useState<Category | 'new' | null>(null);
  const [photoEditing, setPhotoEditing] = useState<Category | null>(null);
  const [categoryError, setCategoryError] = useState('');
  const [form, setForm] = useState({
    name: '',
    unit: 'kilo',
    price: '',
    stock: '',
    threshold: '5',
    halfKiloPrice: '',
    halfKiloStock: '',
    halfKiloThreshold: '5',
    quarterKiloEnabled: false,
    quarterKiloPrice: '',
    quarterKiloStock: '',
    quarterKiloThreshold: '5',
    imageUrl: '',
  });

  const openForm = (category: Category | 'new') => {
    setCategoryError('');
    setEditing(category);
    if (category === 'new') {
      setForm({
        name: '',
        unit: 'kilo',
        price: '',
        stock: '',
        threshold: '5',
        halfKiloPrice: '',
        halfKiloStock: '',
        halfKiloThreshold: '5',
        quarterKiloEnabled: false,
        quarterKiloPrice: '',
        quarterKiloStock: '',
        quarterKiloThreshold: '5',
        imageUrl: '',
      });
    } else {
      setForm({
        name: category.name,
        unit: category.unit,
        price: String(category.pricePerUnit),
        stock: String(category.stockQuantity),
        threshold: String(category.lowStockThreshold ?? 5),
        halfKiloPrice: category.halfKiloPrice !== null && category.halfKiloPrice !== undefined ? String(category.halfKiloPrice) : '',
        halfKiloStock: category.halfKiloStock !== undefined ? String(category.halfKiloStock) : '0',
        halfKiloThreshold: category.halfKiloThreshold !== undefined ? String(category.halfKiloThreshold) : '5',
        quarterKiloEnabled: Boolean(category.quarterKiloEnabled),
        quarterKiloPrice:
          category.quarterKiloPrice !== null && category.quarterKiloPrice !== undefined
            ? String(category.quarterKiloPrice)
            : '',
        quarterKiloStock:
          category.quarterKiloStock !== undefined ? String(category.quarterKiloStock) : '0',
        quarterKiloThreshold:
          category.quarterKiloThreshold !== undefined ? String(category.quarterKiloThreshold) : '5',
        imageUrl: category.imageUrl || '',
      });
    }
  };

  const parseNonNeg = (raw: string, fallback: number): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const save = () => {
    setCategoryError('');
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      setCategoryError(language === 'ar' ? 'اسم الصنف مطلوب' : 'Category name is required');
      return;
    }
    const isKilo = form.unit === 'kilo';
    const isAmount = form.unit === 'amount';
    const pricePerUnit = isAmount ? parseNonNeg(form.price, 0) : parseNonNeg(form.price, -1);
    const stockQuantity = isAmount
      ? form.stock === '0'
        ? 0
        : 1
      : parseNonNeg(form.stock, -1);
    const lowStockThreshold = isAmount ? 0 : parseNonNeg(form.threshold, 5);
    const halfKiloPrice = isKilo && form.halfKiloPrice.trim() ? parseNonNeg(form.halfKiloPrice, -1) : null;
    const halfKiloStock = isKilo ? parseNonNeg(form.halfKiloStock, 0) : 0;
    const halfKiloThreshold = isKilo ? parseNonNeg(form.halfKiloThreshold, 5) : 5;
    const quarterKiloEnabled = isKilo && Boolean(form.quarterKiloEnabled);
    const quarterKiloPrice =
      quarterKiloEnabled && form.quarterKiloPrice.trim() ? parseNonNeg(form.quarterKiloPrice, -1) : null;
    const quarterKiloStock = quarterKiloEnabled ? parseNonNeg(form.quarterKiloStock, 0) : 0;
    const quarterKiloThreshold = quarterKiloEnabled ? parseNonNeg(form.quarterKiloThreshold, 5) : 5;

    if (
      pricePerUnit === null ||
      pricePerUnit < 0 ||
      stockQuantity === null ||
      stockQuantity < 0 ||
      lowStockThreshold === null ||
      (halfKiloPrice !== null && halfKiloPrice < 0) ||
      halfKiloStock === null ||
      halfKiloThreshold === null ||
      (quarterKiloPrice !== null && quarterKiloPrice < 0) ||
      quarterKiloStock === null ||
      quarterKiloThreshold === null
    ) {
      setCategoryError(language === 'ar' ? 'يرجى إدخال أسعار وكميات صحيحة (0 أو أكبر)' : 'Please enter valid non-negative numbers');
      return;
    }

    const trimmedImg = form.imageUrl.trim();
    if (trimmedImg && !isSafeClientImageUrl(trimmedImg)) {
      setCategoryError(
        language === 'ar'
          ? 'رابط أو صيغة الصورة غير صالحة (مسموح برابط https أو صورة JPG/PNG/WebP أقل من 90 كيلوبايت)'
          : 'Invalid image URL or unsupported format',
      );
      return;
    }

    const data = {
      name: trimmedName,
      unit: form.unit as 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount',
      pricePerUnit,
      stockQuantity,
      lowStockThreshold,
      halfKiloPrice,
      halfKiloStock,
      halfKiloThreshold,
      quarterKiloEnabled,
      quarterKiloPrice,
      quarterKiloStock,
      quarterKiloThreshold,
      imageUrl: trimmedImg ? trimmedImg : editing === 'new' ? undefined : null,
    };

    const onSuccess = () => {
      queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
      setEditing(null);
      setCategoryError('');
    };
    const onError = (err: unknown) => {
      setCategoryError(
        extractCleanApiError(err, language === 'ar' ? 'تعذر حفظ بيانات الصنف.' : 'Failed to save category.'),
      );
    };

    if (editing === 'new') {
      createCategory.mutate({ data: data as any }, { onSuccess, onError });
    } else if (editing) {
      updateCategory.mutate({ categoryId: editing.id, data: data as any }, { onSuccess, onError });
    }
  };

  const savePhoto = (imageUrl: string) => {
    if (!photoEditing) return;
    if (!isSafeClientImageUrl(imageUrl)) {
      alert(language === 'ar' ? 'رابط أو صيغة الصورة غير صالحة.' : 'Invalid image URL or format.');
      return;
    }
    updateCategory.mutate(
      { categoryId: photoEditing.id, data: { imageUrl } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
          queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          setPhotoEditing(null);
        },
        onError: (err) => {
          alert(extractCleanApiError(err, language === 'ar' ? 'تعذر حفظ صورة الصنف.' : 'Failed to save photo.'));
        },
      },
    );
  };
  const remove = (category: Category) => {
    if (window.confirm(language === 'ar' ? `حذف ${category.name} من الرف؟` : `Remove ${category.name} from the shelf?`)) {
      deleteCategory.mutate(
        { categoryId: category.id },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          },
          onError: (err) => {
            alert(extractCleanApiError(err, language === 'ar' ? 'تعذر حذف الصنف.' : 'Failed to remove category.'));
          },
        },
      );
    }
  };
  const categories = Array.isArray(categoriesQuery.data) ? categoriesQuery.data : [];
  return (
    <div className="mx-auto max-w-[1200px]">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">{t('stockRoom')}</p>
          <h1 className="mt-2 font-display text-4xl">{t('categories')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t('stockDescription')}</p>
        </div>
        <button
          type="button"
          data-testid="button-add-category"
          onClick={() => openForm('new')}
          className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all"
        >
          <Plus size={16} /> {t('addCategory')}
        </button>
      </div>

      {categoriesQuery.isLoading ? (
        <PageLoader label={t('checkingShelf')} />
      ) : categoriesQuery.isError ? (
        <QueryError retry={() => categoriesQuery.refetch()} />
      ) : categories.length === 0 ? (
        <div className="mt-8 rounded-2xl border border-dashed border-border p-12 text-center">
          <Package className="mx-auto text-muted-foreground" size={26} />
          <p className="mt-3 font-display text-2xl">{t('shelfEmpty')}</p>
          <p className="mt-1 text-sm text-muted-foreground">{t('addFirstSweet')}</p>
        </div>
      ) : (
        <div className="mt-8 grid gap-4 md:grid-cols-2">
          {categories.map((category) => {
            const isKilo = category.unit === 'kilo';
            const isAmount = category.unit === 'amount';
            const quarterEnabled = isKilo && Boolean(category.quarterKiloEnabled);
            const lowKilo = !isAmount && category.stockQuantity <= (category.lowStockThreshold || 0);
            const halfStock = category.halfKiloStock ?? 0;
            const halfThreshold = category.halfKiloThreshold ?? 5;
            const lowHalf = halfStock <= halfThreshold;
            const quarterStock = category.quarterKiloStock ?? 0;
            const quarterThreshold = category.quarterKiloThreshold ?? 5;
            const lowQuarter = quarterEnabled && quarterStock <= quarterThreshold;
            const low = isAmount ? false : isKilo ? (lowKilo || lowHalf || lowQuarter) : lowKilo;

            return (
              <div key={category.id} data-testid={`card-inventory-${category.id}`} className="rounded-2xl border border-border bg-card p-5">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3.5">
                    <button
                      type="button"
                      className="group/pic relative size-14 rounded-xl overflow-hidden border border-border shadow-sm shrink-0 cursor-pointer"
                      onClick={() => setPhotoEditing(category)}
                      aria-label={t('changePhoto')}
                      title={t('changePhoto')}
                    >
                      <img
                        src={category.imageUrl || getCategoryFallbackImage(category.name)}
                        alt={category.name}
                        className="size-full object-cover transition-transform duration-300 group-hover/pic:scale-110"
                        onError={(e) => {
                          e.currentTarget.src = getCategoryFallbackImage(category.name);
                        }}
                      />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover/pic:opacity-100 transition-opacity flex items-center justify-center text-white">
                        <Camera size={18} />
                      </div>
                    </button>
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="font-semibold">{category.name}</h2>
                        {category.isActive === false && (
                          <span className="rounded-full bg-muted px-2 py-1 text-[10px] font-bold text-muted-foreground">{t('hidden')}</span>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {isKilo
                          ? `${money.format(category.pricePerUnit)} / ${t('kiloUnit')} · ${money.format(getHalfKiloPrice(category))} / ${t('halfKiloUnit')}${quarterEnabled ? ` · ${money.format(getQuarterKiloPrice(category))} / ${t('quarterKiloUnit')}` : ''}`
                          : isAmount
                            ? `${t('byAmount')}${category.pricePerUnit > 0 ? ` · ${language === 'ar' ? 'الحد الأدنى' : 'Min'} ${money.format(category.pricePerUnit)}` : ''}`
                            : `${money.format(category.pricePerUnit)} / ${getUnitLabel(category.unit, language)}`}
                      </p>
                    </div>
                  </div>
                  <div className={`rounded-xl p-2 ${low ? 'bg-[hsl(3_58%_48%/0.12)] text-[hsl(3_58%_42%)]' : 'bg-[hsl(153_28%_48%/0.12)] text-[hsl(153_38%_30%)]'}`}>
                    <Package size={18} />
                  </div>
                </div>

                {isKilo ? (
                  <div className={`mt-5 grid gap-3 border-t border-border pt-4 ${quarterEnabled ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-2'}`}>
                    <div className="rounded-xl bg-muted/40 p-3 border border-border/50">
                      <div className="flex items-center justify-between text-xs text-muted-foreground font-semibold">
                        <span>{language === 'ar' ? 'مخزون الكيلو' : '1 kg Stock'}</span>
                        <span className="font-mono text-foreground font-bold">{money.format(category.pricePerUnit)}</span>
                      </div>
                      <p className="mt-2 font-display text-2xl font-bold">
                        {category.stockQuantity} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'كيلو (بالمحل)' : 'kg (physical)'}</span>
                      </p>
                      {category.reservedStock ? (
                        <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                          {language === 'ar' ? `محجوز: ${category.reservedStock} · متاح: ${category.availableStock ?? category.stockQuantity}` : `Reserved: ${category.reservedStock} · Avail: ${category.availableStock ?? category.stockQuantity}`}
                        </p>
                      ) : null}
                      <p className={`mt-1 text-[11px] font-bold ${lowKilo ? 'text-[hsl(3_58%_42%)]' : 'text-muted-foreground'}`}>
                        {lowKilo ? t('lowStock') : `${t('target')}: ${category.lowStockThreshold || 0}`}
                      </p>
                    </div>
                    <div className="rounded-xl bg-muted/40 p-3 border border-border/50">
                      <div className="flex items-center justify-between text-xs text-muted-foreground font-semibold">
                        <span>{language === 'ar' ? 'مخزون نصف الكيلو' : '0.5 kg Stock'}</span>
                        <span className="font-mono text-foreground font-bold">
                          {money.format(getHalfKiloPrice(category))}
                        </span>
                      </div>
                      <p className="mt-2 font-display text-2xl font-bold">
                        {halfStock} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'نصف كيلو (بالمحل)' : '0.5 kg (physical)'}</span>
                      </p>
                      {category.reservedHalfKiloStock ? (
                        <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                          {language === 'ar' ? `محجوز: ${category.reservedHalfKiloStock} · متاح: ${category.availableHalfKiloStock ?? halfStock}` : `Reserved: ${category.reservedHalfKiloStock} · Avail: ${category.availableHalfKiloStock ?? halfStock}`}
                        </p>
                      ) : null}
                      <p className={`mt-1 text-[11px] font-bold ${lowHalf ? 'text-[hsl(3_58%_42%)]' : 'text-muted-foreground'}`}>
                        {lowHalf ? t('lowStock') : `${t('target')}: ${halfThreshold}`}
                      </p>
                    </div>
                    {quarterEnabled && (
                      <div className="rounded-xl bg-muted/40 p-3 border border-border/50">
                        <div className="flex items-center justify-between text-xs text-muted-foreground font-semibold">
                          <span>{t('quarterKiloStock')}</span>
                          <span className="font-mono text-foreground font-bold">
                            {money.format(getQuarterKiloPrice(category))}
                          </span>
                        </div>
                        <p className="mt-2 font-display text-2xl font-bold">
                          {quarterStock} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'ربع كيلو (بالمحل)' : '0.25 kg (physical)'}</span>
                        </p>
                        {category.reservedQuarterKiloStock ? (
                          <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                            {language === 'ar' ? `محجوز: ${category.reservedQuarterKiloStock} · متاح: ${category.availableQuarterKiloStock ?? quarterStock}` : `Reserved: ${category.reservedQuarterKiloStock} · Avail: ${category.availableQuarterKiloStock ?? quarterStock}`}
                          </p>
                        ) : null}
                        <p className={`mt-1 text-[11px] font-bold ${lowQuarter ? 'text-[hsl(3_58%_42%)]' : 'text-muted-foreground'}`}>
                          {lowQuarter ? t('lowStock') : `${t('target')}: ${quarterThreshold}`}
                        </p>
                      </div>
                    )}
                  </div>
                ) : isAmount ? (
                  <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 p-3.5 border border-border/50">
                    <div>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold ${
                          category.stockQuantity > 0
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                            : 'bg-destructive/15 text-destructive'
                        }`}
                      >
                        {category.stockQuantity > 0 ? t('available') : t('unavailable')}
                      </span>
                      <p className="mt-1.5 text-[11px] font-semibold text-muted-foreground">
                        {t('noStockTracked')}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid={`button-toggle-amount-avail-${category.id}`}
                      onClick={() =>
                        updateCategory.mutate(
                          {
                            categoryId: category.id,
                            data: { stockQuantity: category.stockQuantity > 0 ? 0 : 1 },
                          },
                          {
                            onSuccess: () => {
                              queryClient.invalidateQueries({ queryKey: getListCategoriesQueryKey() });
                              queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
                            },
                            onError: (err) => {
                              alert(
                                extractCleanApiError(
                                  err,
                                  language === 'ar'
                                    ? 'تعذر تحديث حالة الصنف.'
                                    : 'Failed to update availability.',
                                ),
                              );
                            },
                          },
                        )
                      }
                      className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                    >
                      {category.stockQuantity > 0
                        ? language === 'ar'
                          ? 'تعيين كغير متاح'
                          : 'Mark Unavailable'
                        : language === 'ar'
                          ? 'تعيين كمتاح'
                          : 'Mark Available'}
                    </button>
                  </div>
                ) : (
                  <div className="mt-7 flex items-end justify-between">
                    <div>
                      <p className="font-display text-4xl">{category.stockQuantity}</p>
                      {category.reservedStock ? (
                        <p className="mt-0.5 text-xs font-semibold text-amber-600 dark:text-amber-400">
                          {language === 'ar' ? `محجوز: ${category.reservedStock} · متاح: ${category.availableStock ?? category.stockQuantity}` : `Reserved: ${category.reservedStock} · Avail: ${category.availableStock ?? category.stockQuantity}`}
                        </p>
                      ) : null}
                      <p className={`mt-1 text-xs font-bold ${low ? 'text-[hsl(3_58%_42%)]' : 'text-muted-foreground'}`}>
                        {low ? t('lowStock') : `${t('target')}: ${category.lowStockThreshold || 0}`}
                      </p>
                    </div>
                  </div>
                )}

                <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-border/60 pt-3">
                  <button
                    type="button"
                    data-testid={`button-change-photo-${category.id}`}
                    onClick={() => setPhotoEditing(category)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                  >
                    <Camera size={13} /> {t('changePhoto')}
                  </button>
                  <button
                    type="button"
                    data-testid={`button-edit-category-${category.id}`}
                    onClick={() => openForm(category)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-bold text-foreground hover:bg-muted active:scale-95 transition-all"
                  >
                    <Pencil size={13} /> {t('edit')}
                  </button>
                  <button
                    type="button"
                    data-testid={`button-delete-category-${category.id}`}
                    onClick={() => remove(category)}
                    className="grid size-9 place-items-center rounded-lg border border-border text-[hsl(3_58%_42%)] hover:bg-destructive/10 hover:border-destructive/40 active:scale-95 transition-all"
                    aria-label="حذف الصنف"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <CategoryModal
          editing={editing}
          form={form}
          setForm={setForm}
          onClose={() => { setEditing(null); setCategoryError(''); }}
          onSave={save}
          isPending={createCategory.isPending || updateCategory.isPending}
          saveError={categoryError}
        />
      )}
      {photoEditing && (
        <ChangeCategoryPictureModal
          category={photoEditing}
          onClose={() => setPhotoEditing(null)}
          onSave={savePhoto}
          isPending={updateCategory.isPending}
        />
      )}
    </div>
  );
}

function ChangeCategoryPictureModal({ category, onClose, onSave, isPending }: { category: Category; onClose: () => void; onSave: (imageUrl: string) => void; isPending: boolean }) {
  const { t, language, setLanguage } = useLanguage();
  const [selectedUrl, setSelectedUrl] = useState(category.imageUrl || getCategoryFallbackImage(category.name));
  const [customInput, setCustomInput] = useState(category.imageUrl || '');
  const [isProcessing, setIsProcessing] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsProcessing(true);
    setUploadError('');
    try {
      const dataUrl = await compressImageFile(file);
      setSelectedUrl(dataUrl);
      setCustomInput(dataUrl);
    } catch (err) {
      console.error('Failed to process image', err);
      setUploadError(
        language === 'ar'
          ? 'تعذر ضغط الصورة بالحجم المسموح. اختر صورة أصغر بصيغة JPG أو PNG.'
          : 'Could not compress image within allowed limit. Choose a smaller JPG/PNG.',
      );
    } finally {
      setIsProcessing(false);
    }
  };

  useEscapeKey(true, onClose);

  return <div role="dialog" aria-modal="true" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} className="fixed inset-0 z-50 flex items-end justify-center bg-[hsl(164_31%_18%/0.4)] p-0 backdrop-blur-sm sm:items-center sm:p-5"><div className="w-full max-w-lg rounded-t-3xl bg-card p-6 shadow-xl sm:rounded-3xl max-h-[92vh] overflow-y-auto"><div className="flex items-start justify-between"><div><p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-[hsl(9_54%_63%)]">{t('changeCategoryPictureTitle')}</p><h2 className="mt-1 font-display text-2xl">{category.name}</h2></div><button type="button" data-testid="button-close-photo-modal" onClick={onClose} className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground active:scale-95 transition-all" aria-label={language === 'ar' ? 'إغلاق' : 'Close'}><X size={17} /></button></div><div className="mt-5 relative aspect-[16/9] w-full overflow-hidden rounded-2xl border border-border bg-muted shadow-inner"><img src={selectedUrl} alt={category.name} className="size-full object-cover" onError={(e) => { e.currentTarget.src = getCategoryFallbackImage(category.name); }} /><div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" /><span className="absolute bottom-3 start-3 rounded-lg bg-black/40 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur-sm">{language === 'ar' ? 'معاينة الصورة الحالية' : 'Current preview'}</span></div><div className="mt-4"><input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleFileUpload} /><button type="button" data-testid="button-upload-device-photo" disabled={isProcessing} onClick={() => fileInputRef.current?.click()} className="flex w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/40 bg-primary/5 px-4 py-3 text-sm font-bold text-primary hover:bg-primary/10 transition-colors disabled:opacity-50">{isProcessing ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}<span>{isProcessing ? t('uploadingPhoto') : t('uploadFromDevice')}</span></button>{uploadError && <p className="mt-2 text-xs font-semibold text-destructive">{uploadError}</p>}</div><div className="mt-5"><p className="text-xs font-bold text-muted-foreground mb-2.5">{t('selectPresetImage')}</p><div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{SWEET_IMAGE_PRESETS.map((preset) => { const isSelected = selectedUrl === preset.url; return <button key={preset.url} type="button" onClick={() => { setSelectedUrl(preset.url); setCustomInput(preset.url); setUploadError(''); }} className={`flex items-center gap-2 rounded-xl border p-2 text-start transition-all ${isSelected ? 'border-primary bg-primary/10 ring-2 ring-primary/30 font-bold text-primary' : 'border-border bg-card hover:bg-muted text-foreground'}`}><img src={preset.url} alt="" className="size-8 rounded-lg object-cover shrink-0" /><span className="text-xs truncate">{language === 'ar' ? preset.label : preset.labelEn}</span></button>; })}</div></div><div className="mt-5"><label className="block text-xs font-bold text-muted-foreground mb-1.5">{t('customUrl')}</label><input data-testid="input-photo-custom-url" value={customInput} onChange={(e) => { setCustomInput(e.target.value); setUploadError(''); if (e.target.value.trim()) setSelectedUrl(e.target.value.trim()); }} placeholder={t('imageUrlPlaceholder')} className="w-full rounded-xl border border-input bg-background px-3.5 py-2.5 text-xs outline-none focus:border-primary" /></div><div className="mt-6 flex justify-end gap-2 border-t border-border pt-4"><button data-testid="button-cancel-photo-modal" type="button" onClick={onClose} className="rounded-xl px-4 py-2.5 text-sm font-bold text-muted-foreground hover:bg-muted">{t('cancel')}</button><button data-testid="button-save-photo-modal" type="button" disabled={!selectedUrl || isPending || isProcessing} onClick={() => onSave(selectedUrl)} className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50">{isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}<span>{t('savePhoto')}</span></button></div></div></div>;
}

function CategoryModal({
  editing,
  form,
  setForm,
  onClose,
  onSave,
  isPending,
  saveError,
}: {
  editing: Category | 'new';
  form: {
    name: string;
    unit: string;
    price: string;
    stock: string;
    threshold: string;
    halfKiloPrice: string;
    halfKiloStock: string;
    halfKiloThreshold: string;
    quarterKiloEnabled: boolean;
    quarterKiloPrice: string;
    quarterKiloStock: string;
    quarterKiloThreshold: string;
    imageUrl: string;
  };
  setForm: (form: {
    name: string;
    unit: string;
    price: string;
    stock: string;
    threshold: string;
    halfKiloPrice: string;
    halfKiloStock: string;
    halfKiloThreshold: string;
    quarterKiloEnabled: boolean;
    quarterKiloPrice: string;
    quarterKiloStock: string;
    quarterKiloThreshold: string;
    imageUrl: string;
  }) => void;
  onClose: () => void;
  onSave: () => void;
  isPending: boolean;
  saveError?: string;
}) {
  const { t, language, setLanguage } = useLanguage();
  const [isProcessing, setIsProcessing] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const update = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm({ ...form, [key]: value });
  const previewImage = form.imageUrl || getCategoryFallbackImage(form.name);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsProcessing(true);
    setUploadError('');
    try {
      const dataUrl = await compressImageFile(file);
      update('imageUrl', dataUrl);
    } catch (err) {
      console.error('Failed to process image', err);
      setUploadError(
        language === 'ar'
          ? 'تعذر ضغط الصورة بالحجم المسموح. اختر صورة أصغر بصيغة JPG أو PNG.'
          : 'Could not compress image within allowed limit. Choose a smaller JPG/PNG.',
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const isKilo = form.unit === 'kilo';
  useEscapeKey(true, onClose);

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-[hsl(164_31%_18%/0.35)] p-0 sm:items-center sm:p-5"
    >
      <div className="w-full max-w-lg rounded-t-3xl bg-card p-6 sm:rounded-3xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-bold ltr:uppercase ltr:tracking-[0.16em] rtl:tracking-normal text-muted-foreground">{t('shelfEditor')}</p>
            <h2 className="mt-1 font-display text-3xl">{editing === 'new' ? t('addCategoryTitle') : t('editCategory')}</h2>
          </div>
          <button
            type="button"
            data-testid="button-close-category-modal"
            onClick={onClose}
            className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground active:scale-95 transition-all"
            aria-label="إغلاق"
          >
            <X size={17} />
          </button>
        </div>

        {/* Image Preview & Upload */}
        <div className="mt-5 rounded-2xl border border-border bg-muted/30 p-4">
          <div className="flex items-center gap-3.5">
            <img
              src={previewImage}
              alt="صورة الصنف"
              className="size-16 rounded-xl object-cover border border-border shadow-sm shrink-0"
              onError={(e) => {
                e.currentTarget.src = getCategoryFallbackImage(form.name);
              }}
            />
            <div className="flex-1 min-w-0">
              <label className="block text-xs font-bold text-muted-foreground mb-1">{t('categoryImage')}</label>
              <div className="flex gap-2">
                <input
                  data-testid="input-category-image"
                  value={form.imageUrl}
                  onChange={(e) => update('imageUrl', e.target.value)}
                  placeholder={t('imageUrlPlaceholder')}
                  className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                />
                <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleFileUpload} />
                <button
                  type="button"
                  data-testid="button-modal-upload-photo"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isProcessing}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs font-bold hover:bg-muted shrink-0 text-foreground transition-colors disabled:opacity-50"
                  title={t('uploadFromDevice')}
                >
                  {isProcessing ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                  <span className="hidden sm:inline">{t('uploadFromDevice')}</span>
                </button>
              </div>
            </div>
          </div>
          <div className="mt-3">
            <p className="text-[11px] font-semibold text-muted-foreground mb-2">{t('selectPresetImage')}</p>
            <div className="flex flex-wrap gap-1.5">
              {SWEET_IMAGE_PRESETS.map((preset) => {
                const isSelected = form.imageUrl === preset.url;
                return (
                  <button
                    key={preset.url}
                    type="button"
                    onClick={() => update('imageUrl', preset.url)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${isSelected ? 'border-primary bg-primary/10 font-bold text-primary' : 'border-border bg-card text-foreground hover:bg-muted'}`}
                  >
                    <img src={preset.url} alt="" className="size-4 rounded-full object-cover" />
                    <span>{language === 'ar' ? preset.label : preset.labelEn}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Inputs */}
        <div className="mt-4 space-y-4">
          <label className="block text-sm font-bold">
            {t('categoryName')}
            <input
              data-testid="input-category-name"
              value={form.name}
              onChange={(e) => update('name', e.target.value)}
              className="mt-2 w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none focus:border-primary"
            />
          </label>

          <label className="block text-sm font-bold">
            {t('unit')}
            <select
              data-testid="select-category-unit"
              value={form.unit}
              onChange={(e) => {
                const nextUnit = e.target.value;
                if (nextUnit === 'amount') {
                  setForm({
                    ...form,
                    unit: nextUnit,
                    stock: form.stock === '0' ? '0' : '1',
                    price: form.price || '0',
                    threshold: '0',
                  });
                } else {
                  update('unit', nextUnit);
                }
              }}
              className="mt-2 w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none"
            >
              <option value="kilo">{language === 'ar' ? 'كيلو ونصف كيلو (مخزون منفصل لكل منهما)' : 'Kilo & Half-Kilo (Separated Stocks)'}</option>
              <option value="box">{t('box')}</option>
              <option value="piece">{t('piece')}</option>
              <option value="amount">{t('byAmountOption')}</option>
            </select>
          </label>

          {isKilo ? (
            <div className="space-y-4">
              {/* Kilo section */}
              <div className="rounded-2xl border border-primary/30 bg-primary/5 p-3.5 space-y-3">
                <p className="text-xs font-bold uppercase tracking-wider text-primary">
                  {language === 'ar' ? 'بيانات الكيلو' : '1 kg Specifications'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'سعر الكيلو' : '1 kg Price'}
                    <input
                      data-testid="input-category-price"
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.price}
                      onChange={(e) => update('price', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'مخزون الكيلو' : '1 kg Stock'}
                    <input
                      data-testid="input-category-stock"
                      type="number"
                      min="0"
                      step="1"
                      value={form.stock}
                      onChange={(e) => update('stock', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'حد التنبيه' : '1 kg Alert'}
                    <input
                      data-testid="input-category-threshold"
                      type="number"
                      min="0"
                      value={form.threshold}
                      onChange={(e) => update('threshold', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                </div>
              </div>

              {/* Half-kilo section */}
              <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                    {language === 'ar' ? 'بيانات نصف الكيلو (مخزون وتسعير مستقل)' : '0.5 kg Specifications (Separated Stock)'}
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'سعر نصف الكيلو' : '0.5 kg Price'}
                    <input
                      data-testid="input-category-half-price"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder={form.price ? String(Math.round(Number(form.price) / 2)) : ''}
                      value={form.halfKiloPrice}
                      onChange={(e) => update('halfKiloPrice', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'مخزون نصف الكيلو' : '0.5 kg Stock'}
                    <input
                      data-testid="input-category-half-stock"
                      type="number"
                      min="0"
                      step="1"
                      value={form.halfKiloStock}
                      onChange={(e) => update('halfKiloStock', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block text-xs font-bold">
                    {language === 'ar' ? 'حد التنبيه' : '0.5 kg Alert'}
                    <input
                      data-testid="input-category-half-threshold"
                      type="number"
                      min="0"
                      value={form.halfKiloThreshold}
                      onChange={(e) => update('halfKiloThreshold', e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                    />
                  </label>
                </div>
              </div>

              {/* Optional Quarter-kilo section */}
              <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-3">
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                      {t('enableQuarterKilo')}
                    </p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {t('quarterKiloPriceHint')}
                    </p>
                  </div>
                  <input
                    data-testid="checkbox-category-quarter-enabled"
                    type="checkbox"
                    checked={form.quarterKiloEnabled}
                    onChange={(e) => update('quarterKiloEnabled', e.target.checked)}
                    className="size-4 rounded border-border accent-primary cursor-pointer"
                  />
                </label>

                {form.quarterKiloEnabled && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1 border-t border-emerald-500/20">
                    <label className="block text-xs font-bold">
                      {t('quarterKiloPrice')}
                      <input
                        data-testid="input-category-quarter-price"
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder={form.price ? String(Number((Number(form.price) / 4).toFixed(2))) : ''}
                        value={form.quarterKiloPrice}
                        onChange={(e) => update('quarterKiloPrice', e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                      />
                    </label>
                    <label className="block text-xs font-bold">
                      {t('quarterKiloStock')}
                      <input
                        data-testid="input-category-quarter-stock"
                        type="number"
                        min="0"
                        step="1"
                        value={form.quarterKiloStock}
                        onChange={(e) => update('quarterKiloStock', e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                      />
                    </label>
                    <label className="block text-xs font-bold">
                      {t('quarterKiloThreshold')}
                      <input
                        data-testid="input-category-quarter-threshold"
                        type="number"
                        min="0"
                        value={form.quarterKiloThreshold}
                        onChange={(e) => update('quarterKiloThreshold', e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          ) : form.unit === 'amount' ? (
            <div className="space-y-3 rounded-2xl border border-primary/30 bg-primary/5 p-4">
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-primary">
                    {t('availableForOrder')}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t('noStockTracked')}
                  </p>
                </div>
                <input
                  data-testid="checkbox-category-amount-available"
                  type="checkbox"
                  checked={form.stock !== '0'}
                  onChange={(e) => update('stock', e.target.checked ? '1' : '0')}
                  className="size-4 rounded border-border accent-primary cursor-pointer"
                />
              </label>

              <label className="block text-xs font-bold border-t border-primary/20 pt-3">
                {t('minAmountLabel')}
                <input
                  data-testid="input-category-min-amount"
                  type="number"
                  min="0"
                  step="1"
                  value={form.price}
                  onChange={(e) => update('price', e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-xs font-normal outline-none focus:border-primary"
                />
                <span className="mt-1 block text-[11px] font-normal text-muted-foreground">
                  {t('minAmountHint')}
                </span>
              </label>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block text-sm font-bold">
                {t('pricePerUnit')}
                <input
                  data-testid="input-category-price"
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.price}
                  onChange={(e) => update('price', e.target.value)}
                  className="mt-2 w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none"
                />
              </label>
              <label className="block text-sm font-bold">
                {t('stockQuantity')}
                <input
                  data-testid="input-category-stock"
                  type="number"
                  min="0"
                  step="0.25"
                  value={form.stock}
                  onChange={(e) => update('stock', e.target.value)}
                  className="mt-2 w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none"
                />
              </label>
              <label className="block text-sm font-bold">
                {t('lowStockAlert')}
                <input
                  data-testid="input-category-threshold"
                  type="number"
                  min="0"
                  value={form.threshold}
                  onChange={(e) => update('threshold', e.target.value)}
                  className="mt-2 w-full rounded-xl border border-input bg-background px-4 py-3 font-normal outline-none"
                />
              </label>
            </div>
          )}
        </div>

        {(uploadError || saveError) && (
          <div className="mt-4 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs font-semibold text-destructive">
            {uploadError || saveError}
          </div>
        )}

        <div className="mt-7 flex justify-end gap-2">
          <button
            type="button"
            data-testid="button-cancel-category"
            onClick={onClose}
            className="rounded-xl px-4 py-2.5 text-sm font-bold text-muted-foreground hover:bg-muted hover:text-foreground active:scale-95 transition-all"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            data-testid="button-save-category"
            disabled={!form.name.trim() || !form.price.trim() || !form.stock.trim() || isPending}
            onClick={onSave}
            className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
          >
            {isPending && <Loader2 size={15} className="animate-spin" />} {t('saveCategory')}
          </button>
        </div>
      </div>
    </div>
  );
}

function AnalyticsPage() {
  const { language, t } = useLanguage();
  const searchString = useSearch();
  const initialAnalyticsQuery = useMemo(() => {
    const sp = new URLSearchParams(searchString.startsWith('?') ? searchString.slice(1) : searchString);
    const tf = sp.get('timeframe');
    const dt = sp.get('date') || '';
    const validTf: 'all' | 'today' | 'week' | 'month' | 'custom' | undefined =
      tf === 'today' || tf === 'week' || tf === 'month' || tf === 'custom' || tf === 'all' ? tf : undefined;
    const resolvedTimeframe: 'all' | 'today' | 'week' | 'month' | 'custom' = dt ? 'custom' : (validTf ?? 'all');
    return {
      timeframe: resolvedTimeframe,
      date: dt,
    };
  }, [searchString]);

  const [timeframe, setTimeframe] = useState<'all' | 'today' | 'week' | 'month' | 'custom'>(
    () => initialAnalyticsQuery.timeframe,
  );
  const [customDate, setCustomDate] = useState<string>(() => initialAnalyticsQuery.date);
  const [statusMode, setStatusMode] = useState<'delivered' | 'confirmed'>('delivered');
  const [searchSweet, setSearchSweet] = useState<string>('');

  useEffect(() => {
    const sp = new URLSearchParams(searchString.startsWith('?') ? searchString.slice(1) : searchString);
    const dt = sp.get('date');
    const tf = sp.get('timeframe');
    if (dt) {
      setCustomDate(dt);
      setTimeframe('custom');
    } else if (tf === 'today' || tf === 'week' || tf === 'month' || tf === 'all') {
      setTimeframe(tf);
      setCustomDate('');
    }
  }, [searchString]);

  const params: GetDashboardAnalyticsParams = useMemo(() => ({
    timeframe,
    ...(customDate && timeframe === 'custom' ? { date: customDate } : {}),
    ...(statusMode ? { statusMode } : {}),
  }), [timeframe, customDate, statusMode]);

  const summaryQuery = useGetDashboardSummary();
  const analyticsQuery = useGetDashboardAnalytics(params, {
    query: {
      queryKey: getGetDashboardAnalyticsQueryKey(params),
      refetchInterval: 15_000,
    },
  });

  const analytics = analyticsQuery.data as DashboardAnalytics | undefined;
  const maxDaily = Math.max(...(analytics?.dailyOrders || []).map((item) => item.orders), 1);

  // Filter categoryTotals by search
  const displayedCategories = useMemo(() => {
    const list = analytics?.categoryTotals || [];
    if (!searchSweet.trim()) return list;
    const q = searchSweet.trim().toLowerCase();
    return list.filter((cat) => cat.categoryName.toLowerCase().includes(q));
  }, [analytics?.categoryTotals, searchSweet]);

  // Export CSV
  const handleExportCsv = () => {
    const list = analytics?.categoryTotals || [];
    if (list.length === 0) return;

    const headers = [
      language === 'ar' ? 'الصنف' : 'Sweet Name',
      language === 'ar' ? 'الوحدة' : 'Unit',
      language === 'ar' ? 'عبوات 1 كجم' : '1 kg Units',
      language === 'ar' ? 'عبوات 0.5 كجم' : '0.5 kg Units',
      language === 'ar' ? 'عبوات 0.25 كجم' : '0.25 kg Units',
      language === 'ar' ? 'إجمالي الوزن (كجم)' : 'Total Weight (kg)',
      language === 'ar' ? 'العلب' : 'Boxes',
      language === 'ar' ? 'القطع' : 'Pieces',
      language === 'ar' ? 'عدد الفواتير' : 'Invoices Count',
      language === 'ar' ? 'الإيراد (ج.م)' : 'Revenue (EGP)',
      language === 'ar' ? 'الحصة (%)' : 'Revenue Share (%)',
    ];

    const rows = list.map((item) => [
      sanitizeCsvCell(item.categoryName),
      sanitizeCsvCell(item.unit || ''),
      item.kilosSold ?? 0,
      item.halfKilosSold ?? 0,
      item.quarterKilosSold ?? 0,
      item.totalWeightKg ?? 0,
      item.boxesSold ?? 0,
      item.piecesSold ?? 0,
      item.ordersCount ?? 0,
      item.revenue ?? 0,
      `${item.revenueShare ?? 0}%`,
    ]);

    const csvContent = '\uFEFF' + [headers.map(sanitizeCsvCell).join(','), ...rows.map((r) => r.join(','))].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `sales-analytics-${timeframe}-${getTodayCairoIso()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const getUnitBadge = (unit?: string) => {
    if (unit === 'half_kilo') return language === 'ar' ? '½ كجم' : '0.5 kg';
    if (unit === 'quarter_kilo') return language === 'ar' ? '¼ كجم' : '0.25 kg';
    if (unit === 'kilo') return language === 'ar' ? 'كجم' : '1 kg';
    if (unit === 'box') return language === 'ar' ? 'علبة' : 'Box';
    if (unit === 'piece') return language === 'ar' ? 'قطعة' : 'Pc';
    if (unit === 'amount') return language === 'ar' ? 'ج.م.' : 'EGP';
    return unit || '';
  };

  return (
    <div className="mx-auto max-w-[1400px] space-y-6 overflow-hidden">
      {/* Header */}
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">
          {t('signals')}
        </p>
        <h1 className="mt-2 font-display text-4xl">{t('eidAtGlance')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('analyticsDescription')}</p>
      </div>

      {/* Timeframe & Status Mode Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-muted-foreground me-1">
            <CalendarDays size={15} className="text-primary" />
            <span>{language === 'ar' ? 'الفترة الزمنية:' : 'Time Period:'}</span>
          </div>

          <button
            type="button"
            data-testid="button-timeframe-all"
            onClick={() => { setTimeframe('all'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              timeframe === 'all'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'طوال الموسم' : 'All Season'}
          </button>

          <button
            type="button"
            data-testid="button-timeframe-today"
            onClick={() => { setTimeframe('today'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all flex items-center gap-1.5 ${
              timeframe === 'today'
                ? 'bg-[hsl(9_54%_55%)] text-white shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            <Clock3 size={13} />
            <span>{language === 'ar' ? 'اليوم (Today)' : 'Today'}</span>
          </button>

          <button
            type="button"
            data-testid="button-timeframe-week"
            onClick={() => { setTimeframe('week'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              timeframe === 'week'
                ? 'bg-[hsl(38_74%_45%)] text-white shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'هذا الأسبوع' : 'This Week'}
          </button>

          <button
            type="button"
            data-testid="button-timeframe-month"
            onClick={() => { setTimeframe('month'); setCustomDate(''); }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              timeframe === 'month'
                ? 'bg-[hsl(164_31%_25%)] text-white shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {language === 'ar' ? 'هذا الشهر' : 'This Month'}
          </button>

          {/* Custom Date Input */}
          <div
            className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs transition-all ${
              timeframe === 'custom' && customDate
                ? 'border-primary bg-primary/10 ring-2 ring-primary/20'
                : 'border-border bg-muted/60 hover:border-primary/40'
            }`}
          >
            <span className="text-[11px] font-bold text-muted-foreground">{language === 'ar' ? 'يوم محدد:' : 'Date:'}</span>
            <input
              type="date"
              data-testid="input-analytics-date"
              value={customDate}
              onChange={(e) => {
                const nextDate = e.target.value;
                setCustomDate(nextDate);
                if (nextDate) setTimeframe('custom');
                else setTimeframe('all');
              }}
              className="bg-transparent text-xs font-bold outline-none cursor-pointer text-foreground"
            />
            {customDate && (
              <button
                type="button"
                data-testid="button-clear-analytics-date"
                aria-label={language === 'ar' ? 'مسح التاريخ' : 'Clear date'}
                onClick={() => { setCustomDate(''); setTimeframe('all'); }}
                className="rounded-md p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {analyticsQuery.isFetching && !analyticsQuery.isLoading && (
            <Loader2 size={14} className="animate-spin text-primary shrink-0" />
          )}
        </div>

        {/* Status Mode Toggle (Delivered vs Confirmed) */}
        <div className="flex items-center gap-1 rounded-xl border border-border bg-muted/50 p-1">
          <button
            type="button"
            data-testid="button-mode-delivered"
            onClick={() => setStatusMode('delivered')}
            className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              statusMode === 'delivered'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {t('deliveredOnlyMode')}
          </button>
          <button
            type="button"
            data-testid="button-mode-confirmed"
            onClick={() => setStatusMode('confirmed')}
            className={`rounded-lg px-2.5 py-1 text-xs font-bold transition-all ${
              statusMode === 'confirmed'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {t('confirmedMode')}
          </button>
        </div>
      </div>

      {summaryQuery.isLoading || analyticsQuery.isLoading ? (
        <PageLoader label={t('gatheringSeason')} />
      ) : summaryQuery.isError || analyticsQuery.isError ? (
        <QueryError retry={() => { summaryQuery.refetch(); analyticsQuery.refetch(); }} />
      ) : (
        <>
          {/* Top KPI Metrics Banner */}
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {t('totalDeliveredRevenue')}
                </span>
                <DollarSign size={18} className="text-primary" />
              </div>
              <p className="mt-3 font-mono text-2xl sm:text-3xl font-bold text-foreground">
                {money.format(analytics?.summary?.totalRevenue ?? 0)}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {statusMode === 'delivered' ? (language === 'ar' ? 'المبيعات المسلّمة فعلياً' : 'Delivered sales') : (language === 'ar' ? 'شامل الحجوزات المؤكدة' : 'Confirmed bookings')}
              </p>
            </div>

            <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {t('totalWeightSold')}
                </span>
                <Scale size={18} className="text-[hsl(38_74%_55%)]" />
              </div>
              <p className="mt-3 font-mono text-2xl sm:text-3xl font-bold text-foreground">
                {(analytics?.summary?.totalWeightKg ?? 0).toFixed(1)} <span className="text-sm font-sans text-muted-foreground">{language === 'ar' ? 'كجم' : 'kg'}</span>
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {language === 'ar' ? 'صافي أوزان الكعك والحلويات' : 'Net sweet weights sold'}
              </p>
            </div>

            <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {t('totalBoxesSold')}
                </span>
                <Package size={18} className="text-[hsl(9_54%_55%)]" />
              </div>
              <p className="mt-3 font-mono text-2xl sm:text-3xl font-bold text-foreground">
                {analytics?.summary?.totalBoxes ?? 0} <span className="text-sm font-sans text-muted-foreground">{language === 'ar' ? 'علبة' : 'boxes'}</span>
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {language === 'ar' ? 'العلب الجاهزة والمشكلة' : 'Pre-packed boxes sold'}
              </p>
            </div>

            <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {t('deliveredOrdersCount')}
                </span>
                <ClipboardList size={18} className="text-[hsl(153_38%_40%)]" />
              </div>
              <p className="mt-3 font-mono text-2xl sm:text-3xl font-bold text-foreground">
                {analytics?.summary?.totalOrders ?? 0}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {language === 'ar' ? 'فواتير تم تحصيلها' : 'Delivered order tickets'}
              </p>
            </div>
          </div>

          {/* Interactive Sold Items Breakdown Table */}
          <section className="rounded-2xl border border-border bg-card shadow-xs overflow-hidden">
            <div className="border-b border-border p-4 sm:p-6 flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-2xl font-bold text-foreground">
                  {t('soldBreakdownTitle')}
                </h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('soldBreakdownSubtitle')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {/* Search Bar */}
                <div className="relative min-w-[200px]">
                  <Search size={15} className="absolute left-3 rtl:left-auto rtl:right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    data-testid="input-search-sold-sweet"
                    value={searchSweet}
                    onChange={(e) => setSearchSweet(e.target.value)}
                    placeholder={t('searchSoldSweets')}
                    className="w-full rounded-xl bg-muted py-2 pl-9 pr-3 rtl:pl-3 rtl:pr-9 text-xs outline-none focus:ring-2 focus:ring-primary/40 font-medium"
                  />
                  {searchSweet && (
                    <button
                      type="button"
                      aria-label={language === 'ar' ? 'مسح البحث' : 'Clear search'}
                      onClick={() => setSearchSweet('')}
                      className="absolute right-2.5 rtl:right-auto rtl:left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                {/* CSV Export Button */}
                <button
                  type="button"
                  data-testid="button-export-sales-csv"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2 text-xs font-bold text-foreground hover:bg-muted shadow-2xs transition-all active:scale-95"
                >
                  <Download size={14} />
                  <span>{t('exportReportCsv')}</span>
                </button>
              </div>
            </div>

            {displayedCategories.length === 0 ? (
              <div className="py-12 text-center text-muted-foreground p-6">
                <Package size={36} className="mx-auto text-muted-foreground/30 mb-2" />
                <p className="text-xs font-semibold">{t('noSalesInPeriod')}</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right rtl:text-right ltr:text-left text-xs" dir={language === 'ar' ? 'rtl' : 'ltr'}>
                  <thead className="bg-muted/50 border-b border-border text-[11px] font-bold text-muted-foreground uppercase tracking-wider">
                    <tr>
                      <th className="px-4 py-3 sm:px-6">{t('item')}</th>
                      <th className="px-4 py-3">{t('exactWeightsCol')}</th>
                      <th className="px-4 py-3 text-center">{t('ordersCol')}</th>
                      <th className="px-4 py-3">{t('revenueCol')}</th>
                      <th className="px-4 py-3 w-48">{t('salesShare')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {displayedCategories.map((item, index) => {
                      const isWeighted = item.unit === 'kilo' || (item.totalWeightKg ?? 0) > 0;
                      const hasSales = item.revenue > 0 || (item.quantity > 0);

                      return (
                        <tr
                          key={item.categoryName}
                          data-testid={`row-sold-category-${item.categoryId || index}`}
                          className={`hover:bg-muted/40 transition-colors ${!hasSales ? 'opacity-60' : ''}`}
                        >
                          {/* Sweet Name & Image */}
                          <td className="px-4 py-3 sm:px-6">
                            <div className="flex items-center gap-3">
                              <div className="size-10 rounded-xl overflow-hidden bg-muted shrink-0 border border-border">
                                <img
                                  src={item.imageUrl || getCategoryFallbackImage(item.categoryName)}
                                  alt={item.categoryName}
                                  className="size-full object-cover"
                                  loading="lazy"
                                />
                              </div>
                              <div>
                                <p className="font-bold text-foreground text-sm">{item.categoryName}</p>
                                <span className="inline-block rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-bold text-muted-foreground mt-0.5">
                                  {getUnitBadge(item.unit)}
                                </span>
                              </div>
                            </div>
                          </td>

                          {/* Amounts & Exact Weights */}
                          <td className="px-4 py-3">
                            {hasSales ? (
                              isWeighted ? (
                                <div>
                                  <div className="flex items-baseline gap-1.5">
                                    <span className="font-mono text-base font-bold text-foreground">
                                      {(item.totalWeightKg ?? 0).toFixed(1)}
                                    </span>
                                    <span className="text-xs font-bold text-primary">
                                      {language === 'ar' ? 'كجم صافي' : 'kg net'}
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground mt-0.5">
                                    {(item.kilosSold ?? 0) > 0 && (
                                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                                        {item.kilosSold} × {language === 'ar' ? '1 كجم' : '1kg'}
                                      </span>
                                    )}
                                    {(item.halfKilosSold ?? 0) > 0 && (
                                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                                        {item.halfKilosSold} × {language === 'ar' ? '½ كجم' : '0.5kg'}
                                      </span>
                                    )}
                                    {(item.quarterKilosSold ?? 0) > 0 && (
                                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                                        {item.quarterKilosSold} × {language === 'ar' ? '¼ كجم' : '0.25kg'}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              ) : item.unit === 'box' ? (
                                <div className="font-mono text-sm font-bold text-foreground">
                                  {item.boxesSold || item.quantity} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'علبة' : 'boxes'}</span>
                                </div>
                              ) : item.unit === 'amount' ? (
                                <div className="font-mono text-sm font-bold text-foreground">
                                  {money.format(item.revenue)} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'بالمبلغ' : 'by amount'}</span>
                                </div>
                              ) : (
                                <div className="font-mono text-sm font-bold text-foreground">
                                  {item.piecesSold || item.quantity} <span className="text-xs font-normal text-muted-foreground">{language === 'ar' ? 'قطعة' : 'pieces'}</span>
                                </div>
                              )
                            ) : (
                              <span className="text-muted-foreground text-[11px]">—</span>
                            )}
                          </td>

                          {/* Orders Count */}
                          <td className="px-4 py-3 text-center">
                            <span className="font-mono font-bold text-xs rounded-full bg-muted px-2.5 py-1">
                              {item.ordersCount ?? 0}
                            </span>
                          </td>

                          {/* Revenue */}
                          <td className="px-4 py-3">
                            <span className="font-mono font-bold text-sm text-foreground">
                              {money.format(item.revenue)}
                            </span>
                          </td>

                          {/* Revenue Share & Progress Bar */}
                          <td className="px-4 py-3">
                            <div className="space-y-1">
                              <div className="flex justify-between text-[11px] font-mono">
                                <span className="font-bold text-primary">{item.revenueShare ?? 0}%</span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                                <div
                                  className={`h-full rounded-full transition-all duration-500 ${
                                    index % 2 === 0 ? 'bg-primary' : 'bg-[hsl(38_74%_55%)]'
                                  }`}
                                  style={{ width: `${Math.min(100, Math.max(item.revenueShare ?? 0, 0))}%` }}
                                />
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Charts Row */}
          <div className="mt-8 grid gap-5 lg:grid-cols-[1.35fr_.65fr]">
            <section className="rounded-2xl border border-border bg-card p-4 sm:p-6 shadow-xs overflow-hidden">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
                    {t('ordersSevenDays')}
                  </p>
                  <h2 className="mt-1 font-display text-2xl">{t('warmingUp')}</h2>
                </div>
                <BarChart3 className="text-[hsl(9_54%_63%)]" size={23} />
              </div>
              <div className="mt-8 overflow-x-auto pb-2">
                <div className="flex h-56 min-w-[340px] items-end gap-2 border-b border-s border-border px-3 pb-0 sm:gap-4">
                  {(analytics?.dailyOrders || []).map((point) => (
                    <button
                      key={point.date}
                      type="button"
                      onClick={() => {
                        setCustomDate(point.date);
                        setTimeframe('custom');
                      }}
                      title={`${point.date} — ${point.orders} ${t('ordersCol')}`}
                      className="group flex h-full flex-1 min-w-[24px] flex-col items-center justify-end gap-2 bg-transparent border-0 p-0"
                    >
                      <div
                        className="relative w-full max-w-12 rounded-t-lg bg-[hsl(38_74%_63%)] transition-all group-hover:bg-[hsl(9_54%_63%)]"
                        style={{ height: `${Math.max((point.orders / maxDaily) * 85, 7)}%` }}
                      >
                        <span className="absolute -top-6 left-1/2 -translate-x-1/2 font-mono-ui text-[10px] opacity-0 transition-opacity group-hover:opacity-100">
                          {point.orders}
                        </span>
                      </div>
                      <span className="font-mono-ui text-[9px] text-muted-foreground">{point.date.slice(5)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </section>

            <section className="rounded-2xl bg-[hsl(164_31%_18%)] p-6 text-[hsl(39_45%_94%)] shadow-xs overflow-hidden">
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-[hsl(38_74%_63%)]">
                {t('countdown')}
              </p>
              <div className="mt-7 flex items-baseline gap-3">
                <span className="font-display text-7xl text-[hsl(38_74%_63%)]">
                  {summaryQuery.data?.daysUntilEid ?? '—'}
                </span>
                <span className="text-sm text-[hsl(39_18%_69%)]">{t('daysLeft')}</span>
              </div>
              <p className="mt-5 text-sm leading-6 text-[hsl(39_18%_69%)]">{t('celebration')}</p>
              <div className="mt-7 flex items-center gap-2 text-xs font-bold text-[hsl(38_74%_63%)]">
                <Sparkles size={14} /> {t('seasonOn')}
              </div>
            </section>
          </div>

          {/* Order Mix Status Cards */}
          <section className="rounded-2xl border border-border bg-card p-6 shadow-xs">
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
              {t('orderMix')}
            </p>
            <h2 className="mt-1 font-display text-2xl">{t('whereStand')}</h2>
            <div className="mt-6 grid gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6">
              {(analytics?.statusTotals || []).map((item) => (
                <div key={item.status} className="flex flex-col justify-between rounded-xl bg-muted p-4">
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2.5 rounded-full ${
                        item.status === 'ready'
                          ? 'bg-[hsl(153_28%_48%)]'
                          : item.status === 'pending'
                          ? 'bg-[hsl(38_74%_63%)]'
                          : item.status === 'delivered'
                          ? 'bg-primary'
                          : 'bg-[hsl(9_54%_63%)]'
                      }`}
                    />
                    <span className="text-xs font-semibold">{getStatusLabel(item.status, language)}</span>
                  </div>
                  <span className="mt-3 font-display text-2xl">{item.count}</span>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

const permissionOptions: Array<{ key: StaffPermission; label: CopyKey }> = [
  { key: 'orders', label: 'ordersPermission' },
  { key: 'inventory', label: 'inventoryPermission' },
  { key: 'analytics', label: 'analyticsPermission' },
];

type ExtendedStaffMember = StaffMember & {
  status?: 'pending' | 'approved' | 'rejected';
  username?: string;
};

function TeamPage() {
  const { t, language } = useLanguage();
  const queryClient = useQueryClient();
  const usersQuery = useListStaffUsers({
    query: { queryKey: getListStaffUsersQueryKey(), staleTime: 0 },
  });
  const updateUser = useUpdateStaffUser();
  const [drafts, setDrafts] = useState<Record<string, { staffAccess: boolean; permissions: StaffPermission[] }>>({});
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [editingCredentialsMember, setEditingCredentialsMember] = useState<ExtendedStaffMember | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [savingUserId, setSavingUserId] = useState<string | null>(null);

  const members = (Array.isArray(usersQuery.data) ? usersQuery.data : []) as ExtendedStaffMember[];

  const getDraft = (member: ExtendedStaffMember) =>
    drafts[member.userId] || { staffAccess: member.staffAccess, permissions: member.permissions };

  const updateDraft = (member: ExtendedStaffMember, patch: Partial<{ staffAccess: boolean; permissions: StaffPermission[] }>) => {
    const current = getDraft(member);
    setDrafts((value) => ({ ...value, [member.userId]: { ...current, ...patch } }));
  };

  const clearDraft = (userId: string) => {
    setDrafts((prev) => {
      if (!(userId in prev)) return prev;
      const next = { ...prev };
      delete next[userId];
      return next;
    });
  };

  const save = (member: ExtendedStaffMember) => {
    const data = getDraft(member);
    const cleanedPermissions = data.permissions.filter((p) => p !== 'team');
    if (data.staffAccess && cleanedPermissions.length === 0) {
      const proceed = window.confirm(
        language === 'ar'
          ? `تنبيه: لم تحدد أي صلاحية للموظف ${member.name} (الطلبات أو المخزون أو التحليلات). هل تريد الحفظ بدون صلاحيات؟`
          : `Warning: No permissions selected for ${member.name} (Orders, Inventory, or Analytics). Save with zero permissions?`,
      );
      if (!proceed) return;
    }
    setSavingUserId(member.userId);
    updateUser.mutate({ userId: member.userId, data: { ...data, permissions: cleanedPermissions } }, {
      onSuccess: () => {
        clearDraft(member.userId);
        queryClient.invalidateQueries({ queryKey: getListStaffUsersQueryKey() });
        queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
        queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      },
      onError: () => {
        alert(language === 'ar' ? 'تعذر حفظ صلاحيات الموظف.' : 'Failed to save staff permissions.');
      },
      onSettled: () => {
        setSavingUserId((curr) => (curr === member.userId ? null : curr));
      },
    });
  };

  const handleApproveStaff = async (member: ExtendedStaffMember) => {
    setActionLoadingId(member.userId);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getStaffAuthHeaders(),
      };

      const res = await fetch(`/api/staff/users/${encodeURIComponent(member.userId)}`, {
        method: 'PATCH',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          staffAccess: true,
          status: 'approved',
          permissions: ['orders'],
        }),
      });
      if (res.ok) {
        clearDraft(member.userId);
        queryClient.invalidateQueries({ queryKey: getListStaffUsersQueryKey() });
      } else {
        alert(language === 'ar' ? 'تعذر قبول الموظف' : 'Failed to approve staff');
      }
    } catch {
      alert(language === 'ar' ? 'تعذر الاتصال بالخادم' : 'Failed to connect to server');
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleRejectOrDelete = async (member: ExtendedStaffMember, isPending: boolean) => {
    const confirmMsg = isPending
      ? (language === 'ar' ? `هل تريد رفض طلب ${member.name}؟` : `Reject request from ${member.name}?`)
      : (language === 'ar' ? `هل أنت متأكد من حذف حساب ${member.name}؟` : `Delete account for ${member.name}?`);

    if (!window.confirm(confirmMsg)) return;

    setActionLoadingId(member.userId);
    try {
      const headers: Record<string, string> = {
        ...getStaffAuthHeaders(),
      };

      const res = await fetch(`/api/staff/users/${encodeURIComponent(member.userId)}`, {
        method: 'DELETE',
        headers,
        credentials: 'include',
      });
      if (res.ok) {
        clearDraft(member.userId);
        queryClient.invalidateQueries({ queryKey: getListStaffUsersQueryKey() });
        queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      } else {
        alert(language === 'ar' ? 'فشلت العملية' : 'Action failed');
      }
    } catch {
      alert(language === 'ar' ? 'تعذر الاتصال بالخادم' : 'Failed to connect to server');
    } finally {
      setActionLoadingId(null);
    }
  };

  const ownerMembers = members.filter((m) => m.role === 'owner');
  const pendingMembers = members.filter((m) => m.role !== 'owner' && m.status === 'pending');
  const approvedStaffMembers = members.filter((m) => m.role !== 'owner' && m.status !== 'pending');

  return (
    <div className="mx-auto max-w-[1100px] space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[hsl(9_54%_63%)]">{t('manageTeam')}</p>
          <h1 className="mt-2 font-display text-4xl">{t('team')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t('teamDescription')}</p>
        </div>
        <div className="rounded-xl bg-muted px-4 py-3 text-xs text-muted-foreground">
          {language === 'ar'
            ? 'المالك فقط هو المخول بقبول طلبات انضمام الموظفين وتعديل صلاحياتهم.'
            : 'Only the shop owner can approve staff requests and manage permissions.'}
        </div>
      </div>

      {usersQuery.isLoading ? (
        <PageLoader label={t('loading')} />
      ) : usersQuery.isError ? (
        <div className="mt-8"><QueryError retry={() => usersQuery.refetch()} /></div>
      ) : (
        <div className="space-y-8">
          {/* Section 1: Owner Card */}
          <div>
            <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <Crown size={15} className="text-[hsl(38_74%_63%)]" />
              {language === 'ar' ? 'حساب مالك المحل الرئيسي (admin)' : 'Main Shop Owner Account (admin)'}
            </h2>
            {ownerMembers.map((owner) => (
              <article key={owner.userId} className="rounded-2xl border-2 border-[hsl(38_74%_63%/0.4)] bg-card p-5 md:p-6 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid size-12 shrink-0 place-items-center rounded-2xl bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)] font-bold">
                      <Crown size={24} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="truncate font-bold text-lg">{owner.name}</h3>
                        <span className="rounded-full bg-[hsl(38_74%_63%/0.2)] px-2.5 py-0.5 text-xs font-extrabold text-[hsl(34_65%_35%)]">
                          {language === 'ar' ? '👑 مالك المحل' : '👑 Shop Owner'}
                        </span>
                      </div>
                      <p className="truncate text-xs text-muted-foreground mt-0.5" dir="ltr">
                        {owner.email}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/admin/team/${encodeURIComponent(owner.userId)}`}
                      data-testid={`link-revenue-profile-${owner.userId}`}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                    >
                      <BarChart3 size={14} className="text-primary" />
                      <span>{t('employeeRevenueProfile')}</span>
                    </Link>
                    <button
                      type="button"
                      onClick={() => setPasswordDialogOpen(true)}
                      className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground hover:opacity-90"
                    >
                      <KeyRound size={14} />
                      {language === 'ar' ? 'تغيير كلمة المرور' : 'Change Password'}
                    </button>
                  </div>
                </div>
                <div className="mt-4 pt-3 border-t border-border flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {language === 'ar'
                      ? 'المالك يمتلك كافة الصلاحيات للطلبات، المخزون، التحليلات، وإدارة الموظفين.'
                      : 'Owner has full unrestricted permissions for orders, inventory, analytics, and staff.'}
                  </span>
                  <span className="font-mono text-[11px] font-bold text-primary">
                    username: admin
                  </span>
                </div>
              </article>
            ))}
          </div>

          <StaffPortalShareCard language={language} />

          <GuestOrderLimitSettingsCard language={language} />

          <OverridePasswordSettingsCard language={language} />

          {/* Section 2: Pending Approval Requests */}
          <div>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Clock3 size={15} className="text-[hsl(9_54%_63%)]" />
                {language === 'ar' ? 'طلبات انضمام الموظفين المعلقة' : 'Pending Staff Join Requests'}
                {pendingMembers.length > 0 && (
                  <span className="rounded-full bg-[hsl(9_54%_63%)] px-2 py-0.5 text-[10px] font-bold text-white">
                    {pendingMembers.length}
                  </span>
                )}
              </h2>
            </div>

            {pendingMembers.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border bg-card/50 p-6 text-center text-xs text-muted-foreground">
                {language === 'ar'
                  ? 'لا توجد طلبات موظفين قيد الانتظار حاليًا.'
                  : 'No staff join requests pending approval right now.'}
              </div>
            ) : (
              <div className="space-y-3">
                {pendingMembers.map((member) => (
                  <article key={member.userId} className="rounded-2xl border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.04)] p-5">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-secondary font-bold">
                          {member.name.split(' ').map((p) => p[0]).slice(0, 2).join('')}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <h3 className="truncate font-semibold">{member.name}</h3>
                            <span className="rounded-full bg-[hsl(38_74%_63%/0.25)] px-2.5 py-0.5 text-[11px] font-bold text-[hsl(34_65%_35%)]">
                              {language === 'ar' ? '⏳ قيد انتظار موافقة المالك' : '⏳ Awaiting Owner Approval'}
                            </span>
                          </div>
                          <p className="truncate text-xs text-muted-foreground" dir="ltr">
                            {member.username ? `@${member.username} · ` : ''}{member.email}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid={`button-edit-staff-credentials-${member.userId}`}
                          disabled={actionLoadingId === member.userId}
                          onClick={() => setEditingCredentialsMember(member)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                        >
                          <KeyRound size={13} className="text-primary" />
                          <span>{language === 'ar' ? 'تعديل الدخول' : 'Edit Login'}</span>
                        </button>

                        <button
                          type="button"
                          disabled={actionLoadingId === member.userId}
                          onClick={() => handleApproveStaff(member)}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[hsl(153_28%_48%)] px-4 py-2.5 text-xs font-bold text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {actionLoadingId === member.userId ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <UserCheck size={14} />
                          )}
                          {language === 'ar' ? 'قبول وتفعيل الموظف' : 'Approve & Activate'}
                        </button>

                        <button
                          type="button"
                          disabled={actionLoadingId === member.userId}
                          onClick={() => handleRejectOrDelete(member, true)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-destructive/30 px-3 py-2.5 text-xs font-bold text-destructive hover:bg-destructive/10 disabled:opacity-50"
                        >
                          <UserX size={14} />
                          {language === 'ar' ? 'رفض' : 'Reject'}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>

          {/* Section 3: Approved Staff Members */}
          <div>
            <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <Users size={15} />
              {language === 'ar' ? 'الموظفون المعتمدون' : 'Approved Staff Members'}
            </h2>

            {approvedStaffMembers.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border bg-card/50 p-6 text-center text-xs text-muted-foreground">
                {language === 'ar'
                  ? 'لا يوجد موظفون معتمدون حاليًا. يمكنك قبول الموظفين من قسم الطلبات المعلقة أعلاه.'
                  : 'No approved staff members yet. New staff accounts appear in the pending section above.'}
              </div>
            ) : (
              <div className="space-y-4">
                {approvedStaffMembers.map((member) => {
                  const draft = getDraft(member);
                  return (
                    <article key={member.userId} data-testid={`card-staff-${member.userId}`} className="rounded-2xl border border-border bg-card p-5 md:p-6">
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-secondary font-bold">
                            {member.name.split(' ').map((p) => p[0]).slice(0, 2).join('')}
                          </div>
                          <div className="min-w-0">
                            <h3 className="truncate font-semibold">{member.name}</h3>
                            <p className="truncate text-xs text-muted-foreground" dir="ltr">
                              {member.username ? `@${member.username} · ` : ''}{member.email}
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            href={`/admin/team/${encodeURIComponent(member.userId)}`}
                            data-testid={`link-revenue-profile-${member.userId}`}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                          >
                            <BarChart3 size={13} className="text-primary" />
                            <span>{t('employeeRevenueProfile')}</span>
                          </Link>
                          <button
                            type="button"
                            data-testid={`button-edit-staff-credentials-${member.userId}`}
                            onClick={() => setEditingCredentialsMember(member)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                          >
                            <KeyRound size={13} className="text-primary" />
                            <span>{language === 'ar' ? 'تعديل الدخول' : 'Edit Login'}</span>
                          </button>
                          <span className={`rounded-full px-3 py-1 text-xs font-bold ${draft.staffAccess ? 'bg-[hsl(153_28%_48%/0.15)] text-[hsl(153_38%_30%)]' : 'bg-destructive/10 text-destructive'}`}>
                            {draft.staffAccess ? t('staff') : (language === 'ar' ? 'موقوف' : 'Disabled')}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRejectOrDelete(member, false)}
                            disabled={actionLoadingId === member.userId}
                            className="rounded-xl border border-border p-2 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            aria-label={language === 'ar' ? 'حذف الموظف' : 'Delete Staff'}
                            title={language === 'ar' ? 'حذف الموظف' : 'Delete Staff'}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </div>

                      <div className="mt-6 border-t border-border pt-5">
                        <label className="flex items-center gap-3 text-sm font-bold">
                          <input
                            type="checkbox"
                            checked={draft.staffAccess}
                            onChange={(e) => updateDraft(member, { staffAccess: e.target.checked })}
                            className="size-4 accent-[hsl(164_31%_18%)]"
                          />
                          {draft.staffAccess ? t('enableStaff') : t('disableStaff')}
                        </label>
                        <div className="mt-4 grid gap-2 sm:grid-cols-2">
                          {permissionOptions.map(({ key, label }) => (
                            <label key={key} className="flex items-center gap-3 rounded-xl bg-muted p-3 text-sm">
                              <input
                                type="checkbox"
                                checked={draft.permissions.includes(key)}
                                onChange={(e) => updateDraft(member, {
                                  permissions: e.target.checked
                                    ? [...draft.permissions, key]
                                    : draft.permissions.filter((item) => item !== key),
                                })}
                                disabled={!draft.staffAccess}
                                className="size-4 accent-[hsl(164_31%_18%)]"
                              />
                              {t(label)}
                            </label>
                          ))}
                        </div>
                        <button
                          type="button"
                          data-testid={`button-save-staff-${member.userId}`}
                          onClick={() => save(member)}
                          disabled={savingUserId === member.userId}
                          className="mt-5 inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 hover:shadow-md active:scale-95 transition-all disabled:opacity-50"
                        >
                          {savingUserId === member.userId && <Loader2 size={15} className="animate-spin" />} {t('savePermissions')}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <ChangePasswordDialog isOpen={passwordDialogOpen} onClose={() => setPasswordDialogOpen(false)} />
      {editingCredentialsMember && (
        <Suspense fallback={null}>
          <StaffCredentialsModal
            member={editingCredentialsMember}
            language={language}
            onClose={() => setEditingCredentialsMember(null)}
            onUpdated={() => {
              queryClient.invalidateQueries({ queryKey: getListStaffUsersQueryKey() });
              queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function EmployeeRevenueProfilePage() {
  const { language, t, formatMoney } = useLanguage();
  const access = useStaffAccess();
  const [, routeParams] = useRoute('/admin/team/:userId');
  const userId = routeParams?.userId ? decodeURIComponent(routeParams.userId) : '';
  const [timeframe, setTimeframe] = useState<'all' | 'today' | 'week' | 'month' | 'custom'>('all');
  const [customDate, setCustomDate] = useState<string>('');
  const [printingDay, setPrintingDay] = useState<DailyEmployeeRevenueRow | null>(null);
  const [forceClosingShiftId, setForceClosingShiftId] = useState<number | null>(null);

  const profileQuery = useQuery<EmployeeRevenueProfile>({
    queryKey: ['employee-revenue-profile', userId, timeframe, customDate],
    enabled: access.role === 'owner' && Boolean(userId),
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (timeframe !== 'all' && timeframe !== 'custom') {
        qs.set('timeframe', timeframe);
      }
      if (timeframe === 'custom' && customDate) {
        qs.set('date', customDate);
      }
      const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
      const res = await fetch(
        `/api/staff/users/${encodeURIComponent(userId)}/revenue-profile${querySuffix}`,
        {
          headers: getStaffAuthHeaders(),
          credentials: 'include',
        },
      );
      if (!res.ok) throw new Error('Failed to load employee revenue profile');
      return res.json();
    },
  });

  useEffect(() => {
    if (!printingDay) return;
    const handleAfterPrint = () => {
      setPrintingDay(null);
    };
    window.addEventListener('afterprint', handleAfterPrint);
    return () => {
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, [printingDay]);

  const handleForceEndShift = async (shiftId: number) => {
    const confirmMsg = language === 'ar'
      ? 'هل تريد إنهاء هذه الوردية المفتوحة يدوياً وحفظ إيرادها؟'
      : 'Force-close this active shift now and lock its delivered revenue?';
    if (!window.confirm(confirmMsg)) return;
    setForceClosingShiftId(shiftId);
    try {
      const res = await fetch(`/api/shifts/${shiftId}/force-end`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getStaffAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ notes: language === 'ar' ? 'إغلاق يدوي بواسطة المالك' : 'Force-closed by owner' }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to force-close shift');
      }
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
    } catch (err: any) {
      alert(err?.message || (language === 'ar' ? 'تعذر إنهاء الوردية.' : 'Failed to close shift.'));
    } finally {
      setForceClosingShiftId(null);
    }
  };

  if (access.role !== 'owner') {
    return <PermissionDenied />;
  }

  if (profileQuery.isLoading) {
    return <PageLoader label={t('loading')} />;
  }

  if (profileQuery.isError || !profileQuery.data) {
    return <QueryError retry={() => profileQuery.refetch()} />;
  }

  const { employee, summary, days } = profileQuery.data;

  return (
    <div className="mx-auto max-w-[1200px] space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href="/admin/team"
            className="inline-flex items-center gap-1.5 text-xs font-bold text-primary hover:underline"
          >
            <ArrowRight size={13} className="ltr:rotate-180" />
            <span>{t('team')}</span>
          </Link>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h1 className="font-display text-3xl sm:text-4xl font-bold">{employee.fullName}</h1>
            <span className="rounded-full bg-secondary px-3 py-1 text-xs font-bold text-foreground">
              {employee.role === 'owner' ? t('owner') : t('staff')}
            </span>
            <span className="font-mono-ui text-xs text-muted-foreground" dir="ltr">
              @{employee.username}
            </span>
          </div>
          <p className="mt-1.5 text-sm text-muted-foreground">{t('employeeRevenueProfile')}</p>
        </div>
      </div>

      {/* Period Summary KPIs */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <p className="text-xs font-bold text-muted-foreground">{t('totalDeliveredRevenue')}</p>
          <p className="mt-2 font-display text-2xl sm:text-3xl font-bold text-primary tabular-nums">
            {formatMoney(summary.totalRevenue)}
          </p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <p className="text-xs font-bold text-muted-foreground">{t('deliveredOrdersCount')}</p>
          <p className="mt-2 font-display text-2xl sm:text-3xl font-bold tabular-nums">
            {summary.totalOrders}
          </p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <p className="text-xs font-bold text-muted-foreground">
            {language === 'ar' ? 'عدد الورديات' : 'Shifts Worked'}
          </p>
          <p className="mt-2 font-display text-2xl sm:text-3xl font-bold tabular-nums">
            {summary.totalShifts}
          </p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5 shadow-xs">
          <p className="text-xs font-bold text-muted-foreground">
            {language === 'ar' ? 'كاش / ديجيتال' : 'Cash / Digital'}
          </p>
          <p className="mt-2 text-xs font-bold tabular-nums space-y-1">
            <span className="block text-foreground">
              {language === 'ar' ? 'كاش:' : 'Cash:'} {formatMoney(summary.paymentBreakdown.cash)}
            </span>
            <span className="block text-muted-foreground">
              {language === 'ar' ? 'تحويلات/بطاقة:' : 'Digital:'}{' '}
              {formatMoney(
                summary.paymentBreakdown.instapay +
                  summary.paymentBreakdown.vodafone_cash +
                  summary.paymentBreakdown.card,
              )}
            </span>
          </p>
        </div>
      </div>

      {/* Period Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card p-3 shadow-xs">
        <div className="flex items-center gap-1.5 text-xs font-bold text-muted-foreground me-1">
          <CalendarDays size={15} className="text-primary" />
          <span>{language === 'ar' ? 'الفترة الزمنية:' : 'Period:'}</span>
        </div>

        {(
          [
            { key: 'all', label: language === 'ar' ? 'طوال الموسم' : 'All Season' },
            { key: 'today', label: language === 'ar' ? 'اليوم' : 'Today' },
            { key: 'week', label: language === 'ar' ? 'هذا الأسبوع' : 'This Week' },
            { key: 'month', label: language === 'ar' ? 'هذا الشهر' : 'This Month' },
          ] as const
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              setTimeframe(item.key);
              setCustomDate('');
            }}
            className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
              timeframe === item.key
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}

        <div
          className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs ${
            timeframe === 'custom' && customDate
              ? 'border-primary bg-primary/10 ring-2 ring-primary/20'
              : 'border-border bg-muted/60'
          }`}
        >
          <span className="text-[11px] font-bold text-muted-foreground">
            {language === 'ar' ? 'يوم محدد:' : 'Date:'}
          </span>
          <input
            type="date"
            data-testid="input-employee-profile-date"
            value={customDate}
            onChange={(e) => {
              const val = e.target.value;
              setCustomDate(val);
              if (val) setTimeframe('custom');
              else setTimeframe('all');
            }}
            className="bg-transparent text-xs font-bold outline-none cursor-pointer text-foreground"
          />
          {customDate && (
            <button
              type="button"
              onClick={() => {
                setCustomDate('');
                setTimeframe('all');
              }}
              className="rounded-md p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={language === 'ar' ? 'مسح التاريخ' : 'Clear date'}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Daily Delivered Revenue Table */}
      <section className="rounded-2xl border border-border bg-card shadow-xs overflow-hidden">
        <div className="border-b border-border p-5">
          <h2 className="font-display text-xl font-bold">
            {language === 'ar' ? 'الإيراد المسلّم يومياً' : 'Daily Delivered Revenue'}
          </h2>
        </div>

        {days.length === 0 ? (
          <div className="p-10 text-center text-xs text-muted-foreground">
            {t('noShiftsRecorded')}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right rtl:text-right ltr:text-left text-xs" dir={language === 'ar' ? 'rtl' : 'ltr'}>
              <thead className="bg-muted/50 border-b border-border text-[11px] font-bold text-muted-foreground">
                <tr>
                  <th className="px-4 py-3 sm:px-6">{language === 'ar' ? 'التاريخ' : 'Date'}</th>
                  <th className="px-4 py-3">{language === 'ar' ? 'الورديات' : 'Shifts'}</th>
                  <th className="px-4 py-3 text-center">{t('ordersCol')}</th>
                  <th className="px-4 py-3">{language === 'ar' ? 'تفصيل الدفع' : 'Payments'}</th>
                  <th className="px-4 py-3">{t('totalDeliveredRevenue')}</th>
                  <th className="px-4 py-3 text-center">{language === 'ar' ? 'طباعة' : 'Print'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {days.map((day) => (
                  <tr key={day.date} data-testid={`row-employee-day-${day.date}`} className="hover:bg-muted/35 transition-colors">
                    <td className="px-4 py-3.5 sm:px-6">
                      <p className="font-bold text-foreground tabular-nums">{day.date}</p>
                      <p className="text-[11px] text-muted-foreground">{formatDualDate(day.date, language)}</p>
                    </td>
                    <td className="px-4 py-3.5 space-y-1">
                      {day.shifts.map((shift) => (
                        <div key={shift.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="font-mono-ui rounded bg-muted px-2 py-0.5 tabular-nums">
                            {formatShiftClockTime(shift.startedAt, language)} —{' '}
                            {shift.status === 'active'
                              ? language === 'ar'
                                ? 'نشطة'
                                : 'Active'
                              : formatShiftClockTime(shift.endedAt, language)}
                          </span>
                          <span className="text-muted-foreground tabular-nums">
                            ({formatMoney(shift.deliveredRevenue ?? 0)})
                          </span>
                          {shift.status === 'active' && (
                            <button
                              type="button"
                              data-testid={`button-profile-force-end-${shift.id}`}
                              disabled={forceClosingShiftId === shift.id}
                              onClick={() => handleForceEndShift(shift.id)}
                              className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-[10px] font-bold text-destructive hover:bg-destructive/15 disabled:opacity-50"
                            >
                              {forceClosingShiftId === shift.id ? (
                                <Loader2 size={10} className="animate-spin" />
                              ) : (
                                <Square size={9} className="fill-current" />
                              )}
                              <span>{language === 'ar' ? 'إنهاء' : 'Force Close'}</span>
                            </button>
                          )}
                          {shift.notes && (
                            <span className="text-[10px] italic text-muted-foreground">· {shift.notes}</span>
                          )}
                        </div>
                      ))}
                      {day.offShiftOrdersCount > 0 && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-400">
                          {t('offShiftDeliveries')}: {day.offShiftOrdersCount} ({formatMoney(day.offShiftRevenue)})
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-center">
                      <span className="rounded-full bg-muted px-2.5 py-1 font-bold tabular-nums">
                        {day.deliveredOrdersCount}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-[11px] text-muted-foreground space-y-0.5 tabular-nums">
                      <div>
                        {language === 'ar' ? 'كاش:' : 'Cash:'} <strong className="text-foreground">{formatMoney(day.paymentBreakdown.cash)}</strong>
                      </div>
                      {day.paymentBreakdown.instapay > 0 && (
                        <div>InstaPay: <strong className="text-foreground">{formatMoney(day.paymentBreakdown.instapay)}</strong></div>
                      )}
                      {day.paymentBreakdown.vodafone_cash > 0 && (
                        <div>{language === 'ar' ? 'فودافون كاش:' : 'Vodafone:'} <strong className="text-foreground">{formatMoney(day.paymentBreakdown.vodafone_cash)}</strong></div>
                      )}
                      {day.paymentBreakdown.card > 0 && (
                        <div>{language === 'ar' ? 'بطاقة:' : 'Card:'} <strong className="text-foreground">{formatMoney(day.paymentBreakdown.card)}</strong></div>
                      )}
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="font-display text-base font-bold text-primary tabular-nums">
                        {formatMoney(day.deliveredRevenue)}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-center">
                      <button
                        type="button"
                        data-testid={`button-print-employee-day-${day.date}`}
                        onClick={() => setPrintingDay(day)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs font-bold text-foreground hover:bg-muted shadow-2xs transition-colors"
                      >
                        <Printer size={14} className="text-[hsl(38_74%_50%)]" />
                        <span>{t('printDayReport')}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {printingDay && (
        <Suspense fallback={null}>
          <PrintableEmployeeDailyReport
            employee={employee}
            day={printingDay}
            onReady={() => window.print()}
          />
        </Suspense>
      )}
    </div>
  );
}

function BuiltInSignInPage() {
  const { language } = useLanguage();
  const [, setLocation] = useLocation();
  const { signIn, isSignedIn } = useUnifiedAuth();

  // Tab: 'owner' | 'staff'
  const [activeTab, setActiveTab] = useState<'owner' | 'staff'>('owner');

  // If already signed in, redirect directly to admin
  useEffect(() => {
    if (isSignedIn) {
      setLocation('/admin');
    }
  }, [isSignedIn, setLocation]);

  // Owner state
  const [ownerUsername, setOwnerUsername] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');

  // Staff state
  const [staffSubTab, setStaffSubTab] = useState<'login' | 'register'>('login');
  const [staffUsername, setStaffUsername] = useState('');
  const [staffPassword, setStaffPassword] = useState('');

  // Register state
  const [regFullName, setRegFullName] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regSuccess, setRegSuccess] = useState(false);

  // Status
  const [error, setError] = useState('');
  const [pendingNotice, setPendingNotice] = useState(false);
  const [disabledNotice, setDisabledNotice] = useState(false);
  const [loading, setLoading] = useState(false);
  const botProtection = useFormBotProtection(true);

  const handleOwnerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerUsername.trim() || !ownerPassword) {
      setError(language === 'ar' ? 'يرجى إدخال اسم المستخدم وكلمة المرور' : 'Please enter username and password');
      return;
    }

    setLoading(true);
    setError('');
    setPendingNotice(false);
    setDisabledNotice(false);

    try {
      const result = await signIn(ownerPassword, ownerUsername.trim(), 'owner', botProtection.getPayloadFields());
      if (result.success) {
        setLocation('/admin');
        return;
      }
      botProtection.refreshProtection();
      setError(result.error || (language === 'ar' ? 'كلمة مرور المالك غير صحيحة' : 'Invalid owner password'));
    } catch {
      botProtection.refreshProtection();
      setError(language === 'ar' ? 'تعذر الاتصال بالخادم، يرجى المحاولة مرة أخرى' : 'Server connection error, please try again');
    } finally {
      setLoading(false);
    }
  };

  const handleStaffSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!staffUsername.trim() || !staffPassword) {
      setError(language === 'ar' ? 'يرجى إدخال اسم المستخدم وكلمة المرور' : 'Please enter username and password');
      return;
    }

    setLoading(true);
    setError('');
    setPendingNotice(false);
    setDisabledNotice(false);

    try {
      const result = await signIn(staffPassword, staffUsername.trim(), 'staff', botProtection.getPayloadFields());
      if (result.success) {
        setLocation('/admin');
        return;
      }
      botProtection.refreshProtection();
      if (result.pendingApproval) {
        setPendingNotice(true);
      } else if (result.accountDisabled) {
        setDisabledNotice(true);
      } else {
        setError(result.error || (language === 'ar' ? 'بيانات الموظف غير صحيحة' : 'Invalid staff credentials'));
      }
    } catch {
      botProtection.refreshProtection();
      setError(language === 'ar' ? 'تعذر الاتصال بالخادم، يرجى المحاولة مرة أخرى' : 'Server connection error, please try again');
    } finally {
      setLoading(false);
    }
  };

  const handleStaffRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regFullName.trim() || !regUsername.trim() || !regPassword) {
      setError(language === 'ar' ? 'يرجى ملء جميع الحقول المطلوبة' : 'Please fill all required fields');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/staff/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: regFullName.trim(),
          username: regUsername.trim(),
          email: regEmail.trim(),
          password: regPassword,
          ...botProtection.getPayloadFields(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setRegSuccess(true);
        setRegFullName('');
        setRegUsername('');
        setRegEmail('');
        setRegPassword('');
        botProtection.refreshProtection(true);
      } else {
        botProtection.refreshProtection();
        setError(data.error || (language === 'ar' ? 'تعذر إرسال طلب الحساب' : 'Failed to submit registration'));
      }
    } catch {
      botProtection.refreshProtection();
      setError(language === 'ar' ? 'تعذر الاتصال بالخادم' : 'Server connection failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="surface-grid flex min-h-[100dvh] items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-lg rounded-[32px] border border-border bg-card p-6 md:p-8 shadow-xl">
        <div className="text-center">
          <div className="mx-auto grid size-16 place-items-center rounded-2xl bg-[hsl(164_31%_18%/0.1)] text-primary">
            <ShieldCheck size={32} />
          </div>
          <h1 className="mt-4 font-display text-3xl font-bold">
            {language === 'ar' ? 'تسجيل دخول الإدارة والفريق' : 'Admin & Staff Portal'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {language === 'ar' ? 'اختر نوع الحساب للمتابعة إلى لوحة التحكم' : 'Select account type to enter the counter dashboard'}
          </p>
        </div>

        {/* Top 2 Tabs: Owner vs Regular Staff */}
        <div className="mt-6 grid grid-cols-2 gap-2 rounded-2xl bg-muted p-1.5">
          <button
            type="button"
            data-testid="tab-login-owner"
            onClick={() => {
              setActiveTab('owner');
              setError('');
              setPendingNotice(false);
              setDisabledNotice(false);
              botProtection.setTurnstileToken('');
            }}
            className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold transition-all ${
              activeTab === 'owner'
                ? 'bg-card text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Crown size={16} className="text-[hsl(38_74%_63%)]" />
            <span>{language === 'ar' ? '👑 مالك المحل (Owner)' : '👑 Shop Owner'}</span>
          </button>

          <button
            type="button"
            data-testid="tab-login-staff"
            onClick={() => {
              setActiveTab('staff');
              setError('');
              setPendingNotice(false);
              setDisabledNotice(false);
              botProtection.setTurnstileToken('');
            }}
            className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold transition-all ${
              activeTab === 'staff'
                ? 'bg-card text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <User size={16} className="text-primary" />
            <span>{language === 'ar' ? '👤 موظف المحل (Staff)' : '👤 Regular Staff'}</span>
          </button>
        </div>

        {/* Tab 1: Owner */}
        {activeTab === 'owner' && (
          <div className="mt-6 space-y-4">
            <div className="rounded-2xl border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.08)] p-3 text-xs leading-5 text-[hsl(34_65%_35%)]">
              {language === 'ar'
                ? '👑 حساب المالك الرئيسي لديه صلاحية قبول وتفعيل حسابات الموظفين وتغيير كلمة المرور.'
                : '👑 Shop owner account has full authority to approve staff and change passwords.'}
            </div>

            <form onSubmit={handleOwnerSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {language === 'ar' ? 'اسم المستخدم للمالك' : 'Owner Username'}
                </label>
                <input
                  type="text"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  value={ownerUsername}
                  onChange={(e) => setOwnerUsername(e.target.value)}
                  placeholder={language === 'ar' ? 'أدخل اسم المستخدم' : 'Enter username'}
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {language === 'ar' ? 'كلمة المرور' : 'Password'}
                </label>
                <input
                  type="password"
                  required
                  value={ownerPassword}
                  onChange={(e) => setOwnerPassword(e.target.value)}
                  placeholder="••••••"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <HoneypotField value={botProtection.honeypot} onChange={botProtection.setHoneypot} fieldId="hp-owner-website" />
              <TurnstileWidget
                siteKey={botProtection.turnstileSiteKey}
                language={language}
                action="login"
                resetSignal={botProtection.resetSignal}
                onVerify={botProtection.setTurnstileToken}
              />

              {error && <p className="text-xs font-semibold text-destructive">{error}</p>}

              <button
                type="submit"
                disabled={loading || !botProtection.turnstileReady}
                className="w-full rounded-xl bg-primary py-3 text-sm font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {loading ? (language === 'ar' ? 'جاري الدخول...' : 'Signing in...') : (language === 'ar' ? 'تسجيل الدخول كمالك' : 'Sign In as Owner')}
              </button>
            </form>
          </div>
        )}

        {/* Tab 2: Regular Staff */}
        {activeTab === 'staff' && (
          <div className="mt-6 space-y-4">
            {/* Staff Sub-tabs: Login vs Register */}
            <div className="flex border-b border-border text-xs font-bold">
              <button
                type="button"
                onClick={() => {
                  setStaffSubTab('login');
                  setError('');
                  setPendingNotice(false);
                  setDisabledNotice(false);
                  botProtection.setTurnstileToken('');
                }}
                className={`flex-1 pb-3 text-center border-b-2 transition-colors ${
                  staffSubTab === 'login'
                    ? 'border-primary text-primary'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {language === 'ar' ? 'تسجيل الدخول' : 'Sign In'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setStaffSubTab('register');
                  setError('');
                  setPendingNotice(false);
                  setDisabledNotice(false);
                  setRegSuccess(false);
                  botProtection.setTurnstileToken('');
                }}
                className={`flex-1 pb-3 text-center border-b-2 transition-colors ${
                  staffSubTab === 'register'
                    ? 'border-primary text-primary'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {language === 'ar' ? 'طلب حساب موظف جديد' : 'Request New Account'}
              </button>
            </div>

            {staffSubTab === 'login' && (
              <form onSubmit={handleStaffSubmit} className="space-y-4 pt-1">
                {pendingNotice && (
                  <div
                    data-testid="notice-pending-approval"
                    className="rounded-2xl border border-[hsl(38_74%_63%/0.4)] bg-[hsl(38_74%_63%/0.12)] p-4 text-xs font-medium leading-5 text-[hsl(34_65%_35%)]"
                  >
                    <p className="font-bold flex items-center gap-1.5 mb-1">
                      <span>⏳</span>
                      {language === 'ar' ? 'حسابك قيد انتظار موافقة المالك' : 'Account Pending Owner Approval'}
                    </p>
                    <p>
                      {language === 'ar'
                        ? 'تم استلام طلبك ولكن لم يقم مالك المحل بتفعيله بعد. يرجى التواصل مع مالك المحل لتفعيل حسابك.'
                        : 'Your account has been requested but not yet approved by the shop owner. Please ask the owner to approve your access.'}
                    </p>
                  </div>
                )}

                {disabledNotice && (
                  <div
                    data-testid="notice-account-disabled"
                    className="rounded-2xl border border-destructive/35 bg-destructive/10 p-4 text-xs font-medium leading-5 text-destructive"
                  >
                    <p className="font-bold flex items-center gap-1.5 mb-1">
                      <span>⛔</span>
                      {language === 'ar' ? 'تم إيقاف هذا الحساب مؤقتاً' : 'Account Disabled'}
                    </p>
                    <p>
                      {language === 'ar'
                        ? 'تم تعطيل صلاحية الدخول لهذا الحساب من قِبل مالك المحل. تواصل مع الإدارة لإعادة التفعيل.'
                        : 'Staff access for this account has been disabled by the shop owner.'}
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    {language === 'ar' ? 'اسم المستخدم أو البريد الإلكتروني' : 'Username or Email'}
                  </label>
                  <input
                    type="text"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    value={staffUsername}
                    onChange={(e) => setStaffUsername(e.target.value)}
                    placeholder={language === 'ar' ? 'مثال: ahmed' : 'e.g. ahmed'}
                    className="mt-1.5 w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    {language === 'ar' ? 'كلمة المرور' : 'Password'}
                  </label>
                  <input
                    type="password"
                    required
                    value={staffPassword}
                    onChange={(e) => setStaffPassword(e.target.value)}
                    placeholder="••••••"
                    className="mt-1.5 w-full rounded-xl border border-input bg-background px-4 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <HoneypotField value={botProtection.honeypot} onChange={botProtection.setHoneypot} fieldId="hp-staff-website" />
                <TurnstileWidget
                  siteKey={botProtection.turnstileSiteKey}
                  language={language}
                  action="login"
                  resetSignal={botProtection.resetSignal}
                  onVerify={botProtection.setTurnstileToken}
                />

                {error && <p className="text-xs font-semibold text-destructive">{error}</p>}

                <button
                  type="submit"
                  disabled={loading || !botProtection.turnstileReady}
                  className="w-full rounded-xl bg-primary py-3 text-sm font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {loading ? (language === 'ar' ? 'جاري الدخول...' : 'Signing in...') : (language === 'ar' ? 'تسجيل الدخول كموظف' : 'Sign In as Staff')}
                </button>
              </form>
            )}

            {staffSubTab === 'register' && (
              <div>
                {regSuccess ? (
                  <div className="my-4 rounded-2xl border border-[hsl(153_28%_48%/0.3)] bg-[hsl(153_28%_48%/0.1)] p-5 text-center">
                    <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-[hsl(153_28%_48%/0.2)] text-[hsl(153_38%_30%)]">
                      <Check size={24} />
                    </div>
                    <h3 className="mt-3 font-display text-lg font-bold text-[hsl(153_38%_30%)]">
                      {language === 'ar' ? 'تم إرسال طلبك بنجاح!' : 'Request Sent Successfully!'}
                    </h3>
                    <p className="mt-2 text-xs leading-5 text-muted-foreground">
                      {language === 'ar'
                        ? 'حسابك الآن قيد انتظار موافقة مالك المحل. سيتمكن المالك من تفعيل حسابك من لوحة التحكم.'
                        : 'Your account is now pending approval by the shop owner. You will be able to sign in once approved.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setRegSuccess(false);
                        setStaffSubTab('login');
                      }}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground shadow-sm hover:bg-primary/85 active:scale-95 transition-all"
                    >
                      {language === 'ar' ? 'الانتقال إلى تسجيل الدخول' : 'Go to Sign In'}
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleStaffRegister} className="space-y-3 pt-1">
                    <div className="rounded-xl bg-muted/60 p-3 text-[11px] text-muted-foreground leading-4">
                      {language === 'ar'
                        ? '💡 قم بإنشاء طلب حسابك، وسيقوم مالك المحل بقبوله ومنحك الصلاحيات المناسبة.'
                        : '💡 Submit your registration. The shop owner will approve it and grant necessary permissions.'}
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-muted-foreground">
                        {language === 'ar' ? 'الاسم بالكامل' : 'Full Name'} *
                      </label>
                      <input
                        type="text"
                        required
                        value={regFullName}
                        onChange={(e) => setRegFullName(e.target.value)}
                        placeholder={language === 'ar' ? 'مثال: أحمد مصطفى' : 'e.g. Ahmed Mostafa'}
                        className="mt-1 w-full rounded-xl border border-input bg-background px-4 py-2 text-sm outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-muted-foreground">
                        {language === 'ar' ? 'اسم المستخدم' : 'Username'} *
                      </label>
                      <input
                        type="text"
                        required
                        autoCapitalize="none"
                        autoCorrect="off"
                        value={regUsername}
                        onChange={(e) => setRegUsername(e.target.value)}
                        placeholder="ahmed"
                        className="mt-1 w-full rounded-xl border border-input bg-background px-4 py-2 text-sm outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-muted-foreground">
                        {language === 'ar' ? 'البريد الإلكتروني (اختياري)' : 'Email (optional)'}
                      </label>
                      <input
                        type="email"
                        value={regEmail}
                        onChange={(e) => setRegEmail(e.target.value)}
                        placeholder="ahmed@example.com"
                        className="mt-1 w-full rounded-xl border border-input bg-background px-4 py-2 text-sm outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-muted-foreground">
                        {language === 'ar' ? 'كلمة المرور' : 'Password'} *
                      </label>
                      <input
                        type="password"
                        required
                        value={regPassword}
                        onChange={(e) => setRegPassword(e.target.value)}
                        placeholder="••••••"
                        className="mt-1 w-full rounded-xl border border-input bg-background px-4 py-2 text-sm outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>

                    <HoneypotField value={botProtection.honeypot} onChange={botProtection.setHoneypot} fieldId="hp-register-website" />
                    <TurnstileWidget
                      siteKey={botProtection.turnstileSiteKey}
                      language={language}
                      action="register"
                      resetSignal={botProtection.resetSignal}
                      onVerify={botProtection.setTurnstileToken}
                    />

                    {error && <p className="text-xs font-semibold text-destructive">{error}</p>}

                    <button
                      type="submit"
                      disabled={loading || !botProtection.turnstileReady}
                      className="w-full rounded-xl bg-primary py-2.5 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5"
                    >
                      {loading && <Loader2 size={14} className="animate-spin" />}
                      {language === 'ar' ? 'إرسال طلب الحساب للمالك' : 'Submit Registration to Owner'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        )}

        <div className="mt-5 rounded-xl border border-border/80 bg-muted/40 px-3.5 py-2.5 text-center text-[11px] leading-relaxed text-muted-foreground">
          {language === 'ar'
            ? 'نصيحة للموظفين: اضغط على قائمة المتصفح واختر «إضافة إلى الشاشة الرئيسية» لفتح بوابة الكاشير بضغطة واحدة يومياً.'
            : 'Staff tip: Use your browser menu → "Add to Home Screen" to open the staff portal in 1 tap every shift.'}
        </div>

        <div className="mt-4 border-t border-border pt-4 text-center">
          <Link href="/" className="text-xs text-muted-foreground hover:text-foreground">
            {language === 'ar' ? '← العودة لمتجر الحلويات' : '← Back to Sweets Shop'}
          </Link>
        </div>
      </div>
    </div>
  );
}

function SignInPage() {
  if (isClerkEnabled) {
    return (
      <Suspense fallback={<PageLoader />}>
        <LazyClerkSignInView />
      </Suspense>
    );
  }
  return <BuiltInSignInPage />;
}

function SignUpPage() {
  if (isClerkEnabled) {
    return (
      <Suspense fallback={<PageLoader />}>
        <LazyClerkSignUpView />
      </Suspense>
    );
  }
  return <BuiltInSignInPage />;
}

function AdminAccessDenied() {
  const { signOut } = useUnifiedAuth();
  const { t } = useLanguage();
  return <div className="surface-grid flex min-h-[100dvh] items-center justify-center bg-background px-5 py-10"><section className="w-full max-w-lg rounded-[28px] border border-border bg-card p-8 text-center shadow-sm md:p-12"><div className="mx-auto grid size-14 place-items-center rounded-2xl bg-[hsl(3_58%_48%/0.1)] text-[hsl(3_58%_42%)]"><ShieldCheck size={25} /></div><p className="mt-6 text-xs font-bold uppercase tracking-[0.2em] text-[hsl(9_54%_63%)]">{t('staffOnly')}</p><h1 className="mt-3 font-display text-4xl">{t('teamOnly')}</h1><p className="mx-auto mt-4 max-w-sm text-sm leading-6 text-muted-foreground">{t('noStaffAccess')}</p><div className="mt-8 flex flex-wrap justify-center gap-3"><Link href="/" className="rounded-xl border border-border px-4 py-3 text-sm font-bold hover:bg-muted transition-colors">{t('viewShop')}</Link><button type="button" data-testid="button-denied-sign-out" onClick={() => signOut({ redirectUrl: basePath || '/' })} className="rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/85 active:scale-95 transition-all">{t('signOut')}</button></div></section></div>;
}

function OwnerSetupPage() {
  const { t } = useLanguage();
  const queryClient = useQueryClient();
  const claimOwner = useClaimOwnerAccess();
  return <div className="surface-grid flex min-h-[100dvh] items-center justify-center bg-background px-5 py-10">
    <section className="w-full max-w-lg rounded-[28px] border border-border bg-card p-8 text-center shadow-sm md:p-12">
      <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-[hsl(38_74%_63%/0.2)] text-[hsl(34_65%_35%)]"><ShieldCheck size={25} /></div>
      <p className="mt-6 text-xs font-bold uppercase tracking-[0.2em] text-[hsl(9_54%_63%)]">{t('staffOnly')}</p>
      <h1 className="mt-3 font-display text-4xl">{t('ownerSetupTitle')}</h1>
      <p className="mx-auto mt-4 max-w-sm text-sm leading-6 text-muted-foreground">{t('ownerSetupDescription')}</p>
      <button type="button" data-testid="button-claim-owner" onClick={() => claimOwner.mutate(undefined, { onSuccess: () => queryClient.invalidateQueries({ queryKey: getGetStaffAccessQueryKey() }) })} disabled={claimOwner.isPending} className="mt-8 inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/85 active:scale-95 transition-all disabled:opacity-50">
        {claimOwner.isPending && <Loader2 size={16} className="animate-spin" />} {t('activateOwner')}
      </button>
      {claimOwner.isError && <p className="mt-4 text-xs text-[hsl(3_58%_42%)]">{t('ownerSetupError')}</p>}
    </section>
  </div>;
}

function PermissionDenied() {
  const { t } = useLanguage();
  return <div className="mx-auto max-w-lg rounded-3xl border border-border bg-card p-10 text-center shadow-sm">
    <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-[hsl(3_58%_48%/0.1)] text-[hsl(3_58%_42%)]"><ShieldCheck size={25} /></div>
    <h1 className="mt-5 font-display text-3xl">{t('permissionDenied')}</h1>
    <p className="mt-3 text-sm leading-6 text-muted-foreground">{t('permissionDeniedDescription')}</p>
  </div>;
}

function PermissionGuard({ permission, children }: { permission: StaffPermission | StaffPermission[]; children: ReactNode }) {
  const access = useStaffAccess();
  const allowed = Array.isArray(permission)
    ? permission.some((p) => hasPermission(access, p))
    : hasPermission(access, permission);
  return allowed ? <>{children}</> : <PermissionDenied />;
}

function OwnerOnlyGuard({ children }: { children: ReactNode }) {
  const access = useStaffAccess();
  return access.role === 'owner' ? <>{children}</> : <PermissionDenied />;
}

function AdminGuard({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, clearLocalSession, signOut } = useUnifiedAuth();
  const { language, t } = useLanguage();
  const staffAccessQuery = useGetStaffAccess({
    query: {
      queryKey: getGetStaffAccessQueryKey(),
      enabled: isLoaded && Boolean(isSignedIn),
      retry: false,
      refetchOnWindowFocus: true,
      refetchInterval: 15_000,
      staleTime: 0,
    },
  });
  const errorStatus = staffAccessQuery.isError
    ? (staffAccessQuery.error as { status?: number })?.status
    : undefined;

  useEffect(() => {
    if (errorStatus === 401 && isSignedIn) {
      clearLocalSession?.();
    }
  }, [errorStatus, isSignedIn, clearLocalSession]);

  const loaderLabel = language === 'ar' ? 'جاري التحقق من صلاحية الدخول' : 'Verifying access...';
  if (!isLoaded) return <PageLoader label={loaderLabel} />;
  if (!isSignedIn) return <Redirect to={STAFF_PORTAL_PATH} />;
  if (staffAccessQuery.isLoading) return <PageLoader label={loaderLabel} />;
  if (staffAccessQuery.isError) {
    if (errorStatus === 403) return <AdminAccessDenied />;
    if (errorStatus === 401) return <PageLoader label={loaderLabel} />;
    return <QueryError retry={() => staffAccessQuery.refetch()} />;
  }
  if (isClerkEnabled && staffAccessQuery.data?.setupAvailable) return <OwnerSetupPage />;
  if (!staffAccessQuery.data?.staffAccess) return <AdminAccessDenied />;
  return (
    <StaffAccessProvider access={staffAccessQuery.data}>
      <ActiveShiftGuard
        access={staffAccessQuery.data}
        language={language}
        t={t}
        onSignOut={() => {
          void signOut({ redirectUrl: basePath || '/' });
        }}
      >
        {children}
      </ActiveShiftGuard>
    </StaffAccessProvider>
  );
}

function AdminHome() {
  const access = useStaffAccess();
  if (hasPermission(access, 'analytics')) {
    return <AdminOverview />;
  }
  if (hasPermission(access, 'orders')) {
    return <Redirect to="/admin/orders" />;
  }
  if (hasPermission(access, 'inventory')) {
    return <Redirect to="/admin/categories" />;
  }
  if (access.role === 'owner') {
    return <Redirect to="/admin/team" />;
  }
  return <PermissionDenied />;
}

function Router() {
  const [location] = useLocation();
  return (
    <ErrorBoundary resetKey={location}>
      <Switch>
        <Route path="/" component={HomePage} />
        <Route path="/track" component={TrackPage} />
        <Route path={`${STAFF_PORTAL_PATH}/register/*?`} component={SignUpPage} />
        <Route path={`${STAFF_PORTAL_PATH}/*?`} component={SignInPage} />
        <Route path="/admin"><AdminGuard><AdminShell><AdminHome /></AdminShell></AdminGuard></Route>
        <Route path="/admin/orders"><AdminGuard><AdminShell><PermissionGuard permission="orders"><OrdersPage /></PermissionGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/stock-demand"><AdminGuard><AdminShell><PermissionGuard permission={['inventory', 'orders']}><StockDemandPage /></PermissionGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/kitchen"><AdminGuard><AdminShell><PermissionGuard permission="orders"><KitchenPage /></PermissionGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/categories"><AdminGuard><AdminShell><PermissionGuard permission="inventory"><CategoriesPage /></PermissionGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/analytics"><AdminGuard><AdminShell><PermissionGuard permission="analytics"><AnalyticsPage /></PermissionGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/team/:userId"><AdminGuard><AdminShell><OwnerOnlyGuard><EmployeeRevenueProfilePage /></OwnerOnlyGuard></AdminShell></AdminGuard></Route>
        <Route path="/admin/team"><AdminGuard><AdminShell><OwnerOnlyGuard><TeamPage /></OwnerOnlyGuard></AdminShell></AdminGuard></Route>
        <Route component={NotFound} />
      </Switch>
    </ErrorBoundary>
  );
}

function UnifiedAuthProvider({ children }: { children: ReactNode }) {
  const [, setLocation] = useLocation();
  const [isSignedIn, setIsSignedIn] = useState(() => {
    try {
      const role = localStorage.getItem('local_staff_role');
      return (
        localStorage.getItem('local_admin_session') === 'true' ||
        role === 'owner' ||
        role === 'staff'
      );
    } catch {
      return false;
    }
  });

  const clearLocalSession = () => {
    try {
      localStorage.removeItem('local_admin_session');
      localStorage.removeItem('staff_token');
      localStorage.removeItem('local_staff_role');
      localStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
      sessionStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
    } catch {}
    queryClient.clear();
    setIsSignedIn(false);
  };

  const signOut = async (options?: { redirectUrl?: string }) => {
    clearLocalSession();
    try {
      await fetch('/api/staff/logout', { method: 'POST', credentials: 'include' });
    } catch {
      // ignore
    }
    setLocation(options?.redirectUrl ? stripBase(options.redirectUrl) : '/');
  };

  const signIn = async (
    password: string = '',
    username?: string,
    role: 'owner' | 'staff' = 'owner',
    botMeta?: BotProtectionPayload,
  ) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch('/api/staff/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        signal: controller.signal,
        body: JSON.stringify({ password, username, role, ...(botMeta || {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        try {
          if (role === 'owner') {
            localStorage.setItem('local_admin_session', 'true');
          } else {
            localStorage.removeItem('local_admin_session');
          }
          localStorage.setItem('local_staff_role', role);
          localStorage.removeItem('staff_token');
          sessionStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
        } catch {}
        queryClient.clear();
        setIsSignedIn(true);
        await queryClient.invalidateQueries({ queryKey: getGetStaffAccessQueryKey() });
        return { success: true };
      }
      return {
        success: false,
        error: data.error || (role === 'owner' ? 'كلمة مرور المالك غير صحيحة' : 'بيانات الدخول غير صحيحة'),
        pendingApproval: Boolean(data.pendingApproval),
        accountDisabled: Boolean(data.accountDisabled),
      };
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      return {
        success: false,
        error: isTimeout
          ? 'استغرق الاتصال بالخادم وقتاً أطول من المعتاد. يرجى إعادة المحاولة.'
          : 'تعذر الاتصال بالخادم، يرجى المحاولة مرة أخرى',
      };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const value = useMemo(
    () => ({ isLoaded: true, isSignedIn, signOut, clearLocalSession, signIn }),
    [isSignedIn],
  );

  return <UnifiedAuthContext.Provider value={value}>{children}</UnifiedAuthContext.Provider>;
}

function AppWithAuth() {
  if (isClerkEnabled) {
    return (
      <Suspense fallback={<PageLoader />}>
        <LazyClerkAppShell
          rawClerkKey={rawClerkKey}
          clerkProxyUrl={clerkProxyUrl}
          queryClient={queryClient}
        >
          <Router />
        </LazyClerkAppShell>
      </Suspense>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <UnifiedAuthProvider>
        <Router />
      </UnifiedAuthProvider>
    </QueryClientProvider>
  );
}

function App() {
  return (
    <TooltipProvider>
      <LanguageProvider>
        <WouterRouter base={basePath}>
          <AppWithAuth />
        </WouterRouter>
      </LanguageProvider>
      <Toaster />
    </TooltipProvider>
  );
}

export default App;