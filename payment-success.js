import { capturePaymentReturn, markPaymentResolved, paymentVerificationEndpoint, readPaymentProof } from './private-payment-session.js';

import { issueQuestionnaireSession, openQuestionnaireSession, readQuestionnaireSession } from './private-questionnaire-session.js';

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
  const announcement = root.querySelector('[data-payment-announcement]');
  const proof = capturePaymentReturn(browser);
  const openQuestionnaire = root.querySelector('[data-open-questionnaire]');
  const questionnaireNote = root.querySelector('#payment-questionnaire-note');
  let running = false;
  let paymentConfirmed = false;
  let openingQuestionnaire = false;

  function updateQuestionnaireButton() {
    if (!openQuestionnaire) return;
    const current = proof && readPaymentProof(browser, proof.sessionId);
    const ownsPayment = Boolean(proof && current?.sessionId === proof.sessionId
      && current.ownershipCredential === proof.ownershipCredential);
    const completed = (proof && readQuestionnaireSession(browser, proof.sessionId))?.completed;
    openQuestionnaire.disabled = !paymentConfirmed || !ownsPayment || openingQuestionnaire || completed === true;
    if (completed) questionnaireNote.textContent = 'Your questionnaire has already been submitted.';
    else if (paymentConfirmed && !ownsPayment) questionnaireNote.textContent = 'Questionnaire access is unavailable in this tab.';
  }

  openQuestionnaire?.addEventListener('click', async () => {
    updateQuestionnaireButton();
    if (openQuestionnaire.disabled) return;
    const existing = readQuestionnaireSession(browser, proof.sessionId);
    openingQuestionnaire = true;
    updateQuestionnaireButton();
    questionnaireNote.textContent = 'Opening your questionnaire…';
    try {
      if (existing?.credential && existing.expiresAt > Date.now()) {
        openQuestionnaireSession(browser, proof.sessionId);
        return;
      }
      const { status } = await issueQuestionnaireSession(browser, proof);
      if (status === 200) {
        questionnaireNote.textContent = '';
        openQuestionnaireSession(browser, proof.sessionId);
      } else if (status === 429) {
        questionnaireNote.textContent = 'Too many requests. Wait a minute before trying again.';
      } else if (status === 404 || status === 403) {
        questionnaireNote.textContent = 'Questionnaire access is unavailable or has expired. Contact us if you’d like help.';
      } else {
        questionnaireNote.textContent = 'We couldn’t open the questionnaire. Try again or contact us for help.';
      }
    } catch {
      questionnaireNote.textContent = 'We couldn’t open the questionnaire. Check your connection and try again.';
    } finally {
      openingQuestionnaire = false;
      updateQuestionnaireButton();
    }
  });

  browser.addEventListener('pageshow', updateQuestionnaireButton);

  const copy = {
    verifying: ['Checking your payment…', 'Please wait while we verify your Private Support payment.'],
    pending: ['We’re confirming your payment', 'Verification can take a little time. You can check the status again here.'],
    unpaid: ['Payment could not be confirmed', 'This checkout no longer has a confirmed payment. Contact us if you think you were charged.'],
    error: ['We couldn’t check your payment', 'Please check your connection and try checking the status again.'],
    unauthorised: ['No checkout to verify', 'Open your Stripe return in the same browser tab, or contact us if you need help with a payment.'],
  };

  function render(status, manual = false) {
    const paid = status.state === 'confirmed';
    paymentConfirmed = paid;
    if (proof && (paid || status.state === 'unpaid')) markPaymentResolved(browser, proof);
    updateQuestionnaireButton();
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
    const announcementText = paid ? 'Payment successful! Your payment has been confirmed.' : `${heading.textContent} ${message.textContent}`;
    if (announcement.textContent !== announcementText) announcement.textContent = announcementText;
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
