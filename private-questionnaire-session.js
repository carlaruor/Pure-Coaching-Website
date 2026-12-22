import { paymentVerificationEndpoint, readPaymentProof } from './private-payment-session.js';

const endpoint = new URL('submit-private-support-questionnaire', paymentVerificationEndpoint);
const storageKey = 'pure-private-questionnaire';
const credentialPattern = /^[a-f0-9]{64}$/;

function sessionKey(sessionId) {
  return `${storageKey}:${sessionId}`;
}

export function captureQuestionnaireSessionId(browser) {
  try {
    // Keep this history entry bound to its purchase across refresh and Back.
    const sessionId = browser.history.state?.questionnaireSession || readPaymentProof(browser)?.sessionId;
    if (!sessionId || !readPaymentProof(browser, sessionId)) return null;
    browser.history.replaceState({ ...browser.history.state, questionnaireSession: sessionId }, '');
    return sessionId;
  } catch {
    return null;
  }
}

export function openQuestionnaireSession(browser, sessionId) {
  browser.history.pushState({ questionnaireSession: sessionId }, '', 'private-support-questionnaire.html');
  browser.location.reload();
}

export function readQuestionnaireSession(browser, sessionId) {
  try {
    const proof = readPaymentProof(browser, sessionId);
    if (!proof) return null;
    const storage = browser.sessionStorage;
    const scoped = JSON.parse(storage.getItem(sessionKey(proof.sessionId)) || 'null');
    const legacy = scoped ? null : JSON.parse(storage.getItem(storageKey) || 'null');
    const state = scoped || legacy;
    if (!state || state.sessionId !== proof.sessionId) return null;
    if (legacy) {
      storage.setItem(sessionKey(proof.sessionId), JSON.stringify(legacy));
      storage.removeItem(storageKey);
    }
    if (state.completed === true) return { sessionId: proof.sessionId, completed: true };
    if (!credentialPattern.test(state.credential || '') || !Number.isFinite(state.expiresAt)) return null;
    return { sessionId: proof.sessionId, credential: state.credential, expiresAt: state.expiresAt };
  } catch {
    return null;
  }
}

export function clearQuestionnaireSession(browser, sessionId) {
  if (sessionId) browser.sessionStorage.removeItem(sessionKey(sessionId));
}

export function rememberQuestionnaireCompletion(browser, sessionId) {
  browser.sessionStorage.setItem(sessionKey(sessionId), JSON.stringify({ sessionId, completed: true }));
}

async function post(browser, payload) {
  const response = await browser.fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

export async function issueQuestionnaireSession(browser, proof) {
  const { status, body } = await post(browser, { action: 'issue', ...proof });
  if (status !== 200 || body?.state !== 'issued') return { status };
  const expiresAt = Date.parse(body.expiresAt);
  if (typeof body.questionnaireCredential !== 'string'
      || !credentialPattern.test(body.questionnaireCredential) || !(expiresAt > Date.now())) {
    return { status: 502 };
  }
  const current = readPaymentProof(browser, proof.sessionId);
  if (current?.sessionId !== proof.sessionId || current.ownershipCredential !== proof.ownershipCredential) {
    return { status: 404 };
  }
  browser.sessionStorage.setItem(sessionKey(proof.sessionId), JSON.stringify({
    sessionId: proof.sessionId, credential: body.questionnaireCredential, expiresAt,
  }));
  return { status: 200 };
}

export async function submitQuestionnaire(browser, credential, answers) {
  const { status, body } = await post(browser, {
    action: 'submit', questionnaireCredential: credential, answers, consent: true,
  });
  return { status, completed: status === 200 && body?.state === 'completed' };
}
