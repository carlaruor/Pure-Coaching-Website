'use strict';

(() => {
  const questionnaire = document.querySelector('[data-private-questionnaire]');
  if (!questionnaire) return;

  const answers = [...questionnaire.querySelectorAll('textarea')];
  const consent = questionnaire.querySelector('[name="consent"]');
  const feedback = questionnaire.querySelector('[data-questionnaire-validation]');

  function updateValidation(showFeedback = false) {
    const hasAnswer = answers.some((answer) => answer.value.trim() !== '');
    const hasLongAnswer = answers.some((answer) => answer.value.length > answer.maxLength);

    for (const [index, answer] of answers.entries()) {
      const message = answer.value.length > answer.maxLength
        ? 'Limit your answer to 2,000 characters.'
        : index === 0 && !hasAnswer
          ? 'Answer at least one question.'
          : '';
      answer.setCustomValidity(message);
    }

    if (!showFeedback) return;
    const message = hasLongAnswer
      ? 'Limit each answer to 2,000 characters.'
      : !hasAnswer
        ? 'Answer at least one question before sending details.'
        : !consent.checked
          ? 'Confirm your consent before sending details.'
          : 'Your answers and consent are ready. Sending details is currently unavailable.';
    if (feedback.textContent !== message) feedback.textContent = message;
  }

  questionnaire.addEventListener('input', () => updateValidation(true));
  updateValidation();
})();
