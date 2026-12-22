const project = 'https://ovsedudlfslldvhmswjy.supabase.co/functions/v1';
export const paymentVerificationEndpoint = `${project}/verify-private-support-payment`;

const storageKey = 'pure-private-payment-proof';
const sessionPattern = /^cs_(?:test|live)_[A-Za-z0-9]{1,247}$/;
const proofPattern = /^[a-f0-9]{64}$/;

export function newCheckoutIdentity() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    clientRequestId: crypto.randomUUID(),
    ownershipNonce: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''),
  };
}

function validProof(sessionId, ownershipCredential) {
  return typeof sessionId === 'string' && sessionPattern.test(sessionId)
    && typeof ownershipCredential === 'string' && proofPattern.test(ownershipCredential);
}

function readStoredProof(storage, key) {
  const proof = JSON.parse(storage.getItem(key) || 'null');
  return proof && validProof(proof.sessionId, proof.ownershipCredential) ? proof : null;
}

function archivedProofKey(sessionId) {
  return `${storageKey}:${sessionId}`;
}

export function storePaymentProof({ sessionId, ownershipCredential }, storage) {
  if (!validProof(sessionId, ownershipCredential)) throw new Error('Checkout proof unavailable');
  const active = readStoredProof(storage, storageKey);
  if (active && active.sessionId !== sessionId) throw new Error('An existing checkout needs review');
  storage.setItem(storageKey, JSON.stringify({ sessionId, ownershipCredential }));
}

export function markPaymentResolved(browser, proof) {
  try {
    const storage = browser.sessionStorage;
    const active = readStoredProof(storage, storageKey);
    if (active?.sessionId === proof.sessionId && active.ownershipCredential === proof.ownershipCredential) {
      storage.setItem(storageKey, JSON.stringify({ ...active, resolved: true }));
    }
  } catch {
    // If storage is unavailable, keep checkout blocked rather than assume it resolved.
  }
}

export function isActivePaymentResolved(browser) {
  try {
    return readStoredProof(browser.sessionStorage, storageKey)?.resolved === true;
  } catch {
    return false;
  }
}

export function releaseResolvedPayment(browser, sessionId) {
  const storage = browser.sessionStorage;
  const active = readStoredProof(storage, storageKey);
  if (active?.sessionId !== sessionId || active.resolved !== true) return false;
  // Keep the proof available to the previous return page on refresh and Back.
  storage.setItem(archivedProofKey(sessionId), JSON.stringify(active));
  storage.removeItem(storageKey);
  return true;
}

// The checkout caller keeps the same identity and booking data when retrying.
// Public booking remains disabled. A controlled checkout client can use this
// module to persist the proof before redirecting in the current tab.
/**
 * @param {Record<string, unknown>} payload
 * @param {{testerToken?: string, mode?: 'test' | 'live', browser?: Window & typeof globalThis}} [options]
 */
export async function createOwnedCheckout(payload, { testerToken, mode, browser = window } = {}) {
  if (typeof payload.ownershipNonce !== 'string' || !proofPattern.test(payload.ownershipNonce)) {
    throw new Error('Checkout ownership nonce unavailable');
  }
  if (readStoredProof(browser.sessionStorage, storageKey)) {
    throw new Error('An existing checkout needs review');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (testerToken) headers['X-Private-Checkout-Token'] = testerToken;
  const response = await browser.fetch(`${project}/create-checkout-session`, {
    method: 'POST', headers, body: JSON.stringify(payload),
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  const checkout = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error('Checkout unavailable'), {
      status: response.status,
      code: typeof checkout?.code === 'string' ? checkout.code : null,
    });
  }
  if (checkout?.ok !== true || typeof checkout.checkoutUrl !== 'string'
      || !validProof(checkout.sessionId, checkout.ownershipCredential)) throw new Error('Checkout unavailable');
  const redirect = new URL(checkout.checkoutUrl);
  const validPath = redirect.pathname === `/c/pay/${checkout.sessionId}`
    || redirect.pathname === `/g/pay/${checkout.sessionId}`;
  if (redirect.origin !== 'https://checkout.stripe.com' || redirect.username || redirect.password
      || !validPath || (mode && !checkout.sessionId.startsWith(`cs_${mode}_`))) {
    throw new Error('Checkout unavailable');
  }
  storePaymentProof(checkout, browser.sessionStorage);
  return redirect.href;
}

export function readPaymentProof(browser, sessionId) {
  try {
    const storage = browser.sessionStorage;
    const active = readStoredProof(storage, storageKey);
    const proof = sessionId && active?.sessionId !== sessionId
      ? readStoredProof(storage, archivedProofKey(sessionId)) : active;
    return proof && (!sessionId || proof.sessionId === sessionId)
      ? { sessionId: proof.sessionId, ownershipCredential: proof.ownershipCredential } : null;
  } catch {
    return null;
  }
}

export function capturePaymentReturn(browser) {
  const url = new URL(browser.location.href);
  const returning = url.searchParams.has('session_id');
  const incoming = url.searchParams.getAll('session_id');
  const sessionId = returning ? incoming.length === 1 && incoming[0] : browser.history.state?.paymentSession;
  // Strip the query before storage access, which can fail in restricted browsers.
  if (returning) {
    url.searchParams.delete('session_id');
    const state = typeof sessionId === 'string' && sessionPattern.test(sessionId)
      ? { paymentSession: sessionId } : {};
    browser.history.replaceState(state, '', url.pathname + url.search + url.hash);
  }
  return typeof sessionId === 'string' && sessionPattern.test(sessionId)
    ? readPaymentProof(browser, sessionId) : null;
}
