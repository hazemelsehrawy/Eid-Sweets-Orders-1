import { createContext, useContext } from 'react';
import type { BotProtectionPayload } from '@/components/BotProtection';

export interface SignInResult {
  success: boolean;
  error?: string;
  pendingApproval?: boolean;
  accountDisabled?: boolean;
}

export interface UnifiedAuthContextType {
  isLoaded: boolean;
  isSignedIn: boolean;
  signOut: (options?: { redirectUrl?: string }) => Promise<void>;
  clearLocalSession?: () => void;
  signIn: (
    password?: string,
    username?: string,
    role?: 'owner' | 'staff',
    botMeta?: BotProtectionPayload,
  ) => Promise<SignInResult>;
}

export const UnifiedAuthContext = createContext<UnifiedAuthContextType>({
  isLoaded: true,
  isSignedIn: false,
  signOut: async () => {},
  clearLocalSession: () => {},
  signIn: async () => ({ success: false }),
});

export const useUnifiedAuth = () => useContext(UnifiedAuthContext);
