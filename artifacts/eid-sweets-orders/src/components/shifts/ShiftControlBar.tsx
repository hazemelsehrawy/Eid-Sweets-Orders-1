import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Wallet,
  X,
} from 'lucide-react';
import type { StaffAccess } from '@workspace/api-client-react';
import { formatCurrency } from '@/lib/format';
import type { CopyKey, Language } from '@/locales';

const ShiftGateContext = createContext<{
  onShiftClosedLocally?: (shift: StaffShiftSummary) => void;
} | null>(null);

export interface ShiftPaymentBreakdown {
  cash: number;
  instapay: number;
  vodafone_cash: number;
  card: number;
}

export interface StaffShiftSummary {
  id: number;
  userId: string;
  shiftDate: string;
  startedAt: string;
  endedAt: string | null;
  status: 'active' | 'closed';
  deliveredOrdersCount: number;
  deliveredRevenue: number | null;
  paymentBreakdown: ShiftPaymentBreakdown | null;
  revenueHidden?: boolean;
  notes: string | null;
  employeeName?: string;
  employeeUsername?: string;
  employeeRole?: 'owner' | 'staff';
}

export interface DailyEmployeeRevenueRow {
  date: string;
  shifts: StaffShiftSummary[];
  offShiftOrdersCount: number;
  offShiftRevenue: number;
  deliveredOrdersCount: number;
  deliveredRevenue: number;
  paymentBreakdown: ShiftPaymentBreakdown;
}

export interface EmployeeProfileUser {
  userId: string;
  fullName: string;
  username: string;
  email: string;
  role: 'owner' | 'staff';
  status: 'approved' | 'pending' | 'rejected';
  staffAccess: boolean;
  permissions: string[];
}

export interface EmployeeRevenueProfile {
  employee: EmployeeProfileUser;
  summary: {
    totalRevenue: number;
    totalOrders: number;
    totalShifts: number;
    activeShiftsCount: number;
    daysWorked: number;
    paymentBreakdown: ShiftPaymentBreakdown;
  };
  days: DailyEmployeeRevenueRow[];
}

export interface ShiftsOverviewResponse {
  todayDate: string;
  activeShifts: StaffShiftSummary[];
  closedShifts: StaffShiftSummary[];
  summary: {
    totalActiveShifts: number;
    totalClosedShifts: number;
    totalDeliveredOrders: number;
    totalDeliveredRevenue: number;
  };
}

export function getStaffAuthHeaders(): Record<string, string> {
  return {};
}

export function formatShiftClockTime(iso: string | null | undefined, language: Language = 'ar'): string {
  if (!iso) return language === 'ar' ? 'الآن' : 'Now';
  try {
    return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US', {
      timeZone: 'Africa/Cairo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso).slice(11, 16);
  }
}

function formatElapsedDuration(startedAtIso: string, nowMs: number): string {
  const startMs = new Date(startedAtIso).getTime();
  if (!Number.isFinite(startMs)) return '00:00';
  const totalMinutes = Math.max(0, Math.floor((nowMs - startMs) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

class ShiftFetchError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function startShiftRequest(): Promise<{ shift: StaffShiftSummary }> {
  const res = await fetch('/api/shifts/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getStaffAuthHeaders(),
    },
    credentials: 'include',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Failed to start shift');
  }
  return data as { shift: StaffShiftSummary };
}

export function useMyActiveShift(enabled: boolean) {
  return useQuery<{ activeShift: StaffShiftSummary | null }>({
    queryKey: ['/api/shifts/me'],
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const err = query.state.error as ShiftFetchError | null;
      if (err && (err.status === 401 || err.status === 403)) return false;
      return 15_000;
    },
    queryFn: async () => {
      const res = await fetch('/api/shifts/me', {
        headers: getStaffAuthHeaders(),
        credentials: 'include',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new ShiftFetchError(data.error || 'Failed to load active shift', res.status);
      }
      return res.json();
    },
  });
}

export function ShiftHeaderButton({
  language,
  t,
  isOwner = false,
}: {
  language: Language;
  t: (key: CopyKey) => string;
  isOwner?: boolean;
}) {
  const queryClient = useQueryClient();
  const shiftGate = useContext(ShiftGateContext);
  const shiftQuery = useMyActiveShift(true);
  const activeShift = shiftQuery.data?.activeShift ?? null;
  const canSeeShiftRevenue =
    Boolean(isOwner) &&
    Boolean(activeShift) &&
    !activeShift?.revenueHidden &&
    activeShift?.deliveredRevenue !== null &&
    activeShift?.deliveredRevenue !== undefined;
  const [modalOpen, setModalOpen] = useState(false);
  const [handoverNotes, setHandoverNotes] = useState('');
  const [closedReceipt, setClosedReceipt] = useState<StaffShiftSummary | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!activeShift) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [activeShift?.id]);

  const startMutation = useMutation({
    mutationFn: startShiftRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
    },
  });

  const endMutation = useMutation({
    mutationFn: async (notes: string) => {
      const res = await fetch('/api/shifts/end', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getStaffAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ notes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to end shift');
      }
      return data as { shift: StaffShiftSummary };
    },
    onSuccess: (data) => {
      setModalOpen(false);
      setHandoverNotes('');
      queryClient.setQueryData(['/api/shifts/me'], { activeShift: null });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['employee-revenue-profile'] });
      if (shiftGate?.onShiftClosedLocally) {
        shiftGate.onShiftClosedLocally(data.shift);
      } else {
        setClosedReceipt(data.shift);
      }
    },
  });

  useEffect(() => {
    if (!modalOpen && !closedReceipt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (modalOpen && endMutation.isPending) return;
        endMutation.reset();
        setModalOpen(false);
        setClosedReceipt(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, closedReceipt, endMutation.isPending]);

  if (shiftQuery.isLoading) {
    return null;
  }

  if (shiftQuery.isError) {
    return (
      <button
        type="button"
        data-testid="button-shift-retry"
        onClick={() => shiftQuery.refetch()}
        title={(shiftQuery.error as Error)?.message || undefined}
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-destructive/40 bg-destructive/10 px-2 py-1.5 sm:px-3 sm:py-2 text-[11px] sm:text-xs font-bold text-destructive hover:bg-destructive/15"
      >
        <span>{language === 'ar' ? 'تعذر تحميل الوردية · إعادة' : 'Shift error · Retry'}</span>
      </button>
    );
  }

  return (
    <>
      {activeShift ? (
        <button
          type="button"
          data-testid="button-active-shift"
          onClick={() => {
            endMutation.reset();
            setModalOpen(true);
          }}
          title={t('shiftHandoverTitle')}
          className="inline-flex shrink-0 items-center gap-1 sm:gap-1.5 whitespace-nowrap rounded-xl border border-emerald-600/35 bg-emerald-500/12 px-2 py-1.5 sm:px-3 sm:py-2 text-[11px] sm:text-xs font-bold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20 active:scale-95 transition-all"
        >
          <span className="size-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <span className="hidden sm:inline">{t('activeShift')}</span>
          <span className="font-mono-ui tabular-nums">
            {formatElapsedDuration(activeShift.startedAt, nowMs)}
          </span>
          <span className="hidden md:inline text-emerald-700/70 dark:text-emerald-400/70">·</span>
          <span className="hidden md:inline tabular-nums font-bold">
            {canSeeShiftRevenue
              ? formatCurrency(activeShift.deliveredRevenue!, language)
              : `${activeShift.deliveredOrdersCount} ${language === 'ar' ? 'طلب' : 'orders'}`}
          </span>
        </button>
      ) : (
        <div className="inline-flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="button-start-shift"
            disabled={startMutation.isPending}
            title={startMutation.isError ? (startMutation.error as Error).message : undefined}
            onClick={() => startMutation.mutate()}
            className={`inline-flex shrink-0 items-center gap-1 sm:gap-1.5 whitespace-nowrap rounded-xl border px-2 py-1.5 sm:px-3 sm:py-2 text-[11px] sm:text-xs font-bold active:scale-95 transition-all disabled:opacity-50 ${
              startMutation.isError
                ? 'border-destructive/50 bg-destructive/15 text-destructive hover:bg-destructive/20'
                : 'border-amber-600/35 bg-amber-500/15 text-amber-900 dark:text-amber-300 hover:bg-amber-500/25'
            }`}
          >
            {startMutation.isPending ? (
              <Loader2 size={14} className="animate-spin shrink-0" />
            ) : (
              <Play size={13} className="fill-current shrink-0" />
            )}
            <span className="hidden sm:inline">{t('startShift')}</span>
            <span className="sm:hidden">{language === 'ar' ? 'وردية' : 'Shift'}</span>
          </button>
          {startMutation.isError && (
            <span
              data-testid="text-start-shift-error"
              className="hidden md:inline max-w-[180px] truncate text-[11px] font-semibold text-destructive"
            >
              {(startMutation.error as Error).message}
            </span>
          )}
        </div>
      )}

      {/* Active Shift Summary & Handover Modal */}
      {typeof document !== 'undefined' && modalOpen && activeShift && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          dir={language === 'ar' ? 'rtl' : 'ltr'}
          onClick={(e) => {
            if (e.target === e.currentTarget && !endMutation.isPending) {
              endMutation.reset();
              setModalOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 text-foreground shadow-2xl animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between gap-3 border-b border-border pb-4">
              <div className="flex items-center gap-3">
                <div className="grid size-10 place-items-center rounded-2xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                  <Wallet size={20} />
                </div>
                <div>
                  <h2 className="font-display text-lg font-bold">{t('shiftHandoverTitle')}</h2>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {language === 'ar' ? 'بدأت الساعة' : 'Started at'}{' '}
                    {formatShiftClockTime(activeShift.startedAt, language)} ·{' '}
                    {formatElapsedDuration(activeShift.startedAt, nowMs)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={endMutation.isPending}
                aria-label={t('cancel')}
                onClick={() => {
                  endMutation.reset();
                  setModalOpen(false);
                }}
                className="rounded-xl border border-border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <X size={16} />
              </button>
            </div>

            {canSeeShiftRevenue && activeShift.paymentBreakdown ? (
              <>
                <div className="mt-4 grid grid-cols-2 gap-3">
                  <div className="rounded-2xl border border-border bg-muted/40 p-3.5">
                    <p className="text-[11px] font-bold text-muted-foreground">
                      {t('totalDeliveredRevenue')}
                    </p>
                    <p className="mt-1 font-display text-xl font-bold text-primary tabular-nums">
                      {formatCurrency(activeShift.deliveredRevenue!, language)}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-muted/40 p-3.5">
                    <p className="text-[11px] font-bold text-muted-foreground">
                      {t('deliveredOrdersCount')}
                    </p>
                    <p className="mt-1 font-display text-xl font-bold tabular-nums">
                      {activeShift.deliveredOrdersCount}
                    </p>
                  </div>
                </div>

                <div className="mt-4 rounded-2xl border border-border bg-card p-3.5 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{language === 'ar' ? 'كاش / نقداً' : 'Cash'}</span>
                    <strong className="tabular-nums">{formatCurrency(activeShift.paymentBreakdown.cash, language)}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">InstaPay</span>
                    <strong className="tabular-nums">{formatCurrency(activeShift.paymentBreakdown.instapay, language)}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{language === 'ar' ? 'فودافون كاش' : 'Vodafone Cash'}</span>
                    <strong className="tabular-nums">{formatCurrency(activeShift.paymentBreakdown.vodafone_cash, language)}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{language === 'ar' ? 'فيزا / بطاقة' : 'Card'}</span>
                    <strong className="tabular-nums">{formatCurrency(activeShift.paymentBreakdown.card, language)}</strong>
                  </div>
                </div>
              </>
            ) : (
              <div className="mt-4 space-y-2.5">
                <div className="rounded-2xl border border-border bg-muted/40 p-4 text-center">
                  <p className="text-[11px] font-bold text-muted-foreground">
                    {t('deliveredOrdersCount')}
                  </p>
                  <p className="mt-1 font-display text-2xl font-bold tabular-nums">
                    {activeShift.deliveredOrdersCount}
                  </p>
                </div>
                <p className="text-[11px] text-center text-muted-foreground">
                  {language === 'ar'
                    ? 'إجمالي الإيراد وتفاصيل التحصيل تظهر لصاحب المحل فقط.'
                    : 'Shift revenue and payment breakdown are visible to the Owner only.'}
                </p>
              </div>
            )}

            <div className="mt-4">
              <label className="block text-xs font-bold text-muted-foreground mb-1.5">
                {t('shiftHandoverNotes')}
              </label>
              <textarea
                rows={2}
                maxLength={500}
                value={handoverNotes}
                onChange={(e) => setHandoverNotes(e.target.value)}
                placeholder={language === 'ar' ? 'أي ملاحظات عن العهدة أو تسليمات اليوم...' : 'Optional handover notes...'}
                className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            {endMutation.isError && (
              <p className="mt-2 text-xs font-semibold text-destructive">
                {(endMutation.error as Error).message}
              </p>
            )}

            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                disabled={endMutation.isPending}
                onClick={() => {
                  endMutation.reset();
                  setModalOpen(false);
                }}
                className="flex-1 rounded-xl border border-border py-2.5 text-xs font-bold text-foreground hover:bg-muted"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                data-testid="button-confirm-end-shift"
                disabled={endMutation.isPending}
                onClick={() => endMutation.mutate(handoverNotes)}
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl bg-destructive py-2.5 text-xs font-bold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              >
                {endMutation.isPending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Square size={13} className="fill-current" />
                )}
                <span>{t('confirmEndShift')}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* Closed Shift Handover Confirmation Toast Modal */}
      {typeof document !== 'undefined' && closedReceipt && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          dir={language === 'ar' ? 'rtl' : 'ltr'}
          onClick={(e) => {
            if (e.target === e.currentTarget) setClosedReceipt(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto rounded-3xl border border-border bg-card p-6 text-center shadow-2xl animate-in fade-in zoom-in-95 duration-150">
            <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 size={26} />
            </div>
            <h3 className="mt-3 font-display text-xl font-bold">
              {language === 'ar' ? 'تم إنهاء الوردية وحفظ الإيراد' : 'Shift Closed & Saved'}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {language === 'ar'
                ? 'تم إرسال إجمالي الإيراد المسلّم إلى لوحة مالك المحل بنجاح.'
                : 'Your Delivered Revenue summary has been sent to the Admin dashboard.'}
            </p>
            <div className="mt-4 rounded-2xl bg-muted/60 p-4 space-y-1.5">
              <p className="text-xs text-muted-foreground">
                {t('deliveredOrdersCount')}: <strong className="text-foreground tabular-nums">{closedReceipt.deliveredOrdersCount}</strong>
              </p>
              {isOwner &&
                !closedReceipt.revenueHidden &&
                closedReceipt.deliveredRevenue !== null &&
                closedReceipt.deliveredRevenue !== undefined && (
                  <p className="font-display text-2xl font-bold text-primary tabular-nums">
                    {formatCurrency(closedReceipt.deliveredRevenue, language)}
                  </p>
                )}
            </div>
            <button
              type="button"
              onClick={() => setClosedReceipt(null)}
              className="mt-5 w-full rounded-xl bg-primary py-2.5 text-xs font-bold text-primary-foreground hover:bg-primary/90"
            >
              {language === 'ar' ? 'حسناً' : 'Done'}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

export function ShiftReminderBanner({
  canOrder,
  t,
}: {
  canOrder: boolean;
  t: (key: CopyKey) => string;
}) {
  const queryClient = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const shiftQuery = useMyActiveShift(canOrder);
  const startMutation = useMutation({
    mutationFn: startShiftRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
    },
  });

  if (!canOrder || dismissed || shiftQuery.isLoading || shiftQuery.isError || shiftQuery.data?.activeShift) {
    return null;
  }

  return (
    <div
      data-testid="banner-shift-reminder"
      className="mx-4 mt-4 lg:mx-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <Clock3 size={16} className="text-amber-700 dark:text-amber-400 shrink-0" />
        <p className="font-semibold text-amber-950 dark:text-amber-200">
          {startMutation.isError
            ? (startMutation.error as Error).message || t('shiftSoftReminder')
            : t('shiftSoftReminder')}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          disabled={startMutation.isPending}
          onClick={() => startMutation.mutate()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700 active:scale-95 transition-all disabled:opacity-50"
        >
          {startMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Play size={12} className="fill-current" />}
          <span>{t('startShift')}</span>
        </button>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={() => setDismissed(true)}
          className="rounded-lg p-1 text-amber-800/70 hover:bg-amber-500/20 hover:text-amber-950"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

export function ActiveShiftGuard({
  access,
  language,
  t,
  onSignOut,
  children,
}: {
  access: StaffAccess & { name?: string | null; username?: string | null };
  language: Language;
  t: (key: CopyKey) => string;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const isOwner = access.role === 'owner';
  const queryClient = useQueryClient();
  const shiftQuery = useMyActiveShift(!isOwner);
  const activeShift = shiftQuery.data?.activeShift ?? null;
  const [justEndedShift, setJustEndedShift] = useState<StaffShiftSummary | null>(null);
  const [forceEndedNotice, setForceEndedNotice] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hadActiveShiftRef = useRef(false);
  const closedLocallyRef = useRef(false);

  useEffect(() => {
    if (isOwner) return;
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [isOwner]);

  useEffect(() => {
    if (isOwner) return;
    if (activeShift) {
      hadActiveShiftRef.current = true;
      closedLocallyRef.current = false;
      setForceEndedNotice(false);
      setJustEndedShift(null);
      return;
    }
    if (
      !shiftQuery.isLoading &&
      !shiftQuery.isError &&
      hadActiveShiftRef.current &&
      !closedLocallyRef.current &&
      !justEndedShift
    ) {
      setForceEndedNotice(true);
    }
  }, [isOwner, activeShift, shiftQuery.isLoading, shiftQuery.isError, justEndedShift]);

  const startMutation = useMutation({
    mutationFn: startShiftRequest,
    onSuccess: (data) => {
      closedLocallyRef.current = false;
      hadActiveShiftRef.current = true;
      setForceEndedNotice(false);
      setJustEndedShift(null);
      queryClient.setQueryData(['/api/shifts/me'], { activeShift: data.shift });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/me'] });
      queryClient.invalidateQueries({ queryKey: ['/api/shifts/overview'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] });
      queryClient.invalidateQueries({ queryKey: ['/api/categories'] });
      queryClient.invalidateQueries({ queryKey: ['/api/dashboard/summary'] });
      queryClient.invalidateQueries({ queryKey: ['/api/dashboard/analytics'] });
    },
  });

  if (isOwner) {
    return <>{children}</>;
  }

  if (shiftQuery.isLoading && !activeShift && !justEndedShift) {
    return (
      <div
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        className="min-h-[100dvh] bg-background surface-grid flex items-center justify-center p-6"
      >
        <div className="flex flex-col items-center gap-3 text-center">
          <Loader2 size={32} className="animate-spin text-primary" />
          <p className="text-sm font-bold text-muted-foreground">
            {language === 'ar' ? 'جاري التحقق من حالة الوردية...' : 'Verifying active shift...'}
          </p>
        </div>
      </div>
    );
  }

  if (shiftQuery.isError && !activeShift && !justEndedShift) {
    return (
      <div
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        className="min-h-[100dvh] bg-background surface-grid flex items-center justify-center p-4"
      >
        <div
          data-testid="card-shift-gate-error"
          className="w-full max-w-md rounded-3xl border border-border bg-card p-6 text-center shadow-xl space-y-4"
        >
          <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-destructive/15 text-destructive">
            <AlertTriangle size={24} />
          </div>
          <h2 className="font-display text-xl font-bold">
            {language === 'ar' ? 'تعذر التحقق من الوردية' : 'Could Not Verify Shift Status'}
          </h2>
          <p className="text-xs text-muted-foreground">
            {(shiftQuery.error as Error)?.message ||
              (language === 'ar'
                ? 'يرجى المحاولة مرة أخرى لبدء الوردية ومتابعة العمل.'
                : 'Please retry verifying your shift before continuing.')}
          </p>
          <div className="flex items-center gap-2.5 pt-2">
            <button
              type="button"
              data-testid="button-shift-gate-retry"
              onClick={() => shiftQuery.refetch()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl bg-primary py-2.5 text-xs font-bold text-primary-foreground hover:bg-primary/90"
            >
              <RefreshCw size={14} />
              <span>{language === 'ar' ? 'إعادة المحاولة' : 'Retry'}</span>
            </button>
            <button
              type="button"
              onClick={onSignOut}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-border px-4 py-2.5 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <LogOut size={14} />
              <span>{t('signOut')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (justEndedShift && !activeShift) {
    return (
      <div
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        className="min-h-[100dvh] bg-background surface-grid flex items-center justify-center p-4"
      >
        <div
          data-testid="card-shift-handover-summary"
          className="w-full max-w-md rounded-3xl border border-border bg-card p-6 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-150"
        >
          <div className="text-center space-y-2">
            <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 size={28} />
            </div>
            <h1 className="font-display text-2xl font-bold text-foreground">
              {language === 'ar' ? 'تم إنهاء الوردية وحفظ الإيراد' : 'Shift Closed & Saved'}
            </h1>
            <p className="text-xs text-muted-foreground">
              {language === 'ar'
                ? 'تم تسليم ملخص ورديتك إلى لوحة مالك المحل بنجاح.'
                : 'Your shift handover summary has been saved to the shop owner dashboard.'}
            </p>
            <p className="text-[11px] font-semibold text-muted-foreground tabular-nums">
              {formatShiftClockTime(justEndedShift.startedAt, language)} —{' '}
              {formatShiftClockTime(justEndedShift.endedAt, language)}
            </p>
          </div>

          <div className="rounded-2xl border border-border bg-muted/40 p-4 text-center space-y-1">
            <p className="text-[11px] font-bold text-muted-foreground">
              {t('deliveredOrdersCount')}
            </p>
            <p className="font-display text-2xl font-bold tabular-nums">
              {justEndedShift.deliveredOrdersCount}
            </p>
            <p className="text-[11px] text-muted-foreground pt-1">
              {language === 'ar'
                ? 'تفاصيل الإيراد والتحصيل متاحة لصاحب المحل فقط.'
                : 'Shift revenue and payment details are recorded for the Owner only.'}
            </p>
          </div>

          {justEndedShift.notes && (
            <div className="rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              <strong className="text-foreground">{t('shiftHandoverNotes')}:</strong> {justEndedShift.notes}
            </div>
          )}

          {startMutation.isError && (
            <p className="text-xs font-semibold text-destructive text-center">
              {(startMutation.error as Error).message}
            </p>
          )}

          <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
            <button
              type="button"
              data-testid="button-start-new-shift-after-close"
              disabled={startMutation.isPending}
              onClick={() => startMutation.mutate()}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-primary py-3 text-xs font-bold text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-50"
            >
              {startMutation.isPending ? <Loader2 size={15} className="animate-spin" /> : <Play size={14} className="fill-current" />}
              <span>{language === 'ar' ? 'بدء وردية جديدة' : 'Start New Shift'}</span>
            </button>
            <button
              type="button"
              data-testid="button-sign-out-after-close"
              onClick={onSignOut}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-border px-4 py-3 text-xs font-bold text-destructive hover:bg-destructive/10"
            >
              <LogOut size={14} />
              <span>{t('signOut')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!activeShift) {
    const cairoTime = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US', {
      timeZone: 'Africa/Cairo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(nowMs));
    const cairoDate = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US', {
      timeZone: 'Africa/Cairo',
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    }).format(new Date(nowMs));

    return (
      <div
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        data-testid="screen-shift-required-lock"
        className="min-h-[100dvh] bg-background surface-grid flex items-center justify-center p-4"
      >
        <div className="w-full max-w-md rounded-3xl border border-border bg-card p-7 shadow-2xl space-y-6 animate-in fade-in zoom-in-95 duration-150">
          <div className="text-center space-y-2.5">
            <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-amber-500/15 text-amber-700 dark:text-amber-400">
              <Clock3 size={28} />
            </div>
            <p className="text-xs font-bold uppercase tracking-wider text-[hsl(9_54%_63%)]">
              {access.name || access.username || (language === 'ar' ? 'موظف المحل' : 'Store Staff')}
            </p>
            <h1 className="font-display text-2xl sm:text-3xl font-bold text-foreground">
              {language === 'ar' ? 'يجب بدء الوردية أولاً' : 'Start Your Shift First'}
            </h1>
            <p className="text-xs leading-6 text-muted-foreground">
              {language === 'ar'
                ? 'لا يمكنك عرض الطلبات أو استخدام الكاشير أو تعديل الأصناف إلا بعد تفعيل ورديتك النشطة.'
                : 'You must start an active shift before accessing orders, POS counter, kitchen batches, or inventory.'}
            </p>
          </div>

          {forceEndedNotice && (
            <div
              data-testid="banner-shift-force-ended"
              className="rounded-2xl border border-amber-500/40 bg-amber-500/12 px-4 py-3 text-xs font-semibold text-amber-950 dark:text-amber-200 flex items-start gap-2.5"
            >
              <ShieldAlert size={16} className="shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" />
              <span>
                {language === 'ar'
                  ? 'تم إنهاء ورديتك من قبل الإدارة — يرجى بدء وردية جديدة للمتابعة.'
                  : 'Your shift was ended by management — please start a new shift to continue.'}
              </span>
            </div>
          )}

          <div className="rounded-2xl border border-border bg-muted/40 p-4 flex items-center justify-between text-xs">
            <span className="font-semibold text-muted-foreground">{cairoDate}</span>
            <strong className="font-mono-ui text-base text-foreground tabular-nums">{cairoTime}</strong>
          </div>

          {startMutation.isError && (
            <p className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive text-center">
              {(startMutation.error as Error).message}
            </p>
          )}

          <div className="space-y-2.5">
            <button
              type="button"
              data-testid="button-lock-start-shift"
              disabled={startMutation.isPending}
              onClick={() => startMutation.mutate()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary py-3.5 text-sm font-bold text-primary-foreground shadow-md hover:bg-primary/90 active:scale-[0.99] transition-all disabled:opacity-50"
            >
              {startMutation.isPending ? (
                <Loader2 size={18} className="animate-spin" />
              ) : (
                <Play size={16} className="fill-current" />
              )}
              <span>{language === 'ar' ? 'بدء الوردية الآن' : 'Start Shift Now'}</span>
            </button>

            <button
              type="button"
              data-testid="button-lock-sign-out"
              onClick={onSignOut}
              className="w-full inline-flex items-center justify-center gap-2 rounded-2xl border border-border py-2.5 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-destructive transition-colors"
            >
              <LogOut size={14} />
              <span>{t('signOut')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ShiftGateContext.Provider
      value={{
        onShiftClosedLocally: (closedShift) => {
          closedLocallyRef.current = true;
          setForceEndedNotice(false);
          setJustEndedShift(closedShift);
        },
      }}
    >
      {children}
    </ShiftGateContext.Provider>
  );
}
