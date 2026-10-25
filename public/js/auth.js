/**
 * Smart Drive File Manager - Frontend Authentication Module (v3 Architecture)
 * Implements non-blocking Dual-Client GIS OAuth & Re-Consent Management.
 */

const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email profile';

let standardCodeClient = null;
let reconsentCodeClient = null;

/**
 * Initializes Google Identity Services dual clients:
 * 1. Standard Client: initial login / silent consent refresh.
 * 2. Dedicated Re-Consent Client: strictly triggered via explicit user click gesture (prompt: 'consent').
 */
export function initAuth({ clientId, onLoginSuccess, onReconsentRequired, onError }) {
  if (!window.google?.accounts?.oauth2) {
    throw new Error('Google Identity Services SDK (gsi/client) is not loaded.');
  }

  // 1. Standard Client (uses existing consent or prompts only when required)
  standardCodeClient = window.google.accounts.oauth2.initCodeClient({
    client_id: clientId,
    scope: SCOPE,
    ux_mode: 'popup',
    callback: async (response) => {
      if (response.error) {
        return onError?.(response.error);
      }
      await handleAuthCode(response.code, { onLoginSuccess, onReconsentRequired, onError });
    },
  });

  // 2. Dedicated Re-consent Client (must be triggered from an explicit user click gesture)
  reconsentCodeClient = window.google.accounts.oauth2.initCodeClient({
    client_id: clientId,
    scope: SCOPE,
    ux_mode: 'popup',
    prompt: 'consent',
    callback: async (response) => {
      if (response.error) {
        return onError?.(response.error);
      }
      await handleAuthCode(response.code, { onLoginSuccess, onReconsentRequired, onError });
    },
  });
}

/**
 * Exchanges the authorization code with backend /api/auth/google
 */
async function handleAuthCode(code, { onLoginSuccess, onReconsentRequired, onError }) {
  try {
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code }),
    });

    const data = await res.json().catch(() => ({}));

    if (res.status === 409 && data.error === 'reconsent_required') {
      // Backend signals that refresh token is missing/revoked: prompt user for re-consent gesture
      return onReconsentRequired?.();
    }

    if (res.status === 403 && data.error === 'personal_accounts_only') {
      throw new Error(data.message || 'Workspace accounts not permitted. Please use a personal @gmail.com account.');
    }

    if (!res.ok) {
      throw new Error(data.message || data.error || `Authentication failed with status ${res.status}`);
    }

    onLoginSuccess?.(data.user);
  } catch (err) {
    onError?.(err.message || 'Authentication failed');
  }
}

/**
 * Standard login trigger
 */
export function login() {
  if (!standardCodeClient) {
    throw new Error('OAuth client not initialized. Ensure valid Google Client ID is configured.');
  }
  standardCodeClient.requestCode();
}

/**
 * Re-consent trigger (strictly bound to user gesture)
 */
export function reconnectDrive() {
  if (!reconsentCodeClient) {
    throw new Error('Re-consent OAuth client not initialized.');
  }
  reconsentCodeClient.requestCode();
}

/**
 * Fetches short-lived Google access token (cached or minted on-demand)
 */
export async function getAccessToken() {
  const res = await fetch('/api/auth/token', {
    method: 'POST',
    credentials: 'include',
  });

  if (res.status === 401) {
    throw new Error('AUTH_EXPIRED');
  }
  if (res.status === 409) {
    throw new Error('RECONSENT_REQUIRED');
  }
  if (!res.ok) {
    throw new Error('TOKEN_FETCH_FAILED');
  }

  const data = await res.json();
  return data.accessToken || data.access_token;
}

/**
 * Checks current user profile and role from /api/auth/me (or /api/me)
 */
export async function getProfile() {
  try {
    let res = await fetch('/api/auth/me', {
      method: 'GET',
      credentials: 'include',
    });

    if (!res.ok) {
      res = await fetch('/api/me', {
        method: 'GET',
        credentials: 'include',
      });
    }

    if (!res.ok) {
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Assigns role ('client' or 'creative') for onboarding user whose role is NULL
 */
export async function updateUserRole(role, companyName = '') {
  const res = await fetch('/api/users/role', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ role, companyName }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || 'Failed to update user role');
  }
  return data.user || data;
}

/**
 * Terminates server-side session
 */
export async function logout() {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
  });
}

/**
 * Deletes user account and revokes Google OAuth refresh token
 */
export async function deleteAccount() {
  const res = await fetch('/api/account', {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!res.ok) {
    throw new Error('Failed to delete account');
  }
  return await res.json();
}
