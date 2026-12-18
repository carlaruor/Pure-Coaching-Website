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

export function storePaymentProof({ sessionId, ownershipCredential }, storage) {
  if (!validProof(sessionId, ownershipCredential)) throw new Error('Checkout proof unavailable');
  storage.setItem(storageKey, JSON.stringify({ sessionId, ownershipCredential }));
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

export function readPaymentProof(browser) {
  try {
    const proof = JSON.parse(browser.sessionStorage.getItem(storageKey) || 'null');
    return proof && validProof(proof.sessionId, proof.ownershipCredential)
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
  const proof = readPaymentProof(browser);
  return proof?.sessionId === sessionId ? proof : null;
}
