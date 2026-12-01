import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Check, Clock3, Loader2, ShieldCheck } from 'lucide-react';
import type { Language } from '@/locales';

interface GuestOrderLimitsResponse {
  maxOrdersPerHourPerIp: number;
  maxOrdersPerDayPerIp: number;
  updatedAt: string | null;
}

const GUEST_ORDER_LIMIT_QUERY_KEY = ['/api/staff/guest-order-limits'] as const;
const QUICK_LIMIT_PRESETS = [2, 4, 6, 10] as const;

export function GuestOrderLimitSettingsCard({ language }: { language: Language }) {
  const queryClient = useQueryClient();
  const [limitInput, setLimitInput] = useState('4');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const limitsQuery = useQuery<GuestOrderLimitsResponse>({
    queryKey: GUEST_ORDER_LIMIT_QUERY_KEY,
    queryFn: async () => {
      const res = await fetch('/api/staff/guest-order-limits', { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load guest order limits');
      }
      return data as GuestOrderLimitsResponse;
    },
  });

  useEffect(() => {
    if (limitsQuery.data?.maxOrdersPerHourPerIp !== undefined) {
      setLimitInput(String(limitsQuery.data.maxOrdersPerHourPerIp));
    }
  }, [limitsQuery.data?.maxOrdersPerHourPerIp]);

  const saveMutation = useMutation({
    mutationFn: async (maxOrdersPerHourPerIp: number) => {
      const res = await fetch('/api/staff/guest-order-limits', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ maxOrdersPerHourPerIp }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to update guest order limit');
      }
      return data as GuestOrderLimitsResponse & { success: boolean };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(GUEST_ORDER_LIMIT_QUERY_KEY, {
        maxOrdersPerHourPerIp: updated.maxOrdersPerHourPerIp,
        maxOrdersPerDayPerIp: updated.maxOrdersPerDayPerIp,
        updatedAt: updated.updatedAt,
      });
      setFeedback({
        type: 'success',
        text:
          language === 'ar'
            ? `تم حفظ الحد الأقصى: ${updated.maxOrdersPerHourPerIp} طلبات في الساعة (و ${updated.maxOrdersPerDayPerIp} يومياً) لكل عنوان IP.`
            : `Saved: max ${updated.maxOrdersPerHourPerIp} orders/hour (${updated.maxOrdersPerDayPerIp}/day) per IP.`,
      });
    },
    onError: (err: Error) => {
      setFeedback({ type: 'error', text: err.message });
    },
  });

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (saveMutation.isPending) return;
    setFeedback(null);
    const parsed = Number(limitInput.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
      setFeedback({
        type: 'error',
        text:
          language === 'ar'
            ? 'يرجى إدخال رقم صحيح بين 1 و 50.'
            : 'Please enter a whole number between 1 and 50.',
      });
      return;
    }
    saveMutation.mutate(parsed);
  };

  const currentHourly = limitsQuery.data?.maxOrdersPerHourPerIp ?? 4;
  const currentDaily = limitsQuery.data?.maxOrdersPerDayPerIp ?? Math.max(8, currentHourly * 2);

  return (
    <section
      data-testid="card-guest-order-limits-settings"
      className="rounded-2xl border border-border bg-card p-5 md:p-6 shadow-sm space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-primary/12 text-primary">
            <Clock3 size={20} />
          </div>
          <div>
            <h2 className="font-display text-lg sm:text-xl font-bold text-foreground">
              {language === 'ar'
                ? 'حماية المتجر من إغراق الطلبات الوهمية'
                : 'Guest Order Anti-Flood Rate Limit'}
            </h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {language === 'ar'
                ? 'تحديد الحد الأقصى للطلبات المسموح بإرسالها من نفس جهاز/شبكة العميل (IP) في الساعة الواحدة. طلبات الكاشير والموظفين مستثناة تماماً.'
                : 'Limit how many online orders a single customer IP can submit per hour. Staff & POS cashier orders are always exempt.'}
            </p>
          </div>
        </div>

        <span
          data-testid="badge-guest-order-limits"
          className="shrink-0 rounded-full bg-primary/10 px-3 py-1 text-xs font-bold text-primary tabular-nums"
        >
          {limitsQuery.isLoading
            ? language === 'ar'
              ? 'جاري التحميل...'
              : 'Loading...'
            : language === 'ar'
            ? `${currentHourly} / ساعة · ${currentDaily} / يوم`
            : `${currentHourly}/hr · ${currentDaily}/day`}
        </span>
      </div>

      <form onSubmit={handleSave} className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full sm:w-56">
            <label
              htmlFor="input-guest-hourly-limit"
              className="block text-xs font-bold text-muted-foreground mb-1"
            >
              {language === 'ar'
                ? 'الحد الأقصى للطلبات / ساعة / IP'
                : 'Max Guest Orders / Hour / IP'}
            </label>
            <input
              id="input-guest-hourly-limit"
              type="number"
              min={1}
              max={50}
              step={1}
              required
              data-testid="input-guest-hourly-limit"
              value={limitInput}
              onChange={(e) => setLimitInput(e.target.value)}
              className="w-full rounded-xl border border-input bg-background px-3.5 py-2 text-sm font-mono-ui tabular-nums outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {QUICK_LIMIT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setLimitInput(String(preset));
                  setFeedback(null);
                }}
                className={`rounded-xl border px-3 py-2 text-xs font-bold tabular-nums transition-colors ${
                  Number(limitInput) === preset
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                {preset} / {language === 'ar' ? 'ساعة' : 'hr'}
              </button>
            ))}
          </div>

          <button
            type="submit"
            data-testid="button-save-guest-order-limits"
            disabled={saveMutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-50"
          >
            {saveMutation.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <ShieldCheck size={14} />
            )}
            <span>{language === 'ar' ? 'حفظ الحد' : 'Save Limit'}</span>
          </button>
        </div>

        <p className="text-[11px] text-muted-foreground">
          {language === 'ar'
            ? `الحد اليومي (24 ساعة) يُحسب تلقائياً (${Math.max(8, (Number(limitInput) || currentHourly) * 2)} طلبات/يوم على الأقل) لحماية الطلبات دون تعطيل زحام العيد.`
            : `Daily 24h cap scales automatically (at least ${Math.max(8, (Number(limitInput) || currentHourly) * 2)} orders/day) to stay safe during Eid rush.`}
        </p>
      </form>

      {feedback && (
        <div
          className={`rounded-xl border p-3 text-xs font-semibold flex items-center gap-2 ${
            feedback.type === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
              : 'border-destructive/30 bg-destructive/10 text-destructive'
          }`}
        >
          {feedback.type === 'success' ? <Check size={14} /> : <AlertCircle size={14} />}
          <span>{feedback.text}</span>
        </div>
      )}
    </section>
  );
}
