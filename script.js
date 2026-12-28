import { calculateBhrtQuote, formatUsdtRaw } from './supabase/functions/_shared/workflow-rules.mjs';

const menuToggle = document.getElementById('menuToggle');
const mainNav = document.getElementById('mainNav');
if (menuToggle && mainNav) {
  menuToggle.addEventListener('click', () => {
    const open = mainNav.classList.toggle('open');
    menuToggle.setAttribute('aria-expanded', String(open));
  });
  mainNav.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => {
    mainNav.classList.remove('open');
    menuToggle.setAttribute('aria-expanded', 'false');
  }));
}

const year = document.getElementById('year');
if (year) year.textContent = new Date().getFullYear();

const toast = document.getElementById('toast');
function showToast(message) {
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2200);
}

const copyButton = document.getElementById('copyContract');
const contractAddress = document.getElementById('contractAddress');
if (copyButton && contractAddress) {
  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(contractAddress.textContent.trim());
      showToast('Contract address copied');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(contractAddress);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showToast('Address selected — copy it manually');
    }
  });
}

const purchaseForm = document.getElementById('purchaseForm');
if (purchaseForm) {
  const config = window.BHRT_CONFIG || {};
  const status = document.getElementById('purchaseStatus');
  const createButton = document.getElementById('createOrderButton');
  const submitButton = document.getElementById('submitPaymentButton');
  const quotePanel = document.getElementById('orderQuote');
  const supabaseApi = window.supabase;
  let currentOrder = null;
  let challengeToken = '';
  let turnstileWidgetId = null;

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    status.dataset.error = String(isError);
  };

  if (!supabaseApi || !config.supabaseUrl || !config.supabasePublishableKey) {
    createButton.disabled = true;
    setStatus('Purchase service is not configured. No payment has been submitted.', true);
  } else if (!config.paymentsEnabled) {
    createButton.disabled = true;
    setStatus('Purchases are paused. BSC USDT is currently disabled.');
  } else if (!config.turnstileSiteKey) {
    createButton.disabled = true;
    setStatus('Purchase verification is not configured. No payment has been submitted.', true);
  } else {
    const client = supabaseApi.createClient(config.supabaseUrl, config.supabasePublishableKey);

    const renderChallenge = () => {
      if (!window.turnstile || turnstileWidgetId !== null) return;
      turnstileWidgetId = window.turnstile.render('#turnstileWidget', {
        sitekey: config.turnstileSiteKey,
        callback: (token) => { challengeToken = token; },
        'expired-callback': () => { challengeToken = ''; },
        'error-callback': () => { challengeToken = ''; setStatus('Human verification failed. Please retry.', true); }
      });
    };
    const challengeTimer = window.setInterval(() => {
      renderChallenge();
      if (turnstileWidgetId !== null) window.clearInterval(challengeTimer);
    }, 200);
    window.setTimeout(() => window.clearInterval(challengeTimer), 15000);
    setStatus('Choose a BHRT quantity and enter the BSC wallet that will receive the tokens.');

    purchaseForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!purchaseForm.reportValidity()) return;
      if (!challengeToken) return setStatus('Complete the human verification before creating an order.', true);
      let expectedPricing;
      try {
        expectedPricing = calculateBhrtQuote(document.getElementById('purchaseQuantity').value);
        if (expectedPricing.paymentRaw <= 0n) throw new Error('USDT payment amount is below one raw unit. Increase the BHRT quantity.');
      } catch (error) {
        return setStatus(error.message || 'This quantity exceeds the per-order BHRT allocation cap.', true);
      }
      currentOrder = null;
      quotePanel.hidden = true;
      createButton.disabled = true;
      setStatus('Creating your BSC USDT order…');
      try {
        const { data, error } = await client.functions.invoke('create-order', {
          body: {
            buyer_wallet: document.getElementById('buyerWallet').value.trim(),
            bhrt_quantity: document.getElementById('purchaseQuantity').value,
            network: 'BSC',
            asset: 'USDT',
            captcha_token: challengeToken
          }
        });
        if (error) throw error;
        if (!data?.success || !data?.order_id || !data?.quote) throw new Error(data?.error || 'The order response was incomplete.');
        if (String(data.quote.expected_payment_amount_raw) !== expectedPricing.paymentRaw.toString()) {
          throw new Error('The server quote did not match the exact USDT amount. Please retry.');
        }
        const parseBhrtUnits = (value) => {
          const match = /^(\d+)(?:\.(\d{1,18}))?$/.exec(String(value));
          if (!match) throw new Error('The server returned an invalid BHRT quantity.');
          return BigInt(match[1]) * 10n ** 18n + BigInt((match[2] || '').padEnd(18, '0') || '0');
        };
        if (parseBhrtUnits(data.quote.bhrt_quantity) !== expectedPricing.totalUnits
            || parseBhrtUnits(data.quote.base_bhrt_quantity) !== expectedPricing.baseUnits
            || parseBhrtUnits(data.quote.bonus_bhrt) !== expectedPricing.bonusUnits
            || Number(data.quote.bonus_percent) !== expectedPricing.bonusPercent) {
          throw new Error('The server BHRT allocation did not match the calculated quote. Please retry.');
        }
        currentOrder = { id: data.order_id, buyerWallet: document.getElementById('buyerWallet').value.trim(), quote: data.quote };
        document.getElementById('quoteOrderId').textContent = currentOrder.id;
        document.getElementById('quoteBaseQuantity').textContent = String(data.quote.base_bhrt_quantity);
        document.getElementById('quoteBonus').textContent = `${data.quote.bonus_bhrt} BHRT (${data.quote.bonus_percent}%)`;
        document.getElementById('quoteQuantity').textContent = String(data.quote.bhrt_quantity);
        document.getElementById('quoteAmount').textContent = `${formatUsdtRaw(data.quote.expected_payment_amount_raw)} USDT`;
        document.getElementById('quoteAddress').textContent = data.quote.receiving_address;
        document.getElementById('quoteExpiry').textContent = new Date(data.quote.quote_expires_at).toLocaleString();
        document.getElementById('paymentTxHash').value = '';
        submitButton.disabled = false;
        submitButton.textContent = 'Submit transaction for verification';
        quotePanel.hidden = false;
        setStatus('Order created. Send the exact BSC USDT amount before the quote expires, then submit the transaction hash.');
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      } catch (error) {
        setStatus(error.message || 'Could not create an order. Please try again.', true);
      } finally {
        createButton.disabled = false;
      }
    });

    submitButton.addEventListener('click', async () => {
      if (!currentOrder) return setStatus('Create an order before submitting a transaction.', true);
      const txHash = document.getElementById('paymentTxHash').value.trim();
      if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) return setStatus('Enter a valid BSC transaction hash.', true);
      if (!challengeToken) return setStatus('Complete the human verification before submitting payment.', true);
      submitButton.disabled = true;
      setStatus('Submitting the transaction for verification…');
      try {
        const { data, error } = await client.functions.invoke('submit-payment', {
          body: {
            order_id: currentOrder.id,
            buyer_wallet: currentOrder.buyerWallet,
            network: 'BSC',
            asset: 'USDT',
            tx_hash: txHash,
            turnstile_token: challengeToken
          }
        });
        if (error) throw error;
        if (!data?.success) throw new Error(data?.error || 'Payment submission failed.');
        setStatus('Transaction submitted. It is pending independent blockchain verification; no BHRT has been allocated.');
        submitButton.textContent = 'Transaction submitted';
        submitButton.disabled = true;
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      } catch (error) {
        setStatus(error.message || 'Could not submit the transaction. Please try again.', true);
        submitButton.disabled = false;
      }
    });
  }
}
