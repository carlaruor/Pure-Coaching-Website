import {
  captureQuestionnaireSessionId,
  clearQuestionnaireSession,
  readQuestionnaireSession,
  rememberQuestionnaireCompletion,
  submitQuestionnaire,
} from './private-questionnaire-session.js';

const questionnaire = document.querySelector('[data-private-questionnaire]');
const header = document.querySelector('[data-questionnaire-header]');
const access = document.querySelector('[data-questionnaire-access]');
const accessMessage = document.querySelector('[data-questionnaire-access-message]');
const success = document.querySelector('[data-questionnaire-success]');
const announcement = document.querySelector('[data-questionnaire-announcement]');
const answers = [...questionnaire.querySelectorAll('textarea')];
const consent = questionnaire.querySelector('[name="consent"]');
const feedback = questionnaire.querySelector('[data-questionnaire-validation]');
const statusMessage = questionnaire.querySelector('[data-questionnaire-status]');
const send = questionnaire.querySelector('[data-questionnaire-submit]');
const skip = questionnaire.querySelector('[data-questionnaire-skip]');

const sessionId = captureQuestionnaireSessionId(globalThis);
let session;
let pendingAnswers;
let submitting = false;
let generation = 0;

function showStatus(message = '') {
  statusMessage.hidden = !message;
  statusMessage.textContent = message;
}

function updateValidation(showFeedback = false) {
  const hasAnswer = answers.some((answer) => answer.value.trim() !== '');
  const hasLongAnswer = answers.some((answer) => answer.value.length > answer.maxLength);
  for (const [index, answer] of answers.entries()) {
    answer.setCustomValidity(answer.value.length > answer.maxLength
      ? 'Limit your answer to 2,000 characters.'
      : index === 0 && !hasAnswer ? 'Answer at least one question.' : '');
    answer.readOnly = submitting || Boolean(pendingAnswers);
  }
  consent.disabled = submitting || Boolean(pendingAnswers);
  send.disabled = submitting || !session?.credential || (!pendingAnswers && (!hasAnswer || hasLongAnswer || !consent.checked));
  if (submitting) skip.setAttribute('aria-disabled', 'true');
  else skip.removeAttribute('aria-disabled');
  send.textContent = submitting ? 'Sending…' : pendingAnswers ? 'Retry sending details' : 'Send Details';
  if (!showFeedback) return;
  const message = hasLongAnswer
    ? 'Limit each answer to 2,000 characters.'
    : !hasAnswer ? 'Answer at least one question before sending details.'
    : !consent.checked ? 'Confirm your consent before sending details.' : '';
  if (feedback.textContent !== message) feedback.textContent = message;
}

function forgetCredential() {
  try {
    clearQuestionnaireSession(globalThis, sessionId);
  } catch {
    // The endpoint still enforces the credential expiry and completion state.
  }
}

function clearAnswers() {
  pendingAnswers = undefined;
  for (const answer of answers) answer.value = '';
  consent.checked = false;
  feedback.textContent = '';
}

function showAccess(message) {
  clearAnswers();
  questionnaire.hidden = true;
  success.hidden = true;
  header.hidden = false;
  access.hidden = false;
  accessMessage.textContent = message;
}

function showSuccess() {
  clearAnswers();
  questionnaire.hidden = true;
  access.hidden = true;
  header.hidden = true;
  success.hidden = false;
  announcement.textContent = 'Thank you for sharing! Your questionnaire has been successfully submitted.';
}

function restoreSession() {
  session = sessionId ? readQuestionnaireSession(globalThis, sessionId) : null;
  if (session?.completed) {
    showSuccess();
  } else if (!session) {
    showAccess('Open the questionnaire from your payment confirmation in the same tab.');
  } else if (session.expiresAt <= Date.now()) {
    forgetCredential();
    session = null;
    showAccess('Questionnaire access has expired. Return to your payment confirmation or contact us for help.');
  } else {
    questionnaire.hidden = false;
    access.hidden = true;
    success.hidden = true;
    header.hidden = false;
    showStatus();
    updateValidation();
  }
}

questionnaire.addEventListener('input', () => updateValidation(true));
skip.addEventListener('click', (event) => {
  if (submitting) {
    event.preventDefault();
    return;
  }
  forgetCredential();
  clearAnswers();
});
send.addEventListener('click', async () => {
  if (send.disabled || submitting || !session?.credential) return;
  if (session.expiresAt <= Date.now()) {
    restoreSession();
    return;
  }
  const current = sessionId ? readQuestionnaireSession(globalThis, sessionId) : null;
  if (current?.credential !== session.credential) {
    restoreSession();
    return;
  }

  const currentGeneration = generation;
  pendingAnswers ||= Object.fromEntries(answers.map((answer) => [answer.name, answer.value.trim()]));
  submitting = true;
  questionnaire.setAttribute('aria-busy', 'true');
  showStatus('Sending your questionnaire…');
  updateValidation();

  try {
    const result = await submitQuestionnaire(globalThis, session.credential, pendingAnswers);
    if (generation !== currentGeneration) return;
    if (result.completed) {
      const sessionId = session.sessionId;
      forgetCredential();
      try {
        rememberQuestionnaireCompletion(globalThis, sessionId);
      } catch {
        // The current page can still display the server-confirmed result.
      }
      session = { sessionId, completed: true };
      showSuccess();
    } else if ([403, 404, 409].includes(result.status)) {
      forgetCredential();
      session = null;
      showAccess(result.status === 409
        ? 'A questionnaire has already been submitted for this purchase. Contact us if you need to make changes.'
        : 'Questionnaire access is unavailable or expired. Return to your payment confirmation or contact us for help.');
    } else if (result.status === 400) {
      pendingAnswers = undefined;
      showStatus('Check your answers and consent, then try again.');
    } else if (result.status === 429) {
      showStatus('Too many requests. Wait a minute, then retry the same answers.');
    } else {
      showStatus('We couldn’t confirm whether your details were saved. Retry the same answers or contact us for help.');
    }
  } catch {
    if (generation === currentGeneration) {
      showStatus('We couldn’t confirm whether your details were saved. Check your connection and retry the same answers.');
    }
  } finally {
    if (generation === currentGeneration) {
      submitting = false;
      questionnaire.removeAttribute('aria-busy');
      updateValidation();
    }
  }
});

globalThis.addEventListener('pagehide', () => {
  generation++;
  submitting = false;
  questionnaire.removeAttribute('aria-busy');
  clearAnswers();
});

globalThis.addEventListener('pageshow', (event) => {
  if (event.persisted) restoreSession();
});

restoreSession();
