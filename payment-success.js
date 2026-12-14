import { capturePaymentReturn, paymentVerificationEndpoint } from './private-payment-session.js';

const MAX_POLL_MS = 30_000;
const BACKOFF_MS = [1000, 2000, 4000, 6000, 8000];
const summaryFormatter = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });

export async function pollPaymentStatus(check, { clock, pause, onPending, budget = MAX_POLL_MS }) {
  const deadline = clock() + budget;
  let index = 0;
  while (true) {
    const remaining = deadline - clock();
    if (remaining <= 0) return { state: 'pending' };
    const status = await check(remaining);
    if (status.state !== 'pending') return status;
    onPending();
    const delay = BACKOFF_MS[Math.min(index++, BACKOFF_MS.length - 1)];
    if (deadline - clock() <= delay) return status;
    await pause(delay);
  }
}

async function checkPayment(proof, timeout) {
  const response = await fetch(paymentVerificationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(proof),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1, Math.floor(Math.min(timeout, 8000)))),
  });
  if (response.status === 404 || response.status === 403) return { state: 'unauthorised' };
  if (!response.ok) return { state: 'error' };
  const status = await response.json();
  if (status.state === 'pending' || status.state === 'unpaid') return status;
  if (status.state !== 'confirmed' || typeof status.packageName !== 'string'
      || ![5, 10, 15].includes(status.sessionCount)
      || status.supportHours !== status.sessionCount
      || status.amountCents !== status.sessionCount * 5000 || status.currency !== 'AUD') {
    return { state: 'error' };
  }
  return status;
}

function initPaymentPage(browser) {
  const root = browser.document;
  const waiting = root.querySelector('[data-payment-status]');
  const confirmed = root.querySelector('[data-payment-success]');
  const heading = root.querySelector('#payment-status-title');
  const message = root.querySelector('[data-payment-message]');
  const retry = root.querySelector('[data-payment-retry]');
  const proof = capturePaymentReturn(browser);
  let running = false;

  const copy = {
    verifying: ['Checking your payment…', 'Please wait while we verify your Private Support payment.'],
    pending: ['We’re confirming your payment', 'Verification can take a little time. You can check the status again here.'],
    unpaid: ['Payment could not be confirmed', 'This checkout no longer has a confirmed payment. Contact us if you think you were charged.'],
    error: ['We couldn’t check your payment', 'Please check your connection and try checking the status again.'],
    unauthorised: ['No checkout to verify', 'Open your Stripe return in the same browser tab, or contact us if you need help with a payment.'],
  };

  function render(status, manual = false) {
    const paid = status.state === 'confirmed';
    if (paid) {
      confirmed.querySelector('[data-payment-package]').textContent = status.packageName;
      confirmed.querySelector('[data-payment-hours]').textContent = `${status.supportHours} hours`;
      confirmed.querySelector('[data-payment-total]').textContent = `AUD ${summaryFormatter.format(status.amountCents / 100)}`;
    } else {
      const [title, detail] = copy[status.state] || copy.error;
      if (heading.textContent !== title) heading.textContent = title;
      if (message.textContent !== detail) message.textContent = detail;
    }
    waiting.hidden = paid;
    confirmed.hidden = !paid;
    retry.hidden = !manual || (status.state !== 'pending' && status.state !== 'error');
    if (paid) root.querySelector('#payment-success-title').focus();
  }

  async function verify(poll) {
    if (running || !proof) return;
    running = true;
    render({ state: 'verifying' });
    try {
      const check = (remaining) => checkPayment(proof, remaining);
      const status = poll ? await pollPaymentStatus(check, {
        clock: () => performance.now(),
        pause: (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
        onPending: () => render({ state: 'pending' }),
      }) : await check(8000);
      render(status, true);
    } catch {
      render({ state: 'error' }, true);
    } finally {
      running = false;
    }
  }

  retry.addEventListener('click', () => verify(false));
  if (proof) void verify(true);
  else render({ state: 'unauthorised' });
}

if (typeof window !== 'undefined') initPaymentPage(window);
