/**
 * Bridges Clerk's `useAuth()` hook to the plain-function API modules.
 *
 * `getToken` is only reachable from inside a component, but `uploadAsset` and
 * `fetchStats` are not components. Rather than converting them to hooks or
 * threading a token through every call site, the app registers the getter once
 * on mount and the API layer pulls from it.
 *
 * Clerk session tokens are short-lived and `getToken()` refreshes them as
 * needed, so this must be called per request — never cached.
 */
let getToken = null;

export function setTokenGetter(fn) {
  getToken = fn;
}

export async function authHeaders() {
  if (!getToken) return {};
  try {
    const token = await getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    // An expired or revoked session should surface as a 401 from the API, not
    // as a thrown error here.
    return {};
  }
}
