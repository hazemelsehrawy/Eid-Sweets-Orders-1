import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Code2, MessageCircle, Phone, X } from 'lucide-react';
import type { Language } from '@/locales';
import {
  DEVELOPERS,
  getDeveloperTelHref,
  getDeveloperWhatsAppHref,
} from '@/lib/developers';

export function DevelopersModal({
  open,
  language,
  onClose,
}: {
  open: boolean;
  language: Language;
  onClose: () => void;
}) {
  const isAr = language === 'ar';
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm animate-in fade-in duration-150"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="developers-modal-title"
        dir={isAr ? 'rtl' : 'ltr'}
        className="w-full max-w-xl overflow-hidden rounded-3xl border border-border bg-card shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-border/70 bg-primary/5 px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-sm ring-2 ring-amber-400/35">
              <Code2 size={20} />
            </div>
            <div>
              <h2
                id="developers-modal-title"
                className="font-display text-lg font-bold text-foreground sm:text-xl"
              >
                {isAr ? 'فريق التطوير' : 'Development Team'}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
                {isAr
                  ? 'تم تصميم وتطوير موقع حلويات فتوح بعناية'
                  : 'Crafted with care for Fatouh Sweets'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق' : 'Close'}
            className="rounded-xl p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X size={18} />
          </button>
        </div>

        <div className="grid gap-4 p-6 sm:grid-cols-2">
          {DEVELOPERS.map((dev) => {
            const displayName = isAr ? dev.nameAr : dev.nameEn;
            const displayRole = isAr ? dev.roleAr : dev.roleEn;
            return (
              <div
                key={dev.id}
                className="flex flex-col justify-between rounded-2xl border border-border bg-background/60 p-4 shadow-sm transition-colors hover:border-primary/40"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary font-display text-base font-bold text-primary-foreground ring-2 ring-amber-400/40">
                    {dev.initials}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate font-display text-base font-bold text-foreground">
                      {displayName}
                    </p>
                    <p className="truncate text-xs font-medium text-primary">
                      {displayRole}
                    </p>
                    <p
                      dir="ltr"
                      className="mt-0.5 inline-block text-xs tabular-nums text-muted-foreground"
                    >
                      {dev.phoneDisplay}
                    </p>
                  </div>
                </div>

                <div className="mt-4 flex items-center gap-2">
                  <a
                    href={getDeveloperWhatsAppHref(dev, language)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
                  >
                    <MessageCircle size={14} />
                    <span>{isAr ? 'واتساب' : 'WhatsApp'}</span>
                  </a>
                  <a
                    href={getDeveloperTelHref(dev)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
                  >
                    <Phone size={14} />
                    <span>{isAr ? 'اتصال' : 'Call'}</span>
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function StorefrontDeveloperCredit({
  language,
  variant = 'footer',
  className = '',
}: {
  language: Language;
  variant?: 'footer' | 'header';
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const isAr = language === 'ar';

  return (
    <>
      {variant === 'header' ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          title={isAr ? 'فريق التطوير' : 'Developers'}
          aria-label={isAr ? 'فريق التطوير' : 'Developers'}
          data-testid="button-developers-header"
          className={`inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] gap-1 rounded-xl text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:px-3 sm:py-2 sm:text-sm ${className}`}
        >
          <Code2 size={15} className="shrink-0" />
          <span className="hidden sm:inline">
            {isAr ? 'المطورون' : 'Developers'}
          </span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={`inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card/70 px-3 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary ${className}`}
        >
          <Code2 size={12} className="text-primary" />
          <span>
            {isAr ? 'تطوير وتصميم فريق العمل' : 'Designed & Developed by the Team'}
          </span>
        </button>
      )}
      <DevelopersModal
        open={open}
        language={language}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
