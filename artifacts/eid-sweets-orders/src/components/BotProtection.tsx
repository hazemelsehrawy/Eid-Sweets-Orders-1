import { useCallback, useEffect, useRef, useState } from 'react';
import type { Language } from '@/locales';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          language?: string;
          action?: string;
          theme?: 'light' | 'dark' | 'auto';
          callback?: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}

export interface BotProtectionPayload {
  _hp?: string;
  _ft?: string;
  turnstileToken?: string;
}

export function getTurnstileSiteKey(): string {
  const raw =
    import.meta.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
    import.meta.env.VITE_TURNSTILE_SITE_KEY ||
    '';
  return typeof raw === 'string' ? raw.trim() : '';
}

let turnstileScriptPromise: Promise<void> | null = null;

function loadTurnstileScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (window.turnstile) return Promise.resolve();
  if (turnstileScriptPromise) return turnstileScriptPromise;

  turnstileScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]',
    );
    if (existing) {
      if (window.turnstile) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => {
          existing.remove();
          reject(new Error('Failed to load Turnstile'));
        },
        { once: true },
      );
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error('Failed to load Turnstile'));
    };
    document.head.appendChild(script);
  }).catch((err) => {
    turnstileScriptPromise = null;
    throw err;
  });

  return turnstileScriptPromise;
}

/**
 * Manages honeypot state, server-signed >=2s form timing token, and Cloudflare Turnstile token.
 */
export function useFormBotProtection(enabled: boolean = true) {
  const [formToken, setFormToken] = useState<string>('');
  const [honeypot, setHoneypot] = useState<string>('');
  const [turnstileToken, setTurnstileToken] = useState<string>('');
  const [resetSignal, setResetSignal] = useState<number>(0);
  const turnstileSiteKey = getTurnstileSiteKey();

  const fetchToken = useCallback(async () => {
    try {
      const res = await fetch('/api/security/form-token', {
        credentials: 'include',
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as { token?: string } | null;
      if (data?.token) {
        setFormToken(data.token);
      }
    } catch {
      // Non-fatal: avoids blocking render if offline
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void fetchToken();
  }, [enabled, fetchToken]);

  const refreshProtection = useCallback(
    (refreshFormToken: boolean = false) => {
      setTurnstileToken('');
      setResetSignal((c) => c + 1);
      if (refreshFormToken || !formToken) {
        void fetchToken();
      }
    },
    [fetchToken, formToken],
  );

  const resetAll = useCallback(() => {
    setHoneypot('');
    setTurnstileToken('');
    setResetSignal((c) => c + 1);
    void fetchToken();
  }, [fetchToken]);

  const getPayloadFields = useCallback((): BotProtectionPayload => {
    const fields: BotProtectionPayload = {};
    if (honeypot) fields._hp = honeypot;
    if (formToken) fields._ft = formToken;
    if (turnstileToken) fields.turnstileToken = turnstileToken;
    return fields;
  }, [honeypot, formToken, turnstileToken]);

  return {
    formToken,
    honeypot,
    setHoneypot,
    turnstileToken,
    setTurnstileToken,
    turnstileSiteKey,
    turnstileReady: !turnstileSiteKey || Boolean(turnstileToken),
    resetSignal,
    refreshProtection,
    resetAll,
    getPayloadFields,
  };
}

/**
 * CSS-hidden honeypot input (not type="hidden", tabindex="-1", autocomplete="new-password").
 * Uses a non-contact field name so browser autofill never silently populates it.
 */
export function HoneypotField({
  value,
  onChange,
  fieldId,
}: {
  value: string;
  onChange: (val: string) => void;
  fieldId?: string;
}) {
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        left: '-9999px',
        top: '-9999px',
        width: '1px',
        height: '1px',
        overflow: 'hidden',
        opacity: 0,
        pointerEvents: 'none',
      }}
    >
      <label htmlFor={fieldId || 'hp-ref-code-field'}>Ref</label>
      <input
        id={fieldId || 'hp-ref-code-field'}
        type="text"
        name="hp_ref_code"
        tabIndex={-1}
        autoComplete="new-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/**
 * Renders the Cloudflare Turnstile widget explicitly when NEXT_PUBLIC_TURNSTILE_SITE_KEY
 * is configured. Surfaces an actionable retry UI if the script fails to load or is blocked.
 */
export function TurnstileWidget({
  siteKey,
  language,
  action,
  resetSignal,
  onVerify,
  onExpire,
  className = '',
}: {
  siteKey: string;
  language: Language;
  action?: string;
  resetSignal?: number;
  onVerify: (token: string) => void;
  onExpire?: () => void;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onVerifyRef = useRef(onVerify);
  const onExpireRef = useRef(onExpire);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [retryCount, setRetryCount] = useState<number>(0);

  onVerifyRef.current = onVerify;
  onExpireRef.current = onExpire;

  useEffect(() => {
    if (!siteKey) return;
    let cancelled = false;
    setLoadError(false);

    void loadTurnstileScript()
      .then(() => {
        if (cancelled || !containerRef.current || !window.turnstile) return;
        if (widgetIdRef.current) {
          try {
            window.turnstile.remove(widgetIdRef.current);
          } catch {}
          widgetIdRef.current = null;
        }
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          language: language === 'ar' ? 'ar' : 'en',
          ...(action ? { action } : {}),
          theme: 'auto',
          callback: (token: string) => {
            setLoadError(false);
            onVerifyRef.current(token);
          },
          'expired-callback': () => {
            onVerifyRef.current('');
            onExpireRef.current?.();
          },
          'error-callback': () => {
            onVerifyRef.current('');
            setLoadError(true);
          },
        });
      })
      .catch(() => {
        if (!cancelled) {
          onVerifyRef.current('');
          setLoadError(true);
        }
      });

    return () => {
      cancelled = true;
      onVerifyRef.current('');
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {}
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, language, action, retryCount]);

  useEffect(() => {
    if (!siteKey || !resetSignal || !widgetIdRef.current || !window.turnstile) return;
    try {
      window.turnstile.reset(widgetIdRef.current);
    } catch {}
  }, [siteKey, resetSignal]);

  if (!siteKey) return null;

  return (
    <div
      className={`flex flex-col items-center gap-2 py-1 ${className}`}
      data-testid="turnstile-widget-container"
    >
      <div ref={containerRef} />
      {loadError && (
        <div
          role="alert"
          className="flex flex-col items-center gap-1.5 rounded-xl border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-center text-[11px]"
        >
          <span>
            {language === 'ar'
              ? 'تعذر تحميل التحقق الأمني. إذا كنت تستخدم مانع إعلانات يرجى السماح بالتحقق ثم المحاولة.'
              : 'Could not load security verification. Please allow Cloudflare Turnstile and retry.'}
          </span>
          <button
            type="button"
            data-testid="button-retry-turnstile"
            onClick={() => setRetryCount((c) => c + 1)}
            className="rounded-lg bg-[hsl(38_74%_63%)] px-3 py-1 text-[11px] font-bold text-[hsl(164_31%_18%)] hover:brightness-95"
          >
            {language === 'ar' ? 'إعادة التحقق' : 'Retry check'}
          </button>
        </div>
      )}
    </div>
  );
}
