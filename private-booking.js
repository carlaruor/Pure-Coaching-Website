import { createOwnedCheckout, isActivePaymentResolved, newCheckoutIdentity, readPaymentProof, releaseResolvedPayment } from './private-payment-session.js';

const config = globalThis.PURE_FORM_SUBMISSION_CONFIG;
const checkoutEnabled = config?.privateSupportCheckoutEnabled === true
  && typeof config.turnstileSiteKey === 'string' && config.turnstileSiteKey.length > 0
  && location.protocol === 'https:';

(() => {
  const cards = [...document.querySelectorAll('.package-card[data-package]')];
  if (!cards.length) return;
  try {
    sessionStorage.removeItem('pure-private-checkout');
  } catch {
    // A blocked storage API is handled before redirecting.
  }
  const panel = document.createElement('section');
  panel.id = 'private-booking-panel';
  panel.className = 'private-booking';
  panel.hidden = true;
  panel.inert = true;
  panel.setAttribute('aria-labelledby', 'personal-information-title');
  panel.setAttribute('aria-describedby', 'booking-description');
  panel.innerHTML = `
    <div class="private-booking__inner">
      <form class="private-booking__form" method="post">
        <p class="private-booking__package" aria-live="polite"></p>
        <fieldset class="private-booking__personal">
          <legend id="personal-information-title">Personal Information</legend>
          <p>Just a few details to get started.</p>
          <div class="private-booking__personal-grid">
            <label>First name
              <input name="firstName" type="text" autocomplete="given-name" maxlength="100" required>
            </label>
            <label>Last name
              <input name="lastName" type="text" autocomplete="family-name" maxlength="100" required>
            </label>
            <label>Email address
              <input name="email" type="email" autocomplete="email" maxlength="254" required>
            </label>
            <label>Phone number
              <input name="phone" type="tel" autocomplete="tel" inputmode="tel" maxlength="30" placeholder="0412 345 678" required>
            </label>
          </div>
        </fieldset>
        <fieldset class="private-booking__participant">
          <legend>Are the sessions for you?</legend>
          <div class="private-booking__participant-choices">
            <label class="private-booking__choice"><input name="sessionsForSelf" type="radio" value="yes" required><span>Yes</span></label>
            <label class="private-booking__choice"><input name="sessionsForSelf" type="radio" value="no" required><span>No</span></label>
          </div>
          <div class="private-booking__personal-grid" data-participant-details hidden>
            <label>Participant's first name
              <input name="participantFirstName" type="text" autocomplete="off" maxlength="100" disabled>
            </label>
            <label>Participant's last name
              <input name="participantLastName" type="text" autocomplete="off" maxlength="100" disabled>
            </label>
          </div>
        </fieldset>
        <div class="private-booking__availability">
          <h2 id="booking-title" tabindex="-1">Participant’s Preferred Availability</h2>
          <p id="booking-description">Select the days and times that work best for the participant. You can choose more than one day.</p>
        </div>
        <fieldset><legend>Preferred days</legend><div class="private-booking__days"></div></fieldset>
        <p class="private-booking__error" role="alert" id="booking-days-error"></p>
        <fieldset><legend>Preferred time of day</legend><div class="private-booking__times"></div></fieldset>
        <label class="private-booking__notes" for="booking-notes">Specific times or additional preferences
          <textarea id="booking-notes" name="notes" rows="4" maxlength="2000" placeholder="e.g. Mondays after 9 AM, Wednesdays around 2 PM..."></textarea>
        </label>
        <p class="private-booking__notice">Your selected days and times are preferences, not confirmed bookings. Our team will contact you to arrange your sessions.</p>
        <div class="private-booking__security" data-booking-turnstile hidden></div>
        <p class="private-booking__storage-error" role="alert"></p>
        <p class="private-booking__payment-note" id="private-payment-status" role="status"></p>
        <button class="button button--secondary" type="button" data-start-new-purchase hidden>Start Another Purchase</button>
        <button class="button button--primary" type="button" data-check-existing-payment hidden>Check Payment Status</button>
        <button class="button button--primary" type="submit" aria-describedby="private-payment-status" disabled>Proceed to Payment</button>
      </form>
    </div>`;
  const form = panel.querySelector('form');
  const paymentButton = form.querySelector('button[type="submit"]');
  const status = form.querySelector('#private-payment-status');
  const error = form.querySelector('.private-booking__storage-error');
  const daysError = form.querySelector('#booking-days-error');
  const paymentStatusButton = form.querySelector('[data-check-existing-payment]');
  const newPurchaseButton = form.querySelector('[data-start-new-purchase]');
  const participantDetails = form.querySelector('[data-participant-details]');
  const participantFields = [...participantDetails.querySelectorAll('input')];
  const widget = form.querySelector('[data-booking-turnstile]');
  let turnstileToken = '';
  let widgetId = null;
  let widgetLoading = false;
  let submitting = false;
  let attempt;
  let existingProof;

  function updatePaymentControls() {
    paymentButton.disabled = !checkoutEnabled || !turnstileToken || submitting || Boolean(existingProof);
    paymentStatusButton.hidden = !existingProof;
    newPurchaseButton.hidden = !checkoutEnabled || !existingProof || !isActivePaymentResolved(globalThis);
    paymentButton.hidden = Boolean(existingProof);
  }

  function refreshExistingPayment() {
    const previousProof = existingProof;
    existingProof = readPaymentProof(globalThis);
    if (previousProof && !existingProof) {
      attempt = undefined;
      turnstileToken = '';
      form.reset();
      updateParticipantFields();
      error.textContent = '';
      daysError.textContent = '';
      status.textContent = 'Enter the details for your new purchase.';
      if (checkoutEnabled && widgetId !== null) {
        widget.hidden = false;
        globalThis.turnstile.reset(widgetId);
      } else if (checkoutEnabled && panel.classList.contains('is-open')) {
        void ensureTurnstile();
      }
    }
    if (existingProof) {
      status.textContent = isActivePaymentResolved(globalThis)
        ? 'You can view your previous payment status or start another purchase.'
        : 'This tab already has a checkout. Check its payment status before continuing.';
      widget.hidden = true;
    } else if (!checkoutEnabled) {
      status.textContent = 'Online payment is currently unavailable.';
    }
    updatePaymentControls();
  }

  paymentStatusButton.addEventListener('click', () => {
    if (!existingProof) return;
    history.pushState({ paymentSession: existingProof.sessionId }, '', 'payment-success.html');
    location.reload();
  });

  newPurchaseButton.addEventListener('click', () => {
    if (newPurchaseButton.hidden || submitting || !existingProof) return;
    try {
      if (!releaseResolvedPayment(globalThis, existingProof.sessionId)) return;
      refreshExistingPayment();
      form.elements.firstName.focus();
    } catch {
      error.textContent = 'We couldn’t start another purchase in this tab. Check your existing payment status or contact us.';
    }
  });

  function updateParticipantFields() {
    const show = form.elements.sessionsForSelf.value === 'no';
    participantDetails.hidden = !show;
    for (const field of participantFields) {
      field.disabled = !show;
      field.required = show;
      if (!show) field.value = '';
    }
  }

  async function ensureTurnstile() {
    if (!checkoutEnabled || existingProof || widgetId !== null || widgetLoading) return;
    widgetLoading = true;
    widget.hidden = false;
    status.textContent = 'Loading the security check…';
    try {
      const turnstile = globalThis.turnstile || await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.addEventListener('load', () => resolve(globalThis.turnstile), { once: true });
        script.addEventListener('error', () => { script.remove(); reject(new Error('Security check unavailable')); }, { once: true });
        document.head.append(script);
      });
      widgetId = turnstile.render(widget, {
        sitekey: config.turnstileSiteKey,
        action: 'private_checkout',
        size: widget.clientWidth < 300 ? 'compact' : 'normal',
        callback(token) {
          turnstileToken = token;
          if (!submitting && !existingProof) status.textContent = 'Security check complete.';
          updatePaymentControls();
        },
        'expired-callback'() {
          turnstileToken = '';
          if (!submitting && !existingProof) status.textContent = 'Complete the security check again.';
          updatePaymentControls();
        },
        'error-callback'() {
          turnstileToken = '';
          if (!submitting && !existingProof) status.textContent = 'The security check is unavailable. Try again later or contact us.';
          updatePaymentControls();
        },
      });
    } catch {
      status.textContent = 'The security check is unavailable. Reopen the booking form to retry.';
    } finally {
      widgetLoading = false;
    }
  }

  refreshExistingPayment();
  globalThis.addEventListener('pageshow', refreshExistingPayment);
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const times = ['Morning (6 AM – 12 PM)', 'Afternoon (12 PM – 5 PM)', 'Evening (5 PM – 9 PM)', "I'm flexible"];
  function choices(values, target, type, name) {
    values.forEach((value, index) => {
      const label = document.createElement('label');
      label.className = 'private-booking__choice';
      const input = document.createElement('input');
      input.type = type;
      input.name = name;
      input.value = value;
      if (name === 'time' && index === 3) input.checked = true;
      if (name === 'days') input.setAttribute('aria-describedby', 'booking-days-error');
      const text = document.createElement('span');
      text.textContent = value;
      label.append(input, text);
      panel.querySelector(target).append(label);
    });
  }
  choices(days, '.private-booking__days', 'checkbox', 'days');
  choices(times, '.private-booking__times', 'radio', 'time');
  let activeCard;
  let activeButton;
  cards[0].parentElement.after(panel);
  let scrollTimer;
  function closePanel() {
    clearTimeout(scrollTimer);
    panel.classList.remove('is-open');
    panel.inert = true;
    panel.setAttribute('aria-hidden', 'true');
    activeCard?.classList.remove('is-selected');
    activeButton?.setAttribute('aria-expanded', 'false');
  }
  cards.forEach((card) => {
    const link = card.querySelector('a.button');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = link.className;
    button.textContent = link.textContent;
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', panel.id);
    link.replaceWith(button);
    button.addEventListener('click', () => {
      if (submitting) return;
      if (activeCard === card && panel.classList.contains('is-open')) {
        closePanel();
        return;
      }
      activeCard?.classList.remove('is-selected');
      activeButton?.setAttribute('aria-expanded', 'false');
      activeCard = card;
      activeButton = button;
      card.classList.add('is-selected');
      button.setAttribute('aria-expanded', 'true');
      panel.querySelector('.private-booking__package').textContent = `${card.querySelector('h3').textContent} — ${card.querySelector('.package-card__price').textContent.trim()}`;
      panel.hidden = false;
      panel.inert = false;
      panel.removeAttribute('aria-hidden');
      // Resolve the collapsed height before starting the expansion.
      panel.getBoundingClientRect();
      panel.classList.add('is-open');
      refreshExistingPayment();
      void ensureTurnstile();
      panel.querySelector('input[name="firstName"]').focus({ preventScroll: true });
      clearTimeout(scrollTimer);
      const reducedMotion = globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scrollTimer = setTimeout(() => {
        const bounds = panel.getBoundingClientRect();
        if (bounds.top < 90 || bounds.bottom > globalThis.innerHeight) {
          panel.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
        }
      }, reducedMotion ? 0 : 260);
    });
  });
  form.addEventListener('change', (event) => {
    if (event.target.name === 'sessionsForSelf') updateParticipantFields();
    if (event.target.name === 'days') daysError.textContent = '';
  });
  updateParticipantFields();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeCard || paymentButton.disabled || submitting || !form.reportValidity()) return;

    const data = new FormData(form);
    const selectedDays = data.getAll('days');
    if (!selectedDays.length) {
      daysError.textContent = 'Please select at least one preferred day.';
      form.querySelector('input[name="days"]').focus();
      return;
    }
    const value = (name) => String(data.get(name) || '').trim();
    const purchaserIsParticipant = value('sessionsForSelf') === 'yes';
    const booking = {
      packageKey: activeCard.dataset.package,
      purchaserIsParticipant,
      purchaser: {
        firstName: value('firstName'), lastName: value('lastName'),
        email: value('email').toLowerCase(), phone: value('phone'),
      },
      ...(!purchaserIsParticipant ? {
        participantFirstName: value('participantFirstName'),
        participantLastName: value('participantLastName'),
      } : {}),
      booking: { days: selectedDays, time: value('time'), notes: value('notes') },
    };
    if (!Object.values(booking.purchaser).every(Boolean)
        || (!purchaserIsParticipant && (!booking.participantFirstName || !booking.participantLastName))) {
      error.textContent = 'Please complete all required details.';
      return;
    }

    const fingerprint = JSON.stringify(booking);
    if (attempt?.fingerprint !== fingerprint) {
      if (attempt?.unresolved) {
        error.textContent = 'An earlier checkout may still be active. Restore its details to retry, or contact us to check its status.';
        return;
      }
      attempt = { fingerprint, identity: newCheckoutIdentity(), unresolved: false };
    }
    const previouslyUnresolved = attempt.unresolved;
    attempt.unresolved = true;
    submitting = true;
    const token = turnstileToken;
    turnstileToken = '';
    error.textContent = '';
    status.textContent = 'Preparing secure checkout…';
    form.setAttribute('aria-busy', 'true');
    updatePaymentControls();

    try {
      const url = await createOwnedCheckout({ ...booking, ...attempt.identity, turnstileToken: token }, { mode: 'live' });
      refreshExistingPayment();
      location.assign(url);
    } catch (failure) {
      const { status: httpStatus, code } = failure;
      if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 429
          || code === 'CHECKOUT_UNAVAILABLE') {
        attempt.unresolved = previouslyUnresolved;
      }
      status.textContent = '';
      if (httpStatus === 429) {
        error.textContent = 'Too many checkout requests. Wait before checking again.';
      } else if (code === 'START_NEW_CHECKOUT' || code === 'DUPLICATE_REQUEST') {
        error.textContent = 'This checkout cannot be resumed here. Contact us to check its payment status.';
      } else if (code === 'CHECKOUT_UNAVAILABLE' || httpStatus === 401 || httpStatus === 403) {
        error.textContent = 'Online payment is currently unavailable. Contact us if you need help with an existing checkout.';
      } else if (code === 'SECURITY_CHECK_FAILED' || code === 'SECURITY_CHECK_REQUIRED') {
        error.textContent = 'Complete a fresh security check and try again.';
      } else if (httpStatus === 400) {
        error.textContent = 'Check the required booking details and try again.';
      } else {
        error.textContent = 'We couldn’t confirm the checkout request. Retry with the same details or contact us to check its status.';
      }
    } finally {
      submitting = false;
      form.removeAttribute('aria-busy');
      if (!existingProof && widgetId !== null) globalThis.turnstile.reset(widgetId);
      updatePaymentControls();
    }
  });
})();
