import { calculateBhrtQuote, quantityForUsdtAmount } from './supabase/functions/_shared/workflow-rules.mjs';
import { getPaymentMethod, rawToDecimal, validateTxHash } from './supabase/functions/_shared/payment-methods.mjs';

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
  const methodSelect = document.getElementById('paymentMethod');
  const amountMode = document.getElementById('amountMode');
  const quantityInput = document.getElementById('purchaseQuantity');
  const usdtInput = document.getElementById('purchaseUsdtAmount');
  const quantityInputLabel = document.getElementById('quantityInputLabel');
  const usdtInputLabel = document.getElementById('usdtInputLabel');
  const supabaseApi = window.supabase;
  let client = null;
  let currentOrder = null;
  let challengeToken = '';
  let turnstileWidgetId = null;

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    status.dataset.error = String(isError);
  };

  amountMode.addEventListener('change', () => {
    const byUsdt = amountMode.value === 'usdt';
    quantityInput.disabled = byUsdt;
    quantityInput.required = !byUsdt;
    usdtInput.disabled = !byUsdt;
    usdtInput.required = byUsdt;
    quantityInputLabel.hidden = byUsdt;
    usdtInputLabel.hidden = !byUsdt;
  });

  const updateCreateButton = () => {
    createButton.disabled = !config.paymentsEnabled || !methodSelect.value
      || methodSelect.selectedOptions[0]?.disabled !== false;
  };

  const displayStatus = (payload) => {
    const order = payload.order;
    const payment = payload.payments?.at(-1);
    const delivery = payload.deliveries?.at(-1);
    if (delivery?.status === 'confirmed') {
      setStatus(`Payment approved. BHRT delivery is confirmed on BNB Smart Chain${delivery.tx_hash ? ` (${delivery.tx_hash})` : ''}.`);
    } else if (delivery) {
      setStatus(`Payment approved. BHRT delivery status: ${delivery.status}.`);
    } else if (payment) {
      setStatus(`Payment status: ${payment.status}${payment.confirmations ? ` · ${payment.confirmations} confirmations` : ''}.`);
    } else {
      setStatus(`Order status: ${order.status}.`);
    }
  };

  const refreshOrderStatus = async () => {
    if (!currentOrder) return;
    const { data, error } = await client.functions.invoke('order-status', {
      body: { order_id: currentOrder.id, bhrt_receiving_wallet: currentOrder.bhrtReceivingWallet }
    });
    if (error) throw error;
    if (!data?.success) throw new Error(data?.error || 'Could not load payment status.');
    displayStatus(data);
  };

  let statusTimer = null;
  const startStatusTracking = () => {
    if (statusTimer) window.clearInterval(statusTimer);
    refreshOrderStatus().catch(() => {});
    statusTimer = window.setInterval(() => refreshOrderStatus().catch(() => {}), 12000);
    window.setTimeout(() => {
      if (statusTimer) window.clearInterval(statusTimer);
      statusTimer = null;
    }, 30 * 60 * 1000);
  };

  if (!supabaseApi || !config.supabaseUrl || !config.supabasePublishableKey) {
    createButton.disabled = true;
    setStatus('Purchase service is not configured. No payment has been submitted.', true);
  } else if (!config.paymentsEnabled) {
    createButton.disabled = true;
    methodSelect.disabled = true;
    setStatus('Purchases are paused. All payment methods are currently disabled.');
  } else if (!config.turnstileSiteKey) {
    createButton.disabled = true;
    setStatus('Purchase verification is not configured. No payment has been submitted.', true);
  } else {
    client = supabaseApi.createClient(config.supabaseUrl, config.supabasePublishableKey);

    client.functions.invoke('payment-methods', { body: {} }).then(({ data, error }) => {
      if (error || !data?.success || !Array.isArray(data.methods)) throw new Error('Payment method configuration is unavailable.');
      const enabled = new Set(data.methods.filter((method) => method.enabled).map((method) => `${method.network}:${method.asset}`));
      [...methodSelect.options].forEach((option) => {
        if (!option.value) return;
        const available = enabled.has(option.value);
        option.disabled = !available;
        option.textContent = option.textContent.replace(/ · (unavailable|available)$/, available ? ' · available' : ' · unavailable');
      });
      methodSelect.disabled = enabled.size === 0;
      methodSelect.addEventListener('change', updateCreateButton);
      updateCreateButton();
      setStatus(enabled.size ? 'Choose a payment method, enter the payment sender wallet, and enter the BSC BHRT receiving wallet.' : 'All payment methods are disabled until their configuration is approved.');
    }).catch((error) => {
      createButton.disabled = true;
      methodSelect.disabled = true;
      setStatus(error.message || 'Payment method configuration is unavailable.', true);
    });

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
    purchaseForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!purchaseForm.reportValidity()) return;
      if (!challengeToken) return setStatus('Complete the human verification before creating an order.', true);
      let expectedPricing;
      let requestedQuantity;
      const [network, asset] = methodSelect.value.split(':');
      try {
        if (amountMode.value === 'usdt') {
          const amountQuote = quantityForUsdtAmount(usdtInput.value);
          requestedQuantity = amountQuote.quantity;
          expectedPricing = amountQuote.quote;
        } else {
          requestedQuantity = quantityInput.value;
          expectedPricing = calculateBhrtQuote(requestedQuantity);
        }
        if (expectedPricing.paymentRaw <= 0n) throw new Error('USDT payment amount is below one raw unit. Increase the BHRT quantity.');
      } catch (error) {
        return setStatus(error.message || 'This quantity exceeds the per-order BHRT allocation cap.', true);
      }
      currentOrder = null;
      quotePanel.hidden = true;
      createButton.disabled = true;
      setStatus(`Creating your ${network} ${asset} order…`);
      try {
        const { data, error } = await client.functions.invoke('create-order', {
          body: {
            bhrt_receiving_wallet: document.getElementById('buyerWallet').value.trim(),
            payment_sender_wallet: document.getElementById('paymentSenderWallet').value.trim(),
            input_mode: amountMode.value,
            bhrt_quantity: requestedQuantity,
            ...(amountMode.value === 'usdt' ? { usdt_amount: usdtInput.value } : {}),
            network,
            asset,
            captcha_token: challengeToken
          }
        });
        if (error) throw error;
        if (!data?.success || !data?.order_id || !data?.quote) throw new Error(data?.error || 'The order response was incomplete.');
        if (asset === 'USDT' && String(data.quote.expected_payment_amount_raw) !== expectedPricing.paymentRaw.toString()) {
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
        currentOrder = {
          id: data.order_id,
          bhrtReceivingWallet: document.getElementById('buyerWallet').value.trim(),
          paymentSenderWallet: document.getElementById('paymentSenderWallet').value.trim(),
          network, asset, quote: data.quote,
        };
        document.getElementById('quoteOrderId').textContent = currentOrder.id;
        document.getElementById('quoteBaseQuantity').textContent = String(data.quote.base_bhrt_quantity);
        document.getElementById('quoteBonus').textContent = `${data.quote.bonus_bhrt} BHRT (${data.quote.bonus_percent}%)`;
        document.getElementById('quoteQuantity').textContent = String(data.quote.bhrt_quantity);
        const quotedMethod = data.payment_method || data.quote.payment_method || data.method_config || {};
        const decimals = Number(quotedMethod.decimals ?? data.quote.decimals);
        document.getElementById('quoteAmountLabel').textContent = `${asset} due`;
        document.getElementById('quoteAmount').textContent = `${rawToDecimal(data.quote.expected_payment_amount_raw, decimals)} ${asset}`;
        document.getElementById('quoteMethod').textContent = `${network} · ${asset}`;
        document.getElementById('quoteConfirmations').textContent = String(quotedMethod.min_confirmations ?? data.quote.min_confirmations);
        document.getElementById('quoteAddress').textContent = data.quote.receiving_address;
        document.getElementById('quoteExpiry').textContent = new Date(data.quote.quote_expires_at).toLocaleString();
        document.getElementById('paymentTxHash').value = '';
        const qrPayload = `${network} ${asset}\n${data.quote.receiving_address}\n${rawToDecimal(data.quote.expected_payment_amount_raw, decimals)} ${asset}`;
        const qr = document.getElementById('paymentQr');
        qr.src = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(qrPayload)}`;
        qr.hidden = false;
        submitButton.disabled = false;
        submitButton.textContent = 'Submit transaction for verification';
        quotePanel.hidden = false;
        setStatus(`Order created. Send the exact ${asset} amount on ${network} before the quote expires, then submit the transaction hash.`);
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
      if (!validateTxHash(currentOrder.network, txHash)) return setStatus(`Enter a valid ${currentOrder.network} transaction hash.`, true);
      if (!challengeToken) return setStatus('Complete the human verification before submitting payment.', true);
      submitButton.disabled = true;
      setStatus('Submitting the transaction for verification…');
      try {
        const { data, error } = await client.functions.invoke('submit-payment', {
          body: {
            order_id: currentOrder.id,
            bhrt_receiving_wallet: currentOrder.bhrtReceivingWallet,
            payment_sender_wallet: currentOrder.paymentSenderWallet,
            network: currentOrder.network,
            asset: currentOrder.asset,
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
        startStatusTracking();
      } catch (error) {
        setStatus(error.message || 'Could not submit the transaction. Please try again.', true);
        submitButton.disabled = false;
      }
    });

    document.getElementById('copyPaymentAddress').addEventListener('click', async () => {
      const value = document.getElementById('quoteAddress').textContent.trim();
      try {
        await navigator.clipboard.writeText(value);
        setStatus('Payment receiving address copied. Verify the network and amount before sending.');
      } catch {
        setStatus('Clipboard access failed. Select and copy the receiving address manually.', true);
      }
    });
  }
}
