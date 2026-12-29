import { calculateBhrtQuote, formatUsdtRaw, quantityForUsdtAmount } from './supabase/functions/_shared/workflow-rules.mjs';
import { rawToDecimal, validateBhrtReceivingWallet, validatePaymentSenderWallet, validateTxHash } from './supabase/functions/_shared/payment-methods.mjs';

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

function formatBhrtUnits(units) {
  const whole = (units / 10n ** 18n).toString();
  const fraction = (units % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function parseBhrtUnits(value) {
  const match = /^(\d+)(?:\.(\d{1,18}))?$/.exec(String(value));
  if (!match) throw new Error('The server returned an invalid BHRT quantity.');
  return BigInt(match[1]) * 10n ** 18n + BigInt((match[2] || '').padEnd(18, '0') || '0');
}

function buildPaymentUri(network, asset, address, amountDecimal) {
  switch (`${network}:${asset}`) {
    case 'BITCOIN:BTC':
      return `bitcoin:${address}?amount=${amountDecimal}`;
    case 'ETHEREUM:ETH':
      return `ethereum:${address}`;
    case 'TRON:TRX':
    case 'TRON:USDT':
      return address;
    case 'BSC:BNB':
    case 'BSC:USDT':
    default:
      return address;
  }
}

async function extractFunctionError(error) {
  if (!error) return 'Request failed. Please try again.';
  try {
    if (error.context && typeof error.context.json === 'function') {
      const payload = await error.context.json();
      if (payload?.error) return String(payload.error);
    }
  } catch { /* fall back to error.message */ }
  return error.message || 'Request failed. Please try again.';
}

const SENDER_PLACEHOLDERS = Object.freeze({
  BSC: '0x… (your BSC wallet sending payment)',
  ETHEREUM: '0x… (your Ethereum wallet sending ETH)',
  TRON: 'T… (your TRON wallet sending payment)',
  BITCOIN: 'bc1… / 1… / 3… (your Bitcoin sending address)',
});

const purchaseForm = document.getElementById('purchaseForm');
if (purchaseForm) {
  const config = window.BHRT_CONFIG || {};
  const status = document.getElementById('purchaseStatus');
  const createButton = document.getElementById('createOrderButton');
  const submitButton = document.getElementById('submitPaymentButton');
  const refreshStatusButton = document.getElementById('refreshStatusButton');
  const quotePanel = document.getElementById('orderQuote');
  const methodSelect = document.getElementById('paymentMethod');
  const amountMode = document.getElementById('amountMode');
  const quantityInput = document.getElementById('purchaseQuantity');
  const usdtInput = document.getElementById('purchaseUsdtAmount');
  const quantityInputLabel = document.getElementById('quantityInputLabel');
  const usdtInputLabel = document.getElementById('usdtInputLabel');
  const senderWalletInput = document.getElementById('paymentSenderWallet');
  const senderWalletLabel = document.getElementById('senderWalletLabel');
  const statusCard = document.getElementById('paymentStatusCard');
  const statusBadge = document.getElementById('statusBadge');
  const statusConfirmations = document.getElementById('statusConfirmations');
  const statusReceivedRaw = document.getElementById('statusReceivedRaw');
  const statusNote = document.getElementById('statusNote');
  const statusDeliveryRow = document.getElementById('statusDeliveryRow');
  const statusDeliveryTx = document.getElementById('statusDeliveryTx');
  const quoteCountdown = document.getElementById('quoteCountdown');
  const supabaseApi = window.supabase;
  let client = null;
  let currentOrder = null;
  let challengeToken = '';
  let turnstileWidgetId = null;
  let expiryTimer = null;
  let statusTimer = null;
  let statusStopTimer = null;

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    status.dataset.error = String(isError);
  };

  const updatePreview = () => {
    const baseEl = document.getElementById('previewBaseQuantity');
    const subEl = document.getElementById('previewUsdtSubtotal');
    const bonusEl = document.getElementById('previewBonus');
    const totalEl = document.getElementById('previewTotalQuantity');
    try {
      const byUsdt = amountMode.value === 'usdt';
      const rawValue = (byUsdt ? usdtInput.value : quantityInput.value).trim();
      if (!rawValue) {
        baseEl.textContent = '—';
        subEl.textContent = '—';
        bonusEl.textContent = '—';
        totalEl.textContent = '—';
        return;
      }
      const quote = byUsdt
        ? quantityForUsdtAmount(rawValue).quote
        : calculateBhrtQuote(rawValue);
      baseEl.textContent = `${formatBhrtUnits(quote.baseUnits)} BHRT`;
      subEl.textContent = `${formatUsdtRaw(quote.subtotalRaw)} USDT`;
      bonusEl.textContent = `${formatBhrtUnits(quote.bonusUnits)} BHRT (${quote.bonusPercent}%)`;
      totalEl.textContent = `${formatBhrtUnits(quote.totalUnits)} BHRT`;
    } catch (error) {
      baseEl.textContent = '—';
      subEl.textContent = '—';
      bonusEl.textContent = error?.message || 'Check amount format';
      totalEl.textContent = '—';
    }
  };

  const updateMethodUi = () => {
    if (!methodSelect.value) {
      createButton.textContent = 'Create presale order';
      senderWalletLabel.textContent = 'Payment sender wallet';
      senderWalletInput.placeholder = 'Wallet sending the selected asset';
      return;
    }
    const [network, asset] = methodSelect.value.split(':');
    createButton.textContent = `Create ${network} ${asset} order`;
    senderWalletLabel.textContent = `Payment sender wallet (${network})`;
    senderWalletInput.placeholder = SENDER_PLACEHOLDERS[network] || 'Wallet sending the selected asset';
  };

  amountMode.addEventListener('change', () => {
    const byUsdt = amountMode.value === 'usdt';
    quantityInput.disabled = byUsdt;
    quantityInput.required = !byUsdt;
    usdtInput.disabled = !byUsdt;
    usdtInput.required = byUsdt;
    quantityInputLabel.hidden = byUsdt;
    usdtInputLabel.hidden = !byUsdt;
    updatePreview();
  });
  quantityInput.addEventListener('input', updatePreview);
  usdtInput.addEventListener('input', updatePreview);
  updatePreview();

  const updateCreateButton = () => {
    createButton.disabled = !config.paymentsEnabled || !methodSelect.value
      || methodSelect.selectedOptions[0]?.disabled !== false;
  };

  const startExpiryCountdown = (expiresAtIso) => {
    if (expiryTimer) window.clearInterval(expiryTimer);
    const expiresMs = Date.parse(expiresAtIso);
    const tick = () => {
      const remainingMs = expiresMs - Date.now();
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        quoteCountdown.textContent = 'EXPIRED — do not send funds';
        quoteCountdown.dataset.expired = 'true';
        if (currentOrder && !currentOrder.submitted) {
          submitButton.disabled = true;
        }
        if (expiryTimer) window.clearInterval(expiryTimer);
        expiryTimer = null;
        return;
      }
      const totalSeconds = Math.floor(remainingMs / 1000);
      const mins = Math.floor(totalSeconds / 60);
      const secs = String(totalSeconds % 60).padStart(2, '0');
      quoteCountdown.textContent = `(${mins}:${secs} left)`;
      quoteCountdown.dataset.expired = 'false';
    };
    tick();
    expiryTimer = window.setInterval(tick, 1000);
  };

  const displayStatus = (payload) => {
    const order = payload.order;
    const payment = payload.payments?.at(-1);
    const delivery = payload.deliveries?.at(-1);
    const requiredConfs = order?.min_confirmations ?? currentOrder?.quote?.min_confirmations ?? '?';
    const currentStatus = delivery?.status === 'confirmed'
      ? 'delivered'
      : (delivery?.status || payment?.status || order?.status || 'pending_payment');

    statusCard.hidden = false;
    statusBadge.textContent = currentStatus;
    statusBadge.dataset.status = currentStatus;
    statusConfirmations.textContent = payment
      ? `${payment.confirmations ?? 0} / ${requiredConfs}`
      : `0 / ${requiredConfs}`;
    statusReceivedRaw.textContent = payment && payment.received_amount_raw && payment.received_amount_raw !== '0'
      ? `${payment.received_amount_raw} (expected ${payment.expected_amount_raw})`
      : '—';
    statusNote.textContent = payment?.verification_note || 'Waiting for payment submission and independent verification.';
    if (delivery?.tx_hash) {
      statusDeliveryRow.hidden = false;
      statusDeliveryTx.textContent = delivery.tx_hash;
    } else {
      statusDeliveryRow.hidden = true;
      statusDeliveryTx.textContent = '';
    }

    if (delivery?.status === 'confirmed') {
      setStatus(`Payment approved. BHRT delivery is confirmed on BNB Smart Chain${delivery.tx_hash ? ` (${delivery.tx_hash})` : ''}.`);
    } else if (delivery?.status === 'failed') {
      setStatus('BHRT delivery attempt failed on BSC and will be reviewed and retried by the team.', true);
    } else if (delivery) {
      setStatus(`Payment approved. BHRT delivery status on BNB Smart Chain: ${delivery.status}.`);
    } else if (payment?.status === 'verified') {
      setStatus(`Payment independently verified (${payment.confirmations} confirmations). Awaiting final admin approval for BHRT delivery.`);
    } else if (payment?.status === 'underpaid') {
      setStatus('Payment is underpaid compared to the quoted raw amount. Automatic allocation is blocked; manual admin review is required.', true);
    } else if (payment?.status === 'overpaid') {
      setStatus('Payment is overpaid compared to the quoted raw amount. Automatic allocation is blocked; manual admin review is required.', true);
    } else if (payment?.status === 'rejected') {
      setStatus(`Payment was rejected: ${payment.verification_note || 'On-chain verification failed.'}`, true);
    } else if (payment) {
      setStatus(`Pending independent ${payment.network} ${payment.asset} verification · ${payment.confirmations ?? 0}/${requiredConfs} confirmations.`);
    } else {
      setStatus(`Order status: ${order?.status || 'pending_payment'}.`);
    }
  };

  const refreshOrderStatus = async () => {
    if (!currentOrder || !client) return;
    const { data, error } = await client.functions.invoke('order-status', {
      body: { order_id: currentOrder.id, bhrt_receiving_wallet: currentOrder.bhrtReceivingWallet },
    });
    if (error) throw new Error(await extractFunctionError(error));
    if (!data?.success) throw new Error(data?.error || 'Could not load payment status.');
    displayStatus(data);
  };

  const startStatusTracking = () => {
    if (statusTimer) window.clearInterval(statusTimer);
    if (statusStopTimer) window.clearTimeout(statusStopTimer);
    refreshStatusButton.hidden = false;
    refreshOrderStatus().catch(() => {});
    statusTimer = window.setInterval(() => refreshOrderStatus().catch(() => {}), 12000);
    statusStopTimer = window.setTimeout(() => {
      if (statusTimer) window.clearInterval(statusTimer);
      statusTimer = null;
      statusStopTimer = null;
    }, 30 * 60 * 1000);
  };

  if (refreshStatusButton) {
    refreshStatusButton.addEventListener('click', () => {
      refreshOrderStatus().catch((error) => setStatus(error.message || 'Status refresh failed.', true));
    });
  }

  if (!supabaseApi || !config.supabaseUrl || !config.supabasePublishableKey) {
    createButton.disabled = true;
    setStatus('Purchase service is not configured. No payment has been submitted.', true);
  } else if (!config.paymentsEnabled) {
    createButton.disabled = true;
    methodSelect.disabled = true;
    setStatus('Purchases are paused. All six payment methods are currently disabled.');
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
      methodSelect.addEventListener('change', () => {
        updateMethodUi();
        updateCreateButton();
      });
      updateMethodUi();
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
        'error-callback': () => { challengeToken = ''; setStatus('Human verification failed. Please retry.', true); },
      });
    };
    const challengeTimer = window.setInterval(() => {
      renderChallenge();
      if (turnstileWidgetId !== null) window.clearInterval(challengeTimer);
    }, 200);
    window.setTimeout(() => {
      window.clearInterval(challengeTimer);
      if (turnstileWidgetId === null) {
        setStatus('Human verification could not load. Please disable ad blockers for this site and refresh the page.', true);
      }
    }, 15000);

    purchaseForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!purchaseForm.reportValidity()) return;
      if (!methodSelect.value) return setStatus('Select an available payment method first.', true);
      if (!challengeToken) return setStatus('Complete the human verification before creating an order.', true);

      const [network, asset] = methodSelect.value.split(':');
      const bhrtReceivingWallet = document.getElementById('buyerWallet').value.trim();
      const paymentSenderWallet = senderWalletInput.value.trim();
      if (!validateBhrtReceivingWallet(bhrtReceivingWallet)) {
        return setStatus('Enter a valid BNB Smart Chain wallet (0x…) to receive BHRT.', true);
      }
      if (!validatePaymentSenderWallet(network, paymentSenderWallet)) {
        return setStatus(`Enter a valid ${network} wallet address that will send ${asset}.`, true);
      }

      let expectedPricing;
      let requestedQuantity;
      try {
        if (amountMode.value === 'usdt') {
          const amountQuote = quantityForUsdtAmount(usdtInput.value);
          requestedQuantity = amountQuote.quantity;
          expectedPricing = amountQuote.quote;
        } else {
          requestedQuantity = quantityInput.value.trim();
          expectedPricing = calculateBhrtQuote(requestedQuantity);
        }
        if (expectedPricing.paymentRaw <= 0n) throw new Error('USDT payment amount is below one raw unit. Increase the BHRT quantity.');
      } catch (error) {
        return setStatus(error.message || 'This quantity exceeds the per-order BHRT allocation cap.', true);
      }

      currentOrder = null;
      quotePanel.hidden = true;
      statusCard.hidden = true;
      refreshStatusButton.hidden = true;
      createButton.disabled = true;
      setStatus(`Creating your ${network} ${asset} order…`);
      try {
        const { data, error } = await client.functions.invoke('create-order', {
          body: {
            bhrt_receiving_wallet: bhrtReceivingWallet,
            payment_sender_wallet: paymentSenderWallet,
            input_mode: amountMode.value,
            bhrt_quantity: requestedQuantity,
            ...(amountMode.value === 'usdt' ? { usdt_amount: usdtInput.value.trim() } : {}),
            network,
            asset,
            captcha_token: challengeToken,
          },
        });
        if (error) throw new Error(await extractFunctionError(error));
        if (!data?.success || !data?.order_id || !data?.quote) throw new Error(data?.error || 'The order response was incomplete.');
        if (asset === 'USDT' && network === 'BSC' && String(data.quote.expected_payment_amount_raw) !== expectedPricing.paymentRaw.toString()) {
          throw new Error('The server quote did not match the exact USDT amount. Please retry.');
        }
        if (parseBhrtUnits(data.quote.bhrt_quantity) !== expectedPricing.totalUnits
            || parseBhrtUnits(data.quote.base_bhrt_quantity) !== expectedPricing.baseUnits
            || parseBhrtUnits(data.quote.bonus_bhrt) !== expectedPricing.bonusUnits
            || Number(data.quote.bonus_percent) !== expectedPricing.bonusPercent) {
          throw new Error('The server BHRT allocation did not match the calculated quote. Please retry.');
        }

        const quotedMethod = data.payment_method || data.quote.payment_method || data.method_config || {};
        const decimals = Number(quotedMethod.decimals ?? data.quote.decimals);
        const amountDecimal = rawToDecimal(data.quote.expected_payment_amount_raw, decimals);
        currentOrder = {
          id: data.order_id,
          bhrtReceivingWallet,
          paymentSenderWallet,
          network,
          asset,
          amountDecimal,
          quote: data.quote,
          submitted: false,
        };

        document.getElementById('quoteOrderId').textContent = currentOrder.id;
        document.getElementById('quoteBaseQuantity').textContent = String(data.quote.base_bhrt_quantity);
        document.getElementById('quoteBonus').textContent = `${data.quote.bonus_bhrt} BHRT (${data.quote.bonus_percent}%)`;
        document.getElementById('quoteQuantity').textContent = String(data.quote.bhrt_quantity);
        document.getElementById('quoteSubtotalUsdt').textContent = `${data.quote.subtotal_usdt ?? formatUsdtRaw(expectedPricing.subtotalRaw)} USDT`;
        document.getElementById('quoteAmountLabel').textContent = `${asset} due`;
        document.getElementById('quoteAmount').textContent = `${amountDecimal} ${asset}`;
        document.getElementById('quoteMethod').textContent = `${network} · ${asset}`;
        document.getElementById('quoteConfirmations').textContent = String(quotedMethod.min_confirmations ?? data.quote.min_confirmations);
        document.getElementById('quoteAddress').textContent = data.quote.receiving_address;
        document.getElementById('quoteBhrtWallet').textContent = bhrtReceivingWallet;
        document.getElementById('quoteExpiry').textContent = new Date(data.quote.quote_expires_at).toLocaleString();

        const rateRow = document.getElementById('quoteRateRow');
        const rateEl = document.getElementById('quoteRate');
        if (data.exchange_rate?.usdt_per_asset) {
          rateRow.hidden = false;
          const updatedAtValue = data.exchange_rate.updated_at
            ? Number(data.exchange_rate.updated_at) * 1000
            : (data.quote.exchange_rate_updated_at ? Date.parse(data.quote.exchange_rate_updated_at) : NaN);
          const updatedText = Number.isFinite(updatedAtValue)
            ? ` · ${new Date(updatedAtValue).toLocaleTimeString()}`
            : '';
          rateEl.textContent = `1 ${asset} = ${data.exchange_rate.usdt_per_asset} USDT (${data.exchange_rate.provider || 'server'}${updatedText})`;
        } else {
          rateRow.hidden = true;
        }

        const contractRow = document.getElementById('quoteContractRow');
        const contractEl = document.getElementById('quoteContract');
        if (data.quote.token_contract) {
          contractRow.hidden = false;
          contractEl.textContent = data.quote.token_contract;
        } else {
          contractRow.hidden = true;
          contractEl.textContent = '';
        }

        document.getElementById('paymentUriText').textContent = buildPaymentUri(network, asset, data.quote.receiving_address, amountDecimal);
        document.getElementById('paymentTxHash').value = '';
        submitButton.disabled = false;
        submitButton.textContent = 'Submit transaction for verification';
        quotePanel.hidden = false;
        startExpiryCountdown(data.quote.quote_expires_at);
        setStatus(`Order created. Send the exact ${amountDecimal} ${asset} on ${network} before the quote expires, then submit the transaction hash.`);
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      } catch (error) {
        setStatus(error.message || 'Could not create an order. Please try again.', true);
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      } finally {
        updateCreateButton();
      }
    });

    submitButton.addEventListener('click', async () => {
      if (!currentOrder) return setStatus('Create an order before submitting a transaction.', true);
      if (currentOrder.quote?.quote_expires_at && Date.parse(currentOrder.quote.quote_expires_at) <= Date.now()) {
        submitButton.disabled = true;
        return setStatus('This order quote has expired. Do not send funds; create a new order instead.', true);
      }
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
            turnstile_token: challengeToken,
          },
        });
        if (error) throw new Error(await extractFunctionError(error));
        if (!data?.success) throw new Error(data?.error || 'Payment submission failed.');
        currentOrder.submitted = true;
        setStatus('Transaction submitted. It is pending independent blockchain verification; no BHRT has been allocated.');
        submitButton.textContent = 'Transaction submitted';
        submitButton.disabled = true;
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
        startStatusTracking();
      } catch (error) {
        setStatus(error.message || 'Could not submit the transaction. Please try again.', true);
        submitButton.disabled = false;
        challengeToken = '';
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      }
    });

    const bindCopy = (buttonId, valueFn, okMessage) => {
      const btn = document.getElementById(buttonId);
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const value = valueFn();
        if (!value) return;
        try {
          await navigator.clipboard.writeText(value);
          setStatus(okMessage);
        } catch {
          setStatus('Clipboard access failed. Select and copy the value manually.', true);
        }
      });
    };
    bindCopy('copyPaymentAddress', () => document.getElementById('quoteAddress').textContent.trim(), 'Payment receiving address copied. Verify the network and amount before sending.');
    bindCopy('copyPaymentAmount', () => currentOrder?.amountDecimal || '', 'Exact payment amount copied.');
    bindCopy('copyPaymentUri', () => document.getElementById('paymentUriText').textContent.trim(), 'Payment URI copied.');
  }
}
