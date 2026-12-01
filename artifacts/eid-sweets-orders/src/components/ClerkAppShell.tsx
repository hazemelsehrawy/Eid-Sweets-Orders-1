import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { ClerkProvider, SignIn, SignUp, useAuth, useClerk } from '@clerk/react';
import { publishableKeyFromHost } from '@clerk/react/internal';
import { shadcn } from '@clerk/themes';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import { STAFF_PORTAL_PATH } from '@/components/StaffPortalShareCard';
import { UnifiedAuthContext } from '@/lib/auth-context';

const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || '/'
    : path;
}

const clerkAppearance = {
  theme: shadcn,
  cssLayerName: 'clerk',
  options: {
    logoPlacement: 'inside' as const,
    logoLinkUrl: basePath || '/',
    logoImageUrl: `${typeof window !== 'undefined' ? window.location.origin : ''}${basePath}/logo.svg`,
  },
  variables: {
    colorPrimary: 'hsl(164 31% 18%)',
    colorForeground: 'hsl(164 31% 18%)',
    colorMutedForeground: 'hsl(164 14% 46%)',
    colorDanger: 'hsl(3 58% 48%)',
    colorBackground: 'hsl(40 50% 98%)',
    colorInput: 'hsl(38 44% 95%)',
    colorInputForeground: 'hsl(164 31% 18%)',
    colorNeutral: 'hsl(37 25% 84%)',
    fontFamily: 'Noto Kufi Arabic, Manrope, sans-serif',
    borderRadius: '0.85rem',
  },
  elements: {
    rootBox: 'w-full flex justify-center',
    cardBox:
      'bg-[hsl(40_50%_98%)] rounded-[28px] w-[440px] max-w-full overflow-hidden border border-[hsl(37_25%_84%)] shadow-[0_18px_45px_hsl(164_31%_18%/0.1)]',
    card: '!shadow-none !border-0 !bg-transparent !rounded-none',
    footer: '!shadow-none !border-0 !bg-transparent !rounded-none',
    headerTitle: 'font-display text-[hsl(164_31%_18%)]',
    headerSubtitle: 'text-[hsl(164_14%_46%)]',
    socialButtonsBlockButtonText: 'text-[hsl(164_31%_18%)]',
    formFieldLabel: 'font-semibold text-[hsl(164_31%_18%)]',
    footerActionLink: 'font-semibold text-[hsl(9_54%_55%)]',
    footerActionText: 'text-[hsl(164_14%_46%)]',
    dividerText: 'text-[hsl(164_14%_46%)]',
    identityPreviewEditButton: 'text-[hsl(9_54%_55%)]',
    formFieldSuccessText: 'text-[hsl(153_38%_30%)]',
    alertText: 'text-[hsl(3_58%_42%)]',
    logoBox: 'mb-4',
    logoImage: 'h-10 w-auto',
    socialButtonsBlockButton: 'border-[hsl(37_25%_84%)] bg-[hsl(40_50%_98%)]',
    formButtonPrimary: 'bg-[hsl(164_31%_18%)] text-[hsl(39_45%_94%)] hover:bg-[hsl(164_31%_25%)]',
    formFieldInput: 'border-[hsl(37_25%_84%)] bg-[hsl(38_44%_95%)] text-[hsl(164_31%_18%)]',
    footerAction: 'border-t border-[hsl(37_25%_84%)]',
    dividerLine: 'bg-[hsl(37_25%_84%)]',
    alert: 'border-[hsl(3_58%_48%/0.25)] bg-[hsl(3_58%_48%/0.06)]',
    otpCodeFieldInput: 'border-[hsl(37_25%_84%)] bg-[hsl(38_44%_95%)]',
    formFieldRow: 'gap-2',
    main: 'px-7 pb-7 pt-2',
  },
};

function ClerkBridge({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { signOut } = useClerk();
  const currentQueryClient = useQueryClient();

  const handleSignOut = async (options?: { redirectUrl?: string }) => {
    try {
      localStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
      sessionStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
    } catch {}
    currentQueryClient.clear();
    await signOut({ redirectUrl: options?.redirectUrl || basePath || '/' });
  };

  const clearLocalSession = () => {
    try {
      localStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
      sessionStorage.removeItem('eid_sweets_whatsapp_broadcast_sent');
    } catch {}
    currentQueryClient.clear();
    void signOut({ redirectUrl: `${basePath}${STAFF_PORTAL_PATH}` || STAFF_PORTAL_PATH }).catch(() => {});
  };

  const value = useMemo(
    () => ({
      isLoaded,
      isSignedIn: Boolean(isSignedIn),
      signOut: handleSignOut,
      signIn: async () => ({ success: true }),
      clearLocalSession,
    }),
    [isLoaded, isSignedIn, signOut],
  );

  return <UnifiedAuthContext.Provider value={value}>{children}</UnifiedAuthContext.Provider>;
}

function ClerkQueryClientCacheInvalidator() {
  const { addListener } = useClerk();
  const currentQueryClient = useQueryClient();
  const previousUserId = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const unsubscribe = addListener(({ user }) => {
      const userId = user?.id ?? null;
      if (previousUserId.current !== undefined && previousUserId.current !== userId) {
        currentQueryClient.clear();
      }
      previousUserId.current = userId;
    });
    return unsubscribe;
  }, [addListener, currentQueryClient]);
  return null;
}

export function ClerkSignInView() {
  return (
    <div className="surface-grid flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full">
        <SignIn
          routing="path"
          path={`${basePath}${STAFF_PORTAL_PATH}`}
          signUpUrl={`${basePath}${STAFF_PORTAL_PATH}/register`}
          fallbackRedirectUrl={`${basePath}/admin`}
        />
      </div>
    </div>
  );
}

export function ClerkSignUpView() {
  return (
    <div className="surface-grid flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full">
        <SignUp
          routing="path"
          path={`${basePath}${STAFF_PORTAL_PATH}/register`}
          signInUrl={`${basePath}${STAFF_PORTAL_PATH}`}
          fallbackRedirectUrl={`${basePath}/admin`}
        />
      </div>
    </div>
  );
}

export default function ClerkAppShell({
  rawClerkKey,
  clerkProxyUrl,
  queryClient,
  children,
}: {
  rawClerkKey: string;
  clerkProxyUrl?: string;
  queryClient: QueryClient;
  children: ReactNode;
}) {
  const [, setLocation] = useLocation();
  const clerkPubKey = publishableKeyFromHost(window.location.hostname, rawClerkKey) || rawClerkKey;

  return (
    <ClerkProvider
      publishableKey={clerkPubKey}
      proxyUrl={clerkProxyUrl}
      appearance={clerkAppearance}
      signInUrl={`${basePath}${STAFF_PORTAL_PATH}`}
      signUpUrl={`${basePath}${STAFF_PORTAL_PATH}/register`}
      localization={{
        signIn: { start: { title: 'أهلًا بعودتك', subtitle: 'سجّل الدخول لفتح المحل' } },
        signUp: { start: { title: 'انضم لفريق المحل', subtitle: 'أنشئ صلاحية المحل' } },
      }}
      routerPush={(to) => setLocation(stripBase(to))}
      routerReplace={(to) => setLocation(stripBase(to), { replace: true })}
    >
      <QueryClientProvider client={queryClient}>
        <ClerkBridge>
          <ClerkQueryClientCacheInvalidator />
          {children}
        </ClerkBridge>
      </QueryClientProvider>
    </ClerkProvider>
  );
}
