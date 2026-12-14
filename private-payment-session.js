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
export async function createOwnedCheckout(payload, { testerToken, browser = window } = {}) {
  if (typeof payload.ownershipNonce !== 'string' || !proofPattern.test(payload.ownershipNonce)) {
    throw new Error('Checkout ownership nonce unavailable');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (testerToken) headers['X-Private-Checkout-Token'] = testerToken;
  const response = await browser.fetch(`${project}/create-checkout-session`, {
    method: 'POST', headers, body: JSON.stringify(payload),
    cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  if (!response.ok) throw new Error('Checkout unavailable');
  const checkout = await response.json();
  const redirect = new URL(checkout.checkoutUrl);
  if (checkout.ok !== true || redirect.origin !== 'https://checkout.stripe.com'
      || redirect.username || redirect.password || redirect.pathname !== `/c/pay/${checkout.sessionId}`) {
    throw new Error('Checkout unavailable');
  }
  storePaymentProof(checkout, browser.sessionStorage);
  return redirect.href;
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
  try {
    const proof = JSON.parse(browser.sessionStorage.getItem(storageKey) || 'null');
    return proof && proof.sessionId === sessionId && validProof(sessionId, proof.ownershipCredential)
      ? { sessionId, ownershipCredential: proof.ownershipCredential } : null;
  } catch {
    return null;
  }
}
