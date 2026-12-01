// WhatsApp Business Hub & AYUSH Store CRM Client Application
// Includes Subagent Testability Engine (window.site)

(function () {
  let isReadyState = false;
  let isAuthenticated = false;
  let activeView = 'chat'; // 'chat' | 'orders' | 'waitlist' | 'multisend'
  let currentConversations = [];
  let activeCustomer = null;
  let currentMessages = [];
  let currentStats = null;
  let currentWaitlist = [];
  let currentAccountEmail = null;
  let currentUserRole = null;

  // AI Provider settings state
  let aiProvidersOriginal = null;
  let aiProvidersDraft = null;
  let aiProvidersRevision = 0;
  let aiProvidersEpoch = 0;
  let aiProvidersLoading = false;
  let aiProvidersSaving = false;
  let aiProvidersTesting = {};

  // Orders inbox state
  let currentOrders = [];
  let ordersFilter = 'all';
  let ordersLoading = false;
  let ordersLoadError = '';
  let activeOrder = null;
  let activeOrderDetail = null;
  let orderDetailLoading = false;
  let orderActionInFlight = false;
  let orderActionMessage = '';
  let orderActionError = '';
  let ordersRequestSeq = 0;
  let orderDetailRequestSeq = 0;
  let automationStatus = null;
  let automationStatusError = '';
  let automationBusy = false;
  let automationActionMessage = '';

  // Notification centre state
  const NOTIF_POLL_MS = 10000;
  const NOTIF_STORAGE_PREFIX = 'vydy_notif_state_v1_';
  const NOTIF_MAX_EVENTS = 60;
  const NOTIF_MAX_READ_IDS = 300;
  let notifEvents = [];
  let notifCursor = null;
  let notifReadCursor = null;
  let notifReadIds = new Set();
  let notifStateAccountKey = null;
  let notifPollTimer = null;
  let notifPollInFlight = false;
  let notifHasFetched = false;
  let notifLastError = '';
  let notifUnavailable = false;
  let notifPanelOpen = false;
  let notifBrowserAlerts = false;
  let notifLastFocusedEl = null;
  let notifActionMessage = '';

  // Vydy AYUSH Store Constants & Templates
  const VYDY_FLYER_URL = '/api/media/media%2F917904127446%2F1793886372_file';
  const VYDY_FLYER_NAME = 'Vydy_Festive_AYUSH_Flyer.jpg';

  const AYUSH_TEMPLATES = {
    festive_offer: "Festive Wellness Offer! Flat 10% OFF on selected AYUSH products (Ayurveda, Homoeopathy, Siddha & Unani) at Vydy Online Store. Use coupon code AYUSH10 at checkout or reply with your order list here!",
    prescription_rcvd: "Thank you for sharing your prescription. Our certified AYUSH pharmacist is reviewing it now. We will confirm medicine availability and pricing within 15 minutes.",
    order_dispatched: "Your Vydy AYUSH medicine parcel has been packed with care and dispatched! Delivery is estimated within 2-3 business days. Reply to this chat for tracking updates.",
    ayurvedic_consult: "Greetings from Vydy Online AYUSH Store. Our Ayurvedic wellness consultant is available to assist you with personalized herbal guidance. Please reply with your symptoms or preferred consultation time.",
    store_hours: "Vydy AYUSH Customer Support is active Monday through Saturday, 9:00 AM to 8:00 PM IST. How can we assist your wellness journey today?"
  };

  // State for Attachments, Modals & Live Sync
  let stagedAttachment = null; // { type: 'image'|'document'|'audio', url: string, filename: string, size: number, file: File|null }
  let activeForwardMessageId = null;
  let liveSyncTimer = null;
  let cswClockTimer = null;
  let lastSyncTimestamp = Date.now();
  let lightboxZoom = 1;
  let lightboxRotation = 0;
  let activeModalName = null; // 'pdf' | 'lightbox' | 'forward' | 'multisend' | null
  let isCustomerDrawerOpen = false;
  let mobileActiveView = 'list'; // 'list' | 'chat'

  // DOM Elements - Navigation & Views
  const btnViewChatEl = document.getElementById('btn-view-chat');
  const btnViewWaitlistEl = document.getElementById('btn-view-waitlist');
  const btnViewMultisendEl = document.getElementById('btn-view-multisend');
  const btnViewAiSettingsEl = document.getElementById('btn-view-ai-settings');
  const aiSettingsViewEl = document.getElementById('ai-settings-view');
  const aiProvidersListEl = document.getElementById('ai-providers-list');
  const aiDirtyPillEl = document.getElementById('ai-dirty-pill');
  const btnAiSaveEl = document.getElementById('btn-ai-save');
  const btnAiDiscardEl = document.getElementById('btn-ai-discard');
  const btnAiAddProviderEl = document.getElementById('btn-ai-add-provider');
  const aiConflictBannerEl = document.getElementById('ai-conflict-banner');
  const btnAiReloadConflictEl = document.getElementById('btn-ai-reload-conflict');
  const aiStatusMsgEl = document.getElementById('ai-status-message');
  const aiEmptyStateEl = document.getElementById('ai-empty-state');
  const badgeWaitlistCountEl = document.getElementById('badge-waitlist-count');
  const chatViewEl = document.getElementById('chat-view');
  const waitlistViewEl = document.getElementById('waitlist-view');
  const inputWaitlistSearchEl = document.getElementById('input-waitlist-search');
  const btnWaitlistRefreshEl = document.getElementById('btn-waitlist-refresh');
  const waitlistListEl = document.getElementById('waitlist-list');
  const waitlistEmptyEl = document.getElementById('waitlist-empty');

  // DOM Elements - Orders Inbox
  const btnViewOrdersEl = document.getElementById('btn-view-orders');
  const badgeOrdersCountEl = document.getElementById('badge-orders-count');
  const ordersViewEl = document.getElementById('orders-view');
  const ordersListEl = document.getElementById('orders-list');
  const ordersEmptyEl = document.getElementById('orders-empty');
  const ordersErrorEl = document.getElementById('orders-error');
  const ordersFiltersEl = document.getElementById('orders-filters');
  const inputOrderSearchEl = document.getElementById('input-order-search');
  const btnOrdersRefreshEl = document.getElementById('btn-orders-refresh');
  const btnOrderBackEl = document.getElementById('btn-order-back');
  const orderDetailEmptyEl = document.getElementById('order-detail-empty');
  const orderDetailContentEl = document.getElementById('order-detail-content');
  const orderDetailTitleEl = document.getElementById('order-detail-title');
  const orderDetailStatusEl = document.getElementById('order-detail-status');
  const orderDetailSubEl = document.getElementById('order-detail-sub');
  const orderDetailBillEl = document.getElementById('order-detail-bill');
  const btnOrderRetryEl = document.getElementById('btn-order-retry');
  const orderDetailErrorEl = document.getElementById('order-detail-error');
  const orderActionMsgEl = document.getElementById('order-action-msg');
  const orderSummaryGridEl = document.getElementById('order-summary-grid');
  const orderItemsListEl = document.getElementById('order-items-list');
  const orderEventsListEl = document.getElementById('order-events-list');
  const orderDetailNoteEl = document.getElementById('order-detail-note');
  const automationPillEl = document.getElementById('automation-pill');
  const automationPillTextEl = document.getElementById('automation-pill-text');
  const btnAutomationPauseEl = document.getElementById('btn-automation-pause');
  const automationMsgEl = document.getElementById('automation-msg');

  // DOM Elements - Notification Centre
  const btnNotificationsEl = document.getElementById('btn-notifications');
  const notifUnreadBadgeEl = document.getElementById('notif-unread-badge');
  const notifBackdropEl = document.getElementById('notif-backdrop');
  const notificationPanelEl = document.getElementById('notification-panel');
  const btnNotifCloseEl = document.getElementById('btn-notif-close');
  const btnNotifEnableEl = document.getElementById('btn-notif-enable');
  const btnNotifMarkReadEl = document.getElementById('btn-notif-mark-read');
  const btnNotifRefreshEl = document.getElementById('btn-notif-refresh');
  const notifErrorEl = document.getElementById('notif-error');
  const notifActionMsgEl = document.getElementById('notif-action-msg');
  const notifListEl = document.getElementById('notif-list');
  const notifEmptyEl = document.getElementById('notif-empty');
  const notifPollStatusEl = document.getElementById('notif-poll-status');
  const notifReadStatusEl = document.getElementById('notif-read-status');

  // DOM Elements - Live Sync
  const liveSyncTimeEl = document.getElementById('live-sync-time');
  const btnSyncNowEl = document.getElementById('btn-sync-now');
  const iconSyncSpinEl = document.getElementById('icon-sync-spin');

  // DOM Elements - Chat & Header
  const convListEl = document.getElementById('conv-list');
  const chatEmptyEl = document.getElementById('chat-empty');
  const chatHeaderEl = document.getElementById('chat-header');
  const btnChatBackEl = document.getElementById('btn-chat-back');
  const chatTitleNameEl = document.getElementById('chat-title-name');
  const chatTitleIdEl = document.getElementById('chat-title-id');
  const chatCswPillEl = document.getElementById('chat-csw-pill');
  const btnSearchMessagesEl = document.getElementById('btn-search-messages');
  const btnToggleCustomerDrawerEl = document.getElementById('btn-toggle-customer-drawer');
  const chatSearchBarEl = document.getElementById('chat-search-bar');
  const inputMsgSearchEl = document.getElementById('input-msg-search');
  const chatSearchCountEl = document.getElementById('chat-search-count');
  const btnCloseMsgSearchEl = document.getElementById('btn-close-msg-search');

  // DOM Elements - Messages & Composer
  const messagesContainerEl = document.getElementById('messages-container');
  const composerPaneEl = document.getElementById('composer-pane');
  const bannerCswClosedEl = document.getElementById('banner-csw-closed');
  const stagedAttachmentBarEl = document.getElementById('staged-attachment-bar');
  const stagedIconEl = document.getElementById('staged-icon');
  const stagedFilenameEl = document.getElementById('staged-filename');
  const stagedSizeEl = document.getElementById('staged-size');
  const btnRemoveAttachmentEl = document.getElementById('btn-remove-attachment');
  const btnAttachmentEl = document.getElementById('btn-attachment');
  const btnQuickTemplatesEl = document.getElementById('btn-quick-templates');
  const inputMsgEl = document.getElementById('input-msg');
  const btnSendEl = document.getElementById('btn-send');
  const inputSearchEl = document.getElementById('input-search');

  // DOM Elements - Popovers
  const attachmentPopoverEl = document.getElementById('attachment-popover');
  const templatesPopoverEl = document.getElementById('templates-popover');
  const popAttachImageEl = document.getElementById('pop-attach-image');
  const popAttachDocEl = document.getElementById('pop-attach-doc');
  const popAttachAudioEl = document.getElementById('pop-attach-audio');
  const popAttachFlyerEl = document.getElementById('pop-attach-flyer');
  const fileInputImageEl = document.getElementById('file-input-image');
  const fileInputDocEl = document.getElementById('file-input-doc');
  const fileInputAudioEl = document.getElementById('file-input-audio');

  // DOM Elements - Customer Drawer
  const customerDrawerEl = document.getElementById('customer-drawer');
  const btnCloseDrawerEl = document.getElementById('btn-close-drawer');
  const drawerAvatarEl = document.getElementById('drawer-avatar');
  const drawerNameEl = document.getElementById('drawer-name');
  const drawerPhoneEl = document.getElementById('drawer-phone');
  const drawerIdEl = document.getElementById('drawer-id');
  const drawerCswStatusEl = document.getElementById('drawer-csw-status');
  const drawerCswClockEl = document.getElementById('drawer-csw-clock');
  const drawerNotesInputEl = document.getElementById('drawer-notes-input');
  const btnSaveDrawerNotesEl = document.getElementById('btn-save-drawer-notes');
  const drawerNotesSavedMsgEl = document.getElementById('drawer-notes-saved-msg');

  // DOM Elements - PDF Modal
  const pdfModalEl = document.getElementById('pdf-modal');
  const pdfViewerFilenameEl = document.getElementById('pdf-viewer-filename');
  const pdfViewerMetaEl = document.getElementById('pdf-viewer-meta');
  const pdfViewerFrameEl = document.getElementById('pdf-viewer-frame');
  const pdfFallbackViewEl = document.getElementById('pdf-fallback-view');
  const btnPdfFallbackDlEl = document.getElementById('btn-pdf-fallback-dl');
  const btnPdfOpenTabEl = document.getElementById('btn-pdf-open-tab');
  const btnPdfDownloadEl = document.getElementById('btn-pdf-download');
  const btnPdfForwardEl = document.getElementById('btn-pdf-forward');
  const btnPdfCloseEl = document.getElementById('btn-pdf-close');

  // DOM Elements - Lightbox Modal
  const lightboxModalEl = document.getElementById('lightbox-modal');
  const lightboxTitleEl = document.getElementById('lightbox-title');
  const lightboxImgEl = document.getElementById('lightbox-img');
  const btnLightboxZoomInEl = document.getElementById('btn-lightbox-zoom-in');
  const btnLightboxZoomOutEl = document.getElementById('btn-lightbox-zoom-out');
  const btnLightboxRotateEl = document.getElementById('btn-lightbox-rotate');
  const btnLightboxForwardEl = document.getElementById('btn-lightbox-forward');
  const btnLightboxDownloadEl = document.getElementById('btn-lightbox-download');
  const btnLightboxCloseEl = document.getElementById('btn-lightbox-close');

  // DOM Elements - Forward Modal
  const forwardModalEl = document.getElementById('forward-modal');
  const forwardPreviewStripEl = document.getElementById('forward-preview-strip');
  const inputForwardSearchEl = document.getElementById('input-forward-search');
  const forwardContactsListEl = document.getElementById('forward-contacts-list');
  const btnForwardCancelEl = document.getElementById('btn-forward-cancel');
  const btnForwardSubmitEl = document.getElementById('btn-forward-submit');
  const btnForwardCloseEl = document.getElementById('btn-forward-close');

  // DOM Elements - Multi-Send Modal
  const multisendModalEl = document.getElementById('multisend-modal');
  const btnMsSelectActiveCswEl = document.getElementById('btn-ms-select-active-csw');
  const btnMsSelectAllEl = document.getElementById('btn-ms-select-all');
  const btnMsDeselectAllEl = document.getElementById('btn-ms-deselect-all');
  const inputMsSearchEl = document.getElementById('input-ms-search');
  const msContactsListEl = document.getElementById('ms-contacts-list');
  const inputMsTextEl = document.getElementById('input-ms-text');
  const btnMsAttachFlyerEl = document.getElementById('btn-ms-attach-flyer');
  const msFileInputEl = document.getElementById('ms-file-input');
  const msStagedAttachmentEl = document.getElementById('ms-staged-attachment');
  const msStagedNameEl = document.getElementById('ms-staged-name');
  const btnMsRemoveMediaEl = document.getElementById('btn-ms-remove-media');
  const msProgressPanelEl = document.getElementById('ms-progress-panel');
  const msProgressLabelEl = document.getElementById('ms-progress-label');
  const msProgressFillEl = document.getElementById('ms-progress-fill');
  const msStatusReportEl = document.getElementById('ms-status-report');
  const btnMsCancelEl = document.getElementById('btn-ms-cancel');
  const btnMsSendEl = document.getElementById('btn-ms-send');
  const btnMultisendCloseEl = document.getElementById('btn-multisend-close');

  // Stats DOM
  const valMonthlyCswEl = document.getElementById('val-monthly-csw');
  const valDailyTierEl = document.getElementById('val-daily-tier');
  const valWalletEl = document.getElementById('val-wallet');
  const textR2StatEl = document.getElementById('text-r2-stat');
  const badgeR2StatusEl = document.getElementById('badge-r2-status');
  const barMonthlyCswEl = document.getElementById('bar-monthly-csw');
  const barDailyTierEl = document.getElementById('bar-daily-tier');

  // Auth DOM
  const authModalEl = document.getElementById('auth-modal');
  const inputAuthEmailEl = document.getElementById('input-auth-email');
  const inputAuthPasswordEl = document.getElementById('input-auth-password');
  const btnTogglePasswordEl = document.getElementById('btn-toggle-password');
  const btnAuthLoginEl = document.getElementById('btn-auth-login');
  const authErrorEl = document.getElementById('auth-error');
  const authWaitlistNoticeEl = document.getElementById('auth-waitlist-notice');
  const authWaitlistMsgEl = document.getElementById('auth-waitlist-msg');
  const btnAuthLogoutEl = document.getElementById('btn-auth-logout');
  const mainEl = document.querySelector('main');
  const metricsGroupEl = document.getElementById('metrics-group');

  // Native fetch reference & global 401 interceptor
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const res = await nativeFetch(input, init);
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    if (res && res.status === 401 && !urlStr.includes('/api/auth/login')) {
      setAuthenticatedState(false);
    }
    return res;
  };

  // Auth State Controller
  function setAuthenticatedState(authed) {
    const wasAuthenticated = isAuthenticated;
    isAuthenticated = Boolean(authed);
    if (isAuthenticated) {
      if (authModalEl) authModalEl.style.display = 'none';
      if (mainEl) mainEl.style.display = 'flex';
      if (metricsGroupEl) metricsGroupEl.style.display = 'flex';
      if (btnAuthLogoutEl) btnAuthLogoutEl.style.display = 'inline-flex';
      if (btnNotificationsEl) btnNotificationsEl.style.display = 'inline-flex';
      if (btnViewAiSettingsEl) {
        btnViewAiSettingsEl.style.display = currentUserRole === 'admin' ? 'inline-flex' : 'none';
      }
      if (authErrorEl) {
        authErrorEl.style.display = 'none';
        authErrorEl.textContent = '';
      }
      if (authWaitlistNoticeEl) {
        authWaitlistNoticeEl.style.display = 'none';
      }
      initializeNotificationSession();
      startLiveSync();
    } else {
      currentUserRole = null;
      if (btnViewAiSettingsEl) {
        btnViewAiSettingsEl.style.display = 'none';
      }
      resetAiProvidersState();
      if (activeView === 'ai-settings') {
        activeView = 'chat';
      }
      if (authModalEl) authModalEl.style.display = 'flex';
      if (mainEl) mainEl.style.display = 'none';
      if (metricsGroupEl) metricsGroupEl.style.display = 'none';
      if (btnAuthLogoutEl) btnAuthLogoutEl.style.display = 'none';
      if (btnNotificationsEl) btnNotificationsEl.style.display = 'none';
      if (inputAuthPasswordEl) {
        inputAuthPasswordEl.value = '';
        inputAuthPasswordEl.type = 'password';
      }
      if (btnTogglePasswordEl) {
        btnTogglePasswordEl.setAttribute('aria-pressed', 'false');
        btnTogglePasswordEl.setAttribute('aria-label', 'Show password');
        btnTogglePasswordEl.innerHTML = `<svg class="icon-eye" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
      }
      closeNotificationPanel(false);
      stopLiveSync();
      resetOrdersState();
      if (wasAuthenticated) clearNotificationSession(true);
    }
  }

  // View Switcher
  function switchView(viewName) {
    if (viewName === 'multisend') {
      openMultiSendModal();
      return;
    }

    if (viewName === 'ai-settings') {
      if (currentUserRole !== 'admin') {
        activeView = 'chat';
      } else {
        activeView = 'ai-settings';
      }
    } else if (viewName === 'waitlist') {
      activeView = 'waitlist';
    } else if (viewName === 'orders') {
      activeView = 'orders';
    } else {
      activeView = 'chat';
    }

    if (activeView !== 'chat' && mobileActiveView === 'chat') {
      setMobileView('list', true);
    }

    if (chatViewEl) chatViewEl.style.display = activeView === 'chat' ? 'flex' : 'none';
    if (waitlistViewEl) waitlistViewEl.style.display = activeView === 'waitlist' ? 'flex' : 'none';
    if (ordersViewEl) ordersViewEl.style.display = activeView === 'orders' ? 'flex' : 'none';
    if (aiSettingsViewEl) aiSettingsViewEl.style.display = activeView === 'ai-settings' ? 'flex' : 'none';

    if (btnViewChatEl) btnViewChatEl.classList.toggle('active', activeView === 'chat');
    if (btnViewWaitlistEl) btnViewWaitlistEl.classList.toggle('active', activeView === 'waitlist');
    if (btnViewOrdersEl) btnViewOrdersEl.classList.toggle('active', activeView === 'orders');
    if (btnViewAiSettingsEl) btnViewAiSettingsEl.classList.toggle('active', activeView === 'ai-settings');

    if (activeView === 'waitlist') {
      loadWaitlist();
    } else if (activeView === 'orders') {
      loadOrders();
      loadAutomationStatus();
    } else if (activeView === 'ai-settings') {
      loadAiProviders();
    }
  }

  // Mobile Single-Pane View Switcher ('list' | 'chat')
  function setMobileView(view, pushHistory = true) {
    mobileActiveView = view === 'chat' ? 'chat' : 'list';
    const headerEl = document.querySelector('header');
    if (chatViewEl) {
      if (mobileActiveView === 'chat') {
        chatViewEl.classList.add('mobile-chat-active');
        document.body.classList.add('mobile-chat-active');
        if (headerEl && window.innerWidth <= 900) {
          headerEl.style.display = 'none';
        }
      } else {
        chatViewEl.classList.remove('mobile-chat-active');
        document.body.classList.remove('mobile-chat-active');
        if (headerEl) {
          headerEl.style.removeProperty('display');
        }
      }
    }
    if (pushHistory && window.history && window.history.pushState) {
      window.history.pushState({ mobileView: mobileActiveView }, '');
    }
  }

  // Perform Login
  async function performLogin(emailParam, passwordParam) {
    let email = emailParam;
    let pwd = passwordParam;

    if (email === undefined && pwd === undefined) {
      email = inputAuthEmailEl ? inputAuthEmailEl.value.trim() : '';
      pwd = inputAuthPasswordEl ? inputAuthPasswordEl.value : '';
    } else if (pwd === undefined) {
      pwd = '';
    }

    if (!email) {
      if (authErrorEl) {
        authErrorEl.textContent = 'Please enter an email address.';
        authErrorEl.style.display = 'block';
      }
      return false;
    }

    if (!pwd) {
      if (authErrorEl) {
        authErrorEl.textContent = 'Please enter a password.';
        authErrorEl.style.display = 'block';
      }
      return false;
    }

    if (btnAuthLoginEl) btnAuthLoginEl.disabled = true;
    try {
      const res = await nativeFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: pwd })
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 403) {
        if (authErrorEl) authErrorEl.style.display = 'none';
        if (authWaitlistNoticeEl) {
          authWaitlistNoticeEl.style.display = 'flex';
          if (authWaitlistMsgEl) {
            authWaitlistMsgEl.textContent = data.message || 'This account is waitlisted. An administrator will review your access request.';
          }
        }
        setAuthenticatedState(false);
        isReadyState = true;
        return false;
      }

      if (res.ok) {
        currentAccountEmail = normalizeAccountEmail(data?.user?.email || data?.email || email);
        currentUserRole = data?.user?.role || data?.role || null;
        setAuthenticatedState(true);
        if (inputAuthPasswordEl) inputAuthPasswordEl.value = '';
        await Promise.all([loadStats(), loadConversations(), loadWaitlist()]);
        isReadyState = true;
        return true;
      } else {
        if (authWaitlistNoticeEl) authWaitlistNoticeEl.style.display = 'none';
        if (authErrorEl) {
          authErrorEl.textContent = data.message || data.error || 'Incorrect password.';
          authErrorEl.style.display = 'block';
        }
        setAuthenticatedState(false);
        isReadyState = true;
        return false;
      }
    } catch (err) {
      if (authErrorEl) {
        authErrorEl.textContent = `Login failed: ${err.message}`;
        authErrorEl.style.display = 'block';
      }
      setAuthenticatedState(false);
      isReadyState = true;
      return false;
    } finally {
      if (btnAuthLoginEl) btnAuthLoginEl.disabled = false;
    }
  }

  // Perform Logout
  async function performLogout() {
    try {
      await nativeFetch('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      console.warn('Logout error:', err);
    }
    activeCustomer = null;
    currentConversations = [];
    currentMessages = [];
    currentStats = null;
    currentWaitlist = [];
    currentUserRole = null;
    resetAiProvidersState();
    setAuthenticatedState(false);
    currentAccountEmail = null;
    isReadyState = true;
    return true;
  }

  // Load Stats from Live API
  async function loadStats() {
    try {
      const res = await fetch('/api/stats');
      if (!res.ok) {
        console.warn(`Stats request failed (${res.status}).`);
        return;
      }
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== 'object') {
        console.warn('Stats response was not a valid object.');
        return;
      }
      currentStats = data;
      lastSyncTimestamp = Date.now();

      const monthlyCount = numberFrom(data.monthlyServiceCount);
      const monthlyLimit = numberFrom(data.monthlyServiceLimit);
      const dailyCount = numberFrom(data.dailyRecipientsCount);
      const dailyLimit = numberFrom(data.dailyRecipientsLimit);
      const wallet = numberFrom(data.walletBalance);
      const currency = typeof data.currency === 'string' && data.currency.trim() ? data.currency.trim() : '';

      valMonthlyCswEl.textContent = `${monthlyCount ?? '—'} / ${monthlyLimit ?? '—'} Free`;
      valDailyTierEl.textContent = `${dailyCount ?? '—'} / ${dailyLimit ?? '—'}`;
      valWalletEl.textContent = wallet !== null
        ? `$${wallet.toFixed(2)}${currency ? ` ${currency}` : ''}`
        : '—';

      if (barMonthlyCswEl) {
        const pct = monthlyCount !== null && monthlyLimit !== null && monthlyLimit > 0
          ? Math.min(100, (monthlyCount / monthlyLimit) * 100)
          : 0;
        barMonthlyCswEl.style.width = `${pct}%`;
      }
      if (barDailyTierEl) {
        const pct = dailyCount !== null && dailyLimit !== null && dailyLimit > 0
          ? Math.min(100, (dailyCount / dailyLimit) * 100)
          : 0;
        barDailyTierEl.style.width = `${pct}%`;
      }

      const r2 = data.r2 && typeof data.r2 === 'object' ? data.r2 : {};
      const storageBytes = numberFrom(r2.storageBytes);
      textR2StatEl.textContent = storageBytes !== null
        ? `${(storageBytes / (1024 * 1024)).toFixed(2)} MB / 9.00 GB`
        : '— MB / 9.00 GB';

      if (r2.isCapped === true) {
        badgeR2StatusEl.textContent = 'CAPPED';
        badgeR2StatusEl.className = 'badge badge-danger';
      } else if (r2.isCapped === false) {
        badgeR2StatusEl.textContent = 'SAFE';
        badgeR2StatusEl.className = 'badge badge-success';
      } else {
        badgeR2StatusEl.textContent = 'UNKNOWN';
        badgeR2StatusEl.className = 'badge badge-warning';
      }

      updateSyncIndicator();
    } catch (err) {
      console.warn('Failed to load stats:', err);
    }
  }

  // Live Sync Engine & Polling Loop
  // All polling is authenticated-only and skips hidden tabs.
  function startLiveSync() {
    if (liveSyncTimer) clearInterval(liveSyncTimer);
    liveSyncTimer = setInterval(async () => {
      if (!isAuthenticated || document.hidden) return;
      await fetchLiveUpdates();
    }, 5000);
    startNotificationPolling();
  }

  function stopLiveSync() {
    if (liveSyncTimer) {
      clearInterval(liveSyncTimer);
      liveSyncTimer = null;
    }
    if (cswClockTimer) {
      clearInterval(cswClockTimer);
      cswClockTimer = null;
    }
    stopNotificationPolling();
  }

  async function fetchLiveUpdates() {
    if (!isAuthenticated || document.hidden) return;
    if (iconSyncSpinEl) iconSyncSpinEl.classList.add('spinning');
    try {
      const jobs = [
        loadStats(),
        loadConversationsSilent(),
        activeCustomer ? loadMessagesSilent(activeCustomer.waId) : Promise.resolve()
      ];
      if (activeView === 'orders') {
        jobs.push(loadOrders({ silent: true }));
        jobs.push(loadAutomationStatus({ silent: true }));
        if (activeOrder) jobs.push(loadOrderDetail(activeOrder.id, { silent: true }));
      }
      await Promise.all(jobs);
    } finally {
      setTimeout(() => {
        if (iconSyncSpinEl) iconSyncSpinEl.classList.remove('spinning');
      }, 500);
    }
  }

  function updateSyncIndicator() {
    if (!liveSyncTimeEl) return;
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - lastSyncTimestamp) / 1000));
    if (elapsedSeconds < 5) {
      liveSyncTimeEl.textContent = 'Just now';
    } else {
      liveSyncTimeEl.textContent = `${elapsedSeconds}s ago`;
    }
  }

  // Load Conversations Silently without flickering DOM
  async function loadConversationsSilent() {
    try {
      const res = await fetch('/api/conversations');
      if (!res.ok) return;
      const data = await res.json();
      currentConversations = data.conversations || [];
      renderConversations();
    } catch (err) {
      console.warn('Silent conversations update error:', err);
    }
  }

  // Load Messages Silently for Active Chat
  async function loadMessagesSilent(waId) {
    if (!activeCustomer || activeCustomer.waId !== waId) return;
    try {
      const res = await fetch(`/api/messages/${waId}`);
      if (!res.ok) return;
      const data = await res.json();
      const newMessages = data.messages || [];
      if (newMessages.length !== currentMessages.length) {
        currentMessages = newMessages;
        renderMessages();
      }
    } catch (err) {
      console.warn('Silent messages update error:', err);
    }
  }

  // Load Waitlist
  async function loadWaitlist() {
    try {
      const res = await fetch('/api/waitlist');
      if (!res.ok) return;
      const data = await res.json();
      currentWaitlist = data.waitlist || [];
      const pendingCount = currentWaitlist.filter(w => w.status === 'pending').length;
      if (badgeWaitlistCountEl) {
        badgeWaitlistCountEl.textContent = pendingCount;
      }
      renderWaitlist();
    } catch (err) {
      console.warn('Failed to load waitlist:', err);
    }
  }

  // Update Waitlist Status
  async function updateWaitlistStatus(id, newStatus) {
    try {
      const res = await nativeFetch(`/api/waitlist/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(`Failed to update status: ${data.message || data.error || 'Server error'}`);
        return false;
      }
      const item = currentWaitlist.find(w => w.id === id);
      if (item) item.status = newStatus;
      const pendingCount = currentWaitlist.filter(w => w.status === 'pending').length;
      if (badgeWaitlistCountEl) badgeWaitlistCountEl.textContent = pendingCount;
      renderWaitlist();
      return true;
    } catch (err) {
      alert(`Error updating status: ${err.message}`);
      return false;
    }
  }

  // Render Waitlist Table
  function renderWaitlist() {
    if (!waitlistListEl) return;
    waitlistListEl.innerHTML = '';
    const filter = (inputWaitlistSearchEl?.value || '').toLowerCase().trim();
    const filtered = currentWaitlist.filter(w => w.email.toLowerCase().includes(filter));

    if (filtered.length === 0) {
      if (waitlistEmptyEl) waitlistEmptyEl.style.display = 'flex';
      return;
    }
    if (waitlistEmptyEl) waitlistEmptyEl.style.display = 'none';

    filtered.forEach(entry => {
      const tr = document.createElement('tr');
      const firstSeen = new Date(entry.created_at * 1000).toLocaleString();
      const lastAttempt = new Date(entry.last_attempt_at * 1000).toLocaleString();
      const statusBadgeClass = `badge-status-${entry.status || 'pending'}`;

      tr.innerHTML = `
        <td class="waitlist-email">${escapeHtml(entry.email)}</td>
        <td><span class="badge ${statusBadgeClass}" style="font-size: 0.72rem;">${escapeHtml(entry.status || 'pending')}</span></td>
        <td class="waitlist-attempts">${entry.attempt_count} attempt${entry.attempt_count > 1 ? 's' : ''}</td>
        <td class="waitlist-time">${firstSeen}</td>
        <td class="waitlist-time">${lastAttempt}</td>
        <td>
          <div class="btn-action-group">
            <button id="btn-approve-${entry.id}" class="btn-action btn-action-approve" data-id="${entry.id}" data-action="approved" title="Approve access" ${entry.status === 'approved' ? 'disabled style="opacity:0.4;cursor:default"' : ''}>Approve</button>
            <button id="btn-reject-${entry.id}" class="btn-action btn-action-reject" data-id="${entry.id}" data-action="rejected" title="Reject access" ${entry.status === 'rejected' ? 'disabled style="opacity:0.4;cursor:default"' : ''}>Reject</button>
            <button id="btn-archive-${entry.id}" class="btn-action btn-action-archive" data-id="${entry.id}" data-action="archived" title="Archive entry" ${entry.status === 'archived' ? 'disabled style="opacity:0.4;cursor:default"' : ''}>Archive</button>
          </div>
        </td>
      `;

      tr.querySelectorAll('.btn-action').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-id');
          const action = btn.getAttribute('data-action');
          if (id && action) updateWaitlistStatus(id, action);
        });
      });

      waitlistListEl.appendChild(tr);
    });
  }

  // =========================================================================
  // SHARED DISPLAY HELPERS
  // =========================================================================

  function normalizeAccountEmail(value) {
    return String(value || '').trim().toLowerCase();
  }

  function humanizeToken(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const spaced = raw.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
  }

  function pickFirst(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
    }
    return undefined;
  }

  function asArray(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string' && value.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  function parseDetails(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return typeof value === 'object' ? value : null;
  }

  function detailValueText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return String(value).trim();
    }
    return '';
  }

  function summarizeDetails(value) {
    const details = parseDetails(value);
    if (!details) return '';
    const parts = [];
    const add = text => {
      const clean = String(text || '').trim();
      if (clean && !parts.includes(clean)) parts.push(clean);
    };

    add(pickFirst(details, ['message', 'summary', 'reason', 'error', 'description', 'detail', 'notes']));

    const issues = details.issues !== undefined ? details.issues : details.clarifications;
    if (Array.isArray(issues)) {
      const issueTexts = issues
        .map(issue => {
          if (typeof issue === 'string' || typeof issue === 'number') return String(issue).trim();
          return detailValueText(pickFirst(issue || {}, ['message', 'reason', 'detail', 'issue', 'prompt', 'question', 'name']));
        })
        .filter(Boolean);
      if (issueTexts.length) add(issueTexts.slice(0, 3).join('; '));
    }

    if (details.invoiceNumber !== undefined) add(`Invoice ${details.invoiceNumber}`);
    if (details.itemCount !== undefined) {
      const count = numberFrom(details.itemCount);
      if (count !== null) add(`${count} item${count === 1 ? '' : 's'}`);
    }
    if (details.totalPaise !== undefined) {
      const paise = numberFrom(details.totalPaise);
      if (paise !== null) add(formatInr(paise / 100));
    }
    if (details.hasDemoPricing === true || details.demo === true) add('Demo pricing');

    return parts.join(' · ');
  }

  function numberFrom(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const cleaned = value.replace(/[^0-9.-]/g, '');
      if (!cleaned || cleaned === '-' || cleaned === '.') return null;
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  function isEstimated(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const flag = pickFirst(obj, ['is_estimated', 'estimated', 'price_estimated']);
    if (flag === true || flag === 1 || flag === 'true' || flag === 'yes') return true;
    if (obj.price_known === false) return true;
    if (obj.prices_confirmed === false || obj.confirmed === false) return true;
    const source = String(pickFirst(obj, ['price_source', 'priceSource', 'pricing_source']) || '').toLowerCase();
    if (/(estimat|demo|fallback|approx|unknown|manual)/.test(source)) return true;
    const label = String(pickFirst(obj, ['price_status', 'pricing_status', 'amount_status']) || '').toLowerCase();
    return label.includes('estimat') || label.includes('unconfirmed') || label.includes('draft');
  }

  function toDate(value) {
    if (value === undefined || value === null || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        const ms = numeric < 1e12 ? numeric * 1000 : numeric;
        const fromNumber = new Date(ms);
        if (!Number.isNaN(fromNumber.getTime())) return fromNumber;
      }
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function formatDateTime(value) {
    const date = toDate(value);
    if (!date) return 'Not recorded';
    try {
      return date.toLocaleString([], {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return date.toISOString();
    }
  }

  function formatShortTime(value) {
    const date = toDate(value);
    if (!date) return '';
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    try {
      return sameDay
        ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : date.toLocaleDateString([], { day: 'numeric', month: 'short' });
    } catch {
      return '';
    }
  }

  function formatInr(value) {
    const numeric = numberFrom(value);
    if (numeric === null) return '';
    try {
      return new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: 'INR',
        maximumFractionDigits: 2
      }).format(numeric);
    } catch {
      return `₹${numeric.toFixed(2)}`;
    }
  }

  function safeSameOriginUrl(value) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return null;
    try {
      const url = new URL(raw, window.location.origin);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (url.origin !== window.location.origin) return null;
      if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
      return url.href;
    } catch {
      return null;
    }
  }

  async function responseErrorMessage(res, fallback) {
    try {
      const data = await res.json();
      return data?.message || data?.error || fallback;
    } catch {
      return fallback;
    }
  }

  function getStatusInfo(rawStatus) {
    const raw = String(rawStatus || '').trim();
    const key = raw.toLowerCase();
    const words = key.replace(/[._/-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!words) return { label: 'Unknown', tone: 'muted', key: 'unknown' };
    if (/\b(failed|failure|error|declined|rejected|exception|unpaid)\b/.test(words) || /not paid/.test(words)) {
      return { label: humanizeToken(key), tone: 'danger', key: 'failed' };
    }
    if (/\b(cancelled|canceled|void|expired|abandoned)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'danger', key: 'cancelled' };
    }
    if (/\b(stalled|retry|retrying|attention|blocked|hold|paused)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'warning', key: 'stalled' };
    }
    if (/\b(clarification|clarify|clarifications|review|manual|incomplete)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'warning', key: 'stalled' };
    }
    if (/\b(completed|complete|delivered|paid|fulfilled|success|done|closed|confirmed|settled)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'success', key: 'done' };
    }
    if (/\b(shipped|dispatch|dispatched|packed|packing|processing|queued|placed|out for delivery)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'info', key: 'processing' };
    }
    if (/\b(pending|awaiting|new|open|draft|created|received|review)\b/.test(words)) {
      return { label: humanizeToken(key), tone: 'warning', key: 'pending' };
    }
    return { label: humanizeToken(key), tone: 'muted', key: 'other' };
  }

  function orderStatusRaw(order) {
    const value = pickFirst(order, [
      'status',
      'state',
      'processing_status',
      'pipeline_status',
      'order_status',
      'fulfillment_status'
    ]);
    return value === undefined ? 'unknown' : value;
  }

  function isOrderRetryable(order, statusInfo) {
    if (!order || typeof order !== 'object') return false;
    const info = statusInfo || getStatusInfo(orderStatusRaw(order));
    if (info.key === 'done' || info.key === 'cancelled' || info.key === 'processing') return false;
    if (info.key === 'failed' || info.key === 'stalled') return true;
    const raw = String(orderStatusRaw(order)).toLowerCase();
    if (/(fail|error|stall|retry)/.test(raw)) return true;
    return order.retryable === true || order.can_retry === true;
  }

  function orderCustomerId(order) {
    return String(pickFirst(order, ['customer_wa_id', 'wa_id', 'customer_id', 'phone_number', 'customer_phone']) || '');
  }

  function orderCustomerLabel(order) {
    const name = String(pickFirst(order, ['customer_name', 'name', 'contact_name']) || '');
    const waId = orderCustomerId(order);
    if (name && waId) return `${name} · ${waId}`;
    return name || waId;
  }

  function orderTotalInfo(order) {
    const paise = numberFrom(pickFirst(order, [
      'total_paise',
      'grand_total_paise',
      'amount_paise',
      'total_amount_paise'
    ]));
    if (paise !== null) {
      return {
        amount: paise / 100,
        text: formatInr(paise / 100),
        estimated: isEstimated(order),
        source: 'paise'
      };
    }
    const rupees = numberFrom(pickFirst(order, [
      'grand_total',
      'total',
      'total_amount',
      'amount',
      'order_total'
    ]));
    if (rupees !== null) {
      return {
        amount: rupees,
        text: formatInr(rupees),
        estimated: isEstimated(order),
        source: 'rupees'
      };
    }
    return null;
  }

  function orderTotalDisplay(order, items) {
    const total = orderTotalInfo(order);
    if (!total) return null;
    const itemList = Array.isArray(items) ? items : asArray(order && order.items);
    const anyEstimatedItem = itemList.some(item => orderItemPriceInfo(item, order).estimated);
    const estimated = Boolean(total.estimated) || anyEstimatedItem;
    let knownLabel = 'Order total';
    if (!estimated) {
      const sources = itemList
        .map(item => String(pickFirst(item, ['price_source', 'priceSource', 'pricing_source']) || '').toLowerCase())
        .filter(Boolean);
      if (sources.some(source => source.includes('catalog'))) {
        knownLabel = 'Catalog total';
      } else if (order && (
        order.demo_flag === true || order.demo_flag === 1 || order.demo_flag === '1' || order.demo === true
      )) {
        knownLabel = 'Demo total';
      }
    }
    return Object.assign({}, total, { estimated, knownLabel });
  }

  function orderItemName(item) {
    const name = pickFirst(item, [
      'name',
      'title',
      'product_name',
      'description',
      'label',
      'sku'
    ]);
    return String(name || 'Item');
  }

  function orderItemPriceInfo(item, order) {
    const quantity = numberFrom(pickFirst(item, ['quantity', 'qty', 'count', 'units'])) || 1;
    const unitPaise = numberFrom(pickFirst(item, [
      'unit_price_paise',
      'price_paise',
      'unit_amount_paise',
      'rate_paise'
    ]));
    const linePaise = numberFrom(pickFirst(item, [
      'line_total_paise',
      'total_paise',
      'amount_paise',
      'subtotal_paise'
    ]));
    const unitRupees = numberFrom(pickFirst(item, ['unit_price', 'price', 'rate']));
    const lineRupees = numberFrom(pickFirst(item, ['line_total', 'total', 'amount', 'subtotal']));

    let unitAmount = null;
    if (unitPaise !== null) unitAmount = unitPaise / 100;
    else if (unitRupees !== null) unitAmount = unitRupees;

    let lineAmount = null;
    if (linePaise !== null) lineAmount = linePaise / 100;
    else if (lineRupees !== null) lineAmount = lineRupees;

    let computedFromUnit = false;
    if (lineAmount === null && unitAmount !== null) {
      lineAmount = unitAmount * quantity;
      computedFromUnit = true;
    }

    const estimated = isEstimated(item) || isEstimated(order) || computedFromUnit;
    return {
      quantity,
      unitAmount,
      lineAmount,
      estimated,
      hasPrice: lineAmount !== null
    };
  }

  function makePriceTag(estimated, knownLabel = 'Known') {
    const label = estimated ? 'Estimated' : knownLabel;
    const tag = document.createElement('span');
    tag.className = `price-tag ${estimated ? 'estimated' : 'known'}`;
    tag.textContent = label;
    tag.title = estimated
      ? 'Estimated amount. Confirm this against the bill.'
      : `${label} taken from the order record. Confirm this against the bill.`;
    return tag;
  }

  function makeStatusPill(rawStatus) {
    const info = getStatusInfo(rawStatus);
    const pill = document.createElement('span');
    pill.className = 'status-pill';
    pill.dataset.tone = info.tone;
    pill.textContent = info.label;
    return pill;
  }

  // =========================================================================
  // ORDERS INBOX
  // =========================================================================

  function setOrdersError(message) {
    ordersLoadError = message || '';
    if (!ordersErrorEl) return;
    ordersErrorEl.textContent = ordersLoadError;
    ordersErrorEl.style.display = ordersLoadError ? 'block' : 'none';
  }

  function updateOrdersBadge() {
    if (!badgeOrdersCountEl) return;
    const attentionCount = currentOrders.filter(order => {
      const info = getStatusInfo(orderStatusRaw(order));
      return (info.tone === 'danger' || info.tone === 'warning') && isOrderRetryable(order, info);
    }).length;
    badgeOrdersCountEl.textContent = attentionCount > 99 ? '99+' : String(attentionCount);
    badgeOrdersCountEl.hidden = attentionCount === 0;
  }

  function orderFilterBucket(order) {
    const info = getStatusInfo(orderStatusRaw(order));
    if (info.tone === 'danger') return 'failed';
    if (info.tone === 'success') return 'done';
    return 'processing';
  }

  function renderOrdersList() {
    if (!ordersListEl) return;
    const focusedOrderId = ordersListEl.contains(document.activeElement)
      ? (document.activeElement?.dataset?.orderId || '')
      : '';
    const query = (inputOrderSearchEl?.value || '').trim().toLowerCase();
    const filtered = currentOrders.filter(order => {
      if (ordersFilter !== 'all' && orderFilterBucket(order) !== ordersFilter) return false;
      if (!query) return true;
      const itemNames = asArray(order.items)
        .map(item => pickFirst(item, ['name', 'title', 'product_name', 'description', 'sku']) || '')
        .join(' ');
      const haystack = [
        order.id,
        order.order_number,
        order.invoice_number,
        orderStatusRaw(order),
        orderCustomerLabel(order),
        itemNames,
        pickFirst(order, ['error', 'error_message', 'last_error', 'failure_reason']) || ''
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    });

    ordersListEl.replaceChildren();

    if (currentOrders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'orders-empty';
      if (ordersLoading) empty.textContent = 'Loading orders…';
      else if (ordersLoadError) empty.textContent = 'Orders could not be loaded. Use Refresh to try again.';
      else empty.textContent = 'No orders yet. Automation-created orders will appear here.';
      ordersListEl.appendChild(empty);
      return;
    }

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'orders-empty';
      empty.textContent = 'No orders match this filter or search.';
      ordersListEl.appendChild(empty);
      return;
    }

    filtered.forEach(order => {
      const orderId = String(order.id ?? '');
      const statusInfo = getStatusInfo(orderStatusRaw(order));
      const total = orderTotalDisplay(order);
      const items = asArray(order.items);
      const firstItem = items.length ? orderItemName(items[0]) : '';
      const failure = String(pickFirst(order, ['error', 'error_message', 'last_error', 'failure_reason']) || '');

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'order-row';
      row.dataset.orderId = orderId;
      row.setAttribute('aria-pressed', activeOrder && String(activeOrder.id) === orderId ? 'true' : 'false');
      row.setAttribute('aria-label', `Order ${orderId || 'unknown'}, ${statusInfo.label}`);

      const top = document.createElement('div');
      top.className = 'order-row-top';
      const idEl = document.createElement('span');
      idEl.className = 'order-row-id';
      idEl.textContent = orderId ? `Order #${orderId}` : 'Order';
      idEl.title = orderId;
      const timeEl = document.createElement('span');
      timeEl.className = 'order-row-time';
      timeEl.textContent = formatShortTime(pickFirst(order, ['created_at', 'createdAt', 'created', 'timestamp']));
      top.append(idEl, timeEl);

      const meta = document.createElement('div');
      meta.className = 'order-row-meta';
      const customerEl = document.createElement('span');
      customerEl.className = 'order-row-customer';
      customerEl.textContent = orderCustomerLabel(order) || 'Customer not recorded';
      customerEl.title = customerEl.textContent;
      meta.appendChild(customerEl);

      if (total) {
        const totalWrap = document.createElement('span');
        totalWrap.className = 'order-row-total';
        totalWrap.textContent = total.text;
        if (total.estimated) totalWrap.appendChild(makePriceTag(true));
        meta.appendChild(totalWrap);
      } else {
        const totalWrap = document.createElement('span');
        totalWrap.className = 'order-row-total';
        totalWrap.textContent = 'No total';
        meta.appendChild(totalWrap);
      }

      const sub = document.createElement('div');
      sub.className = 'order-row-sub';
      if (failure) {
        sub.textContent = `Error: ${failure}`;
      } else if (items.length) {
        sub.textContent = `${items.length} item${items.length === 1 ? '' : 's'}${firstItem ? ` · ${firstItem}` : ''}`;
      } else {
        sub.textContent = 'Open to load line items and events';
      }

      const statusRow = document.createElement('div');
      statusRow.className = 'order-row-meta';
      statusRow.appendChild(makeStatusPill(orderStatusRaw(order)));
      const stateLabel = document.createElement('span');
      stateLabel.className = 'order-row-sub';
      stateLabel.textContent = String(pickFirst(order, ['payment_status', 'payment_state']) || '');
      statusRow.appendChild(stateLabel);

      row.append(top, meta, statusRow, sub);
      row.addEventListener('click', () => selectOrder(orderId));
      ordersListEl.appendChild(row);
    });

    if (focusedOrderId) {
      const rows = ordersListEl.querySelectorAll('.order-row');
      for (const row of rows) {
        if (row.dataset.orderId === focusedOrderId) {
          try {
            row.focus({ preventScroll: true });
          } catch {
            row.focus();
          }
          break;
        }
      }
    }
  }

  async function loadOrders(options = {}) {
    if (!isAuthenticated) return false;
    const silent = options.silent === true;
    const seq = ++ordersRequestSeq;
    if (!silent) {
      ordersLoading = true;
      setOrdersError('');
      renderOrdersList();
    }

    try {
      const res = await fetch('/api/orders');
      if (seq !== ordersRequestSeq) return false;
      if (!res.ok) {
        throw new Error(await responseErrorMessage(res, `Could not load orders (${res.status}).`));
      }
      const data = await res.json().catch(() => ({}));
      if (!isAuthenticated) return false;
      currentOrders = Array.isArray(data.orders) ? data.orders.filter(order => order && typeof order === 'object') : [];
      ordersLoading = false;
      setOrdersError('');
      updateOrdersBadge();
      renderOrdersList();
      return true;
    } catch (err) {
      if (seq !== ordersRequestSeq) return false;
      ordersLoading = false;
      if (!isAuthenticated) return false;
      setOrdersError(err.message || 'Could not load orders.');
      renderOrdersList();
      return false;
    }
  }

  async function loadOrderDetail(orderId, options = {}) {
    if (!isAuthenticated || !orderId) return false;
    const silent = options.silent === true;
    const seq = ++orderDetailRequestSeq;
    orderDetailLoading = true;
    if (!silent) {
      orderActionError = '';
      orderActionMessage = '';
    }
    renderOrderDetail();

    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(String(orderId))}`);
      if (seq !== orderDetailRequestSeq) return false;
      if (!res.ok) {
        throw new Error(await responseErrorMessage(res, `Could not load order details (${res.status}).`));
      }
      const data = await res.json().catch(() => ({}));
      if (!isAuthenticated) return false;

      const rawOrder = (data && typeof data.order === 'object' && data.order)
        ? data.order
        : ((data && (data.id || data.status || data.state)) ? data : (activeOrder || {}));
      const normalizedOrder = Object.assign({}, activeOrder || {}, rawOrder || {});
      if (!normalizedOrder.id && orderId) normalizedOrder.id = orderId;

      activeOrder = normalizedOrder;
      activeOrderDetail = {
        order: normalizedOrder,
        items: asArray(data.items !== undefined ? data.items : normalizedOrder.items),
        events: asArray(data.events !== undefined ? data.events : normalizedOrder.events),
        outbound_messages: Array.isArray(data.outbound_messages) ? data.outbound_messages : null,
        bill_url: pickFirst(data, ['bill_url', 'billUrl', 'invoice_url']) ||
          pickFirst(normalizedOrder, ['bill_url', 'billUrl', 'invoice_url'])
      };

      const existingIndex = currentOrders.findIndex(order => String(order.id) === String(normalizedOrder.id));
      if (existingIndex === -1) {
        currentOrders = [normalizedOrder, ...currentOrders];
      } else {
        currentOrders = currentOrders.map((order, index) => index === existingIndex ? normalizedOrder : order);
      }

      orderDetailLoading = false;
      updateOrdersBadge();
      renderOrdersList();
      renderOrderDetail();
      if (!silent && window.innerWidth <= 900 && orderDetailTitleEl) {
        orderDetailTitleEl.focus();
      }
      return true;
    } catch (err) {
      if (seq !== orderDetailRequestSeq) return false;
      orderDetailLoading = false;
      if (!isAuthenticated) return false;
      orderActionError = err.message || 'Could not load order details.';
      orderActionMessage = '';
      renderOrderDetail();
      return false;
    }
  }

  async function selectOrder(orderId) {
    const id = String(orderId || '').trim();
    if (!id) return false;
    activeOrder = currentOrders.find(order => String(order.id) === id) || { id };
    activeOrderDetail = activeOrder.items ? {
      order: activeOrder,
      items: asArray(activeOrder.items),
      events: asArray(activeOrder.events),
      bill_url: pickFirst(activeOrder, ['bill_url', 'billUrl', 'invoice_url'])
    } : null;
    orderActionError = '';
    orderActionMessage = '';
    if (ordersViewEl) ordersViewEl.classList.add('order-detail-open');
    renderOrdersList();
    renderOrderDetail();
    return await loadOrderDetail(id, { silent: false });
  }

  function addSummaryItem(label, value, extraNode) {
    if (!orderSummaryGridEl) return;
    const item = document.createElement('div');
    item.className = 'order-summary-item';
    const labelEl = document.createElement('span');
    labelEl.className = 'order-summary-label';
    labelEl.textContent = label;
    const valueEl = document.createElement('span');
    valueEl.className = 'order-summary-value';
    valueEl.textContent = value || 'Not recorded';
    if (extraNode) valueEl.appendChild(extraNode);
    item.append(labelEl, valueEl);
    orderSummaryGridEl.appendChild(item);
  }

  function renderOrderDetail() {
    if (!orderDetailContentEl) return;
    const hasOrder = Boolean(activeOrder);
    if (orderDetailEmptyEl) orderDetailEmptyEl.style.display = hasOrder ? 'none' : 'block';
    orderDetailContentEl.style.display = hasOrder ? 'flex' : 'none';
    if (!hasOrder) return;

    const order = (activeOrderDetail && activeOrderDetail.order) || activeOrder;
    const orderId = String(order.id ?? activeOrder.id ?? '');
    const items = asArray(activeOrderDetail ? activeOrderDetail.items : order.items);
    const events = asArray(activeOrderDetail ? activeOrderDetail.events : order.events);
    const statusInfo = getStatusInfo(orderStatusRaw(order));
    const total = orderTotalDisplay(order, items);

    if (orderDetailTitleEl) orderDetailTitleEl.textContent = orderId ? `Order #${orderId}` : 'Order';
    if (orderDetailStatusEl) {
      orderDetailStatusEl.textContent = statusInfo.label;
      orderDetailStatusEl.dataset.tone = statusInfo.tone;
    }
    if (orderDetailSubEl) {
      const created = pickFirst(order, ['created_at', 'createdAt', 'created', 'timestamp']);
      const pieces = [];
      if (created) pieces.push(`Created ${formatDateTime(created)}`);
      if (orderId) pieces.push(`ID ${orderId}`);
      const customer = orderCustomerId(order);
      if (customer && !pieces.some(piece => piece.includes(customer))) pieces.push(customer);
      orderDetailSubEl.textContent = pieces.join(' · ') || 'Order details';
    }

    const billUrl = safeSameOriginUrl(
      (activeOrderDetail && activeOrderDetail.bill_url) ||
      pickFirst(order, ['bill_url', 'billUrl', 'invoice_url'])
    );
    if (orderDetailBillEl) {
      if (billUrl) {
        orderDetailBillEl.href = billUrl;
        orderDetailBillEl.style.display = 'inline-flex';
      } else {
        orderDetailBillEl.removeAttribute('href');
        orderDetailBillEl.style.display = 'none';
      }
    }

    const retryable = isOrderRetryable(order, statusInfo);
    if (btnOrderRetryEl) {
      btnOrderRetryEl.style.display = retryable ? 'inline-flex' : 'none';
      btnOrderRetryEl.disabled = orderActionInFlight;
      btnOrderRetryEl.textContent = orderActionInFlight ? 'Retrying…' : 'Retry processing';
    }

    if (orderSummaryGridEl) orderSummaryGridEl.replaceChildren();
    const customerLabel = orderCustomerLabel(order) || 'Not recorded';
    addSummaryItem('Customer', customerLabel);
    addSummaryItem('Created', formatDateTime(pickFirst(order, ['created_at', 'createdAt', 'created', 'timestamp'])));
    addSummaryItem('Processing status', statusInfo.label);
    if (total) {
      addSummaryItem('Total', total.text, makePriceTag(total.estimated, total.knownLabel));
    } else {
      addSummaryItem('Total', 'Not recorded');
    }
    const paymentStatus = pickFirst(order, ['payment_status', 'payment_state', 'paymentStatus']);
    if (paymentStatus !== undefined) {
      addSummaryItem('Payment', humanizeToken(String(paymentStatus)));
    }

    if (orderItemsListEl) {
      orderItemsListEl.replaceChildren();
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'orders-empty';
        empty.style.padding = '0.85rem';
        empty.textContent = 'No line items recorded.';
        orderItemsListEl.appendChild(empty);
      } else {
        items.forEach(item => {
          const priceInfo = orderItemPriceInfo(item, order);
          const row = document.createElement('div');
          row.className = 'order-item';

          const name = document.createElement('div');
          name.className = 'order-item-name';
          name.textContent = orderItemName(item);

          const amount = document.createElement('div');
          amount.className = 'order-item-amount';
          amount.textContent = priceInfo.hasPrice ? formatInr(priceInfo.lineAmount) : 'Price unavailable';
          if (priceInfo.hasPrice) amount.appendChild(makePriceTag(priceInfo.estimated));

          const qty = document.createElement('div');
          qty.className = 'order-item-qty';
          qty.textContent = `Qty ${priceInfo.quantity}` +
            (priceInfo.unitAmount !== null ? ` × ${formatInr(priceInfo.unitAmount)}` : '');

          row.append(name, amount, qty);
          const itemNote = pickFirst(item, ['note', 'notes', 'instructions', 'status']);
          if (itemNote) {
            const note = document.createElement('div');
            note.className = 'order-item-note';
            note.textContent = String(itemNote);
            row.appendChild(note);
          }
          orderItemsListEl.appendChild(row);
        });
      }
    }

    if (orderEventsListEl) {
      orderEventsListEl.replaceChildren();
      if (!events.length) {
        const empty = document.createElement('div');
        empty.className = 'orders-empty';
        empty.style.padding = '0.85rem 0';
        empty.textContent = 'No processing events recorded yet.';
        orderEventsListEl.appendChild(empty);
      } else {
        events.forEach(event => {
          if (!event || typeof event !== 'object') return;
          const eventRaw = pickFirst(event, [
            'status', 'state', 'event_type', 'eventType', 'type', 'event', 'name', 'title'
          ]) || '';
          const eventInfo = getStatusInfo(eventRaw);
          const level = String(pickFirst(event, ['tone', 'severity', 'level']) || '').toLowerCase();
          let tone = eventInfo.tone;
          if (/(error|fail|critical)/.test(level)) tone = 'danger';
          else if (/(warn|retry|hold|pause)/.test(level)) tone = 'warning';
          else if (/(info|notice)/.test(level)) tone = 'info';

          const row = document.createElement('div');
          row.className = 'order-event';
          const dot = document.createElement('span');
          dot.className = 'order-event-dot';
          dot.dataset.tone = tone;

          const content = document.createElement('div');
          const title = document.createElement('div');
          title.className = 'order-event-title';
          title.textContent = humanizeToken(String(pickFirst(event, [
            'title', 'name', 'event_type', 'eventType', 'event', 'type', 'status', 'state'
          ]) || 'Event'));
          content.appendChild(title);

          const message = pickFirst(event, ['message', 'description', 'detail', 'body', 'error_message', 'error']);
          const detailsText = summarizeDetails(event.details !== undefined ? event.details : event.details_json);
          const description = message !== undefined && String(message).trim()
            ? String(message)
            : detailsText;
          if (description) {
            const desc = document.createElement('div');
            desc.className = 'order-event-desc';
            desc.textContent = description;
            content.appendChild(desc);
          }

          const time = document.createElement('div');
          time.className = 'order-event-time';
          const timeValue = pickFirst(event, ['created_at', 'createdAt', 'at', 'timestamp', 'time']);
          time.textContent = formatShortTime(timeValue);
          time.title = formatDateTime(timeValue);

          row.append(dot, content, time);
          orderEventsListEl.appendChild(row);
        });
      }
    }

    renderOrderOutbound(activeOrderDetail && activeOrderDetail.outbound_messages);

    const anyEstimated = Boolean(total && total.estimated) ||
      items.some(item => isEstimated(item)) ||
      items.some(item => orderItemPriceInfo(item, order).estimated);
    if (orderDetailNoteEl) {
      orderDetailNoteEl.textContent = anyEstimated
        ? 'Amounts tagged Estimated are unconfirmed. This demo dashboard does not collect payment; confirm the final amount and bill with the store.'
        : 'No payment is collected by this dashboard. Confirm final amounts and the bill with the store before dispatch.';
    }

    if (orderDetailErrorEl) {
      orderDetailErrorEl.textContent = orderActionError || '';
      orderDetailErrorEl.style.display = orderActionError ? 'block' : 'none';
    }
    if (orderActionMsgEl) {
      const message = orderActionError ? '' : (orderActionMessage || (orderDetailLoading ? 'Loading order details…' : ''));
      orderActionMsgEl.textContent = message;
      orderActionMsgEl.style.display = message ? 'block' : 'none';
    }
  }

  function renderOrderOutbound(messages) {
    const list = document.getElementById('order-outbound-list');
    if (!list) return;
    list.replaceChildren();
    if (!Array.isArray(messages) || !messages.length) {
      const empty = document.createElement('div');
      empty.className = 'order-detail-note';
      empty.textContent = Array.isArray(messages)
        ? 'No WhatsApp messages recorded.'
        : 'Delivery information unavailable';
      list.appendChild(empty);
      return;
    }
    messages.forEach(message => {
      if (!message || typeof message !== 'object') return;
      const status = String(message.status || '').toLowerCase();
      const provider = String(message.provider_status || '').toLowerCase();
      let label = 'Delivery information unavailable';
      if (message.mock === true) label = 'Mock — not actually sent';
      else if (status === 'uncertain') label = 'Delivery unknown — review required';
      else if (status === 'failed' || provider === 'failed') label = 'Failed to send';
      else if (provider === 'read') label = 'Read on WhatsApp';
      else if (provider === 'delivered') label = 'Delivered on WhatsApp';
      else if (provider === 'accepted') label = 'Accepted by provider';
      else if (provider === 'sent') label = 'Sent by provider — delivery not confirmed';
      else if (status === 'pending') label = 'Pending — not yet sent';
      else if (status === 'sending') label = 'Sending — delivery not confirmed';
      else if (status === 'sent') label = 'Submitted — delivery not confirmed';

      const row = document.createElement('div');
      row.className = 'order-detail-note';
      const title = document.createElement('strong');
      title.textContent = label;
      row.appendChild(title);
      const metadata = document.createElement('div');
      metadata.textContent = [
        message.id != null ? `Message ${String(message.id)}` : '',
        status ? `Outbox: ${status}` : '',
        provider ? `Provider: ${provider}` : '',
        message.created_at != null ? `Created ${formatDateTime(message.created_at)}` : '',
        message.updated_at != null ? `Updated ${formatDateTime(message.updated_at)}` : ''
      ].filter(Boolean).join(' · ');
      row.appendChild(metadata);
      if (message.last_error) {
        const error = document.createElement('div');
        error.textContent = `Error: ${String(message.last_error)}`;
        row.appendChild(error);
      }
      list.appendChild(row);
    });
  }

  async function retryActiveOrder() {
    if (!activeOrder || !activeOrder.id || orderActionInFlight) return false;
    const id = String(activeOrder.id);
    orderActionInFlight = true;
    orderActionError = '';
    orderActionMessage = '';
    renderOrderDetail();

    try {
      const res = await nativeFetch(`/api/orders/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      if (!res.ok) {
        throw new Error(await responseErrorMessage(res, `Retry failed (${res.status}).`));
      }
      orderActionMessage = 'Retry requested. Refreshing processing status…';
      await loadOrderDetail(id, { silent: true });
      await loadOrders({ silent: true });
      return true;
    } catch (err) {
      orderActionError = err.message || 'Retry failed.';
      orderActionMessage = '';
      return false;
    } finally {
      orderActionInFlight = false;
      renderOrderDetail();
    }
  }

  // =========================================================================
  // AUTOMATION STATUS
  // =========================================================================

  function describeAutomationStatus() {
    const status = automationStatus;
    if (!status) {
      return {
        tone: automationStatusError ? 'danger' : 'muted',
        label: automationStatusError ? 'Automation: unavailable' : 'Automation: checking…',
        canToggle: false,
        paused: false,
        buttonLabel: 'Pause automation',
        title: automationStatusError || 'Automation status is loading.'
      };
    }

    const rawState = String(pickFirst(status, ['state', 'status']) || '').toLowerCase();
    const paused = status.paused === true || status.is_paused === true || rawState === 'paused';
    const configured = status.configured !== false && status.is_configured !== false;
    const enabled = status.enabled !== false && status.is_enabled !== false && status.enabled !== 0;

    if (!configured) {
      return {
        tone: 'danger',
        label: 'Automation: not configured',
        canToggle: false,
        paused,
        buttonLabel: 'Pause automation',
        title: 'Automation configuration is incomplete on the server.'
      };
    }
    if (paused) {
      return {
        tone: 'warning',
        label: 'Automation: paused',
        canToggle: true,
        paused: true,
        buttonLabel: 'Resume automation',
        title: 'Resume automatic order processing.'
      };
    }
    if (!enabled) {
      return {
        tone: 'muted',
        label: 'Automation: disabled',
        canToggle: false,
        paused: false,
        buttonLabel: 'Pause automation',
        title: 'Automation is disabled on the server.'
      };
    }
    return {
      tone: 'success',
      label: 'Automation: running',
      canToggle: true,
      paused: false,
      buttonLabel: 'Pause automation',
      title: 'Pause automatic order processing. Existing orders are kept.'
    };
  }

  function renderAutomationStatus() {
    const state = describeAutomationStatus();
    if (automationPillEl) automationPillEl.dataset.tone = state.tone;
    if (automationPillTextEl) automationPillTextEl.textContent = state.label;
    if (btnAutomationPauseEl) {
      btnAutomationPauseEl.textContent = automationBusy
        ? (state.paused ? 'Resuming…' : 'Pausing…')
        : state.buttonLabel;
      btnAutomationPauseEl.disabled = automationBusy || !state.canToggle;
      btnAutomationPauseEl.title = state.title;
    }
    if (automationMsgEl) {
      const message = automationActionMessage || automationStatusError;
      automationMsgEl.textContent = message;
      automationMsgEl.style.display = message ? 'inline' : 'none';
      automationMsgEl.classList.toggle('error', !automationActionMessage && Boolean(automationStatusError));
    }
  }

  async function loadAutomationStatus() {
    if (!isAuthenticated) return false;
    try {
      const res = await fetch('/api/automation/status');
      if (!res.ok) {
        throw new Error(await responseErrorMessage(res, `Automation status unavailable (${res.status}).`));
      }
      const data = await res.json().catch(() => ({}));
      if (!isAuthenticated) return false;
      automationStatus = data && typeof data === 'object' ? data : {};
      automationStatusError = '';
      renderAutomationStatus();
      return true;
    } catch (err) {
      if (!isAuthenticated) return false;
      automationStatusError = err.message || 'Automation status unavailable.';
      renderAutomationStatus();
      return false;
    }
  }

  async function toggleAutomationPause() {
    if (!automationStatus || automationBusy) return false;
    const state = describeAutomationStatus();
    if (!state.canToggle) return false;

    const nextPaused = !state.paused;
    automationBusy = true;
    automationActionMessage = '';
    automationStatusError = '';
    renderAutomationStatus();

    try {
      const res = await nativeFetch('/api/automation/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: nextPaused })
      });
      if (!res.ok) {
        throw new Error(await responseErrorMessage(res, `Could not ${nextPaused ? 'pause' : 'resume'} automation (${res.status}).`));
      }
      const data = await res.json().catch(() => ({}));
      automationStatus = Object.assign({}, automationStatus, {
        paused: typeof data.paused === 'boolean' ? data.paused : nextPaused
      });
      if (typeof data.enabled === 'boolean') automationStatus.enabled = data.enabled;
      automationActionMessage = nextPaused ? 'Automation paused.' : 'Automation resumed.';
      await loadAutomationStatus();
      return true;
    } catch (err) {
      automationStatusError = err.message || 'Automation update failed.';
      automationActionMessage = '';
      return false;
    } finally {
      automationBusy = false;
      renderAutomationStatus();
    }
  }

  function resetOrdersState() {
    currentOrders = [];
    activeOrder = null;
    activeOrderDetail = null;
    ordersFilter = 'all';
    ordersLoading = false;
    ordersLoadError = '';
    orderDetailLoading = false;
    orderActionInFlight = false;
    orderActionMessage = '';
    orderActionError = '';
    automationStatus = null;
    automationStatusError = '';
    automationBusy = false;
    automationActionMessage = '';
    if (ordersViewEl) ordersViewEl.classList.remove('order-detail-open');
    if (ordersListEl) ordersListEl.replaceChildren();
    if (ordersErrorEl) {
      ordersErrorEl.textContent = '';
      ordersErrorEl.style.display = 'none';
    }
    if (orderDetailContentEl) orderDetailContentEl.style.display = 'none';
    if (orderDetailEmptyEl) orderDetailEmptyEl.style.display = 'block';
    renderAutomationStatus();
    updateOrdersBadge();
  }

  // =========================================================================
  // NOTIFICATION CENTRE
  // =========================================================================

  function notificationAccountKey() {
    return normalizeAccountEmail(currentAccountEmail) || 'anonymous';
  }

  function notificationStorageKey(accountKey) {
    return `${NOTIF_STORAGE_PREFIX}${encodeURIComponent(accountKey || notificationAccountKey())}`;
  }

  function notificationEventKey(event, index = 0) {
    const id = pickFirst(event, ['id', 'event_id', 'notification_id', 'key', 'cursor', 'cursor_id', 'cursorId']);
    if (id !== undefined) return `id:${String(id)}`;
    const signature = [
      pickFirst(event, ['event_type', 'eventType', 'type', 'event', 'kind']) || '',
      pickFirst(event, ['created_at', 'createdAt', 'timestamp', 'at', 'time']) || '',
      pickFirst(event, ['order_id', 'orderId']) || '',
      pickFirst(event, ['entity_id', 'entityId']) || '',
      pickFirst(event, ['title', 'message', 'description', 'detail', 'body']) || ''
    ].join('|');
    return `${signature}|${index}`;
  }

  function sanitizeNotificationEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowed = [
      'id', 'event_id', 'notification_id', 'key', 'cursor', 'cursor_id', 'cursorId',
      'type', 'event', 'kind', 'event_type', 'eventType', 'title', 'subject', 'name',
      'message', 'description', 'detail', 'body', 'error', 'details_text', 'detailsText',
      'order_id', 'orderId', 'entity_id', 'entityId', 'entity_type', 'entityType',
      'customer_wa_id', 'customerWaId',
      'created_at', 'createdAt', 'timestamp', 'at', 'time',
      'severity', 'level', 'status', 'state'
    ];
    const clean = {};
    allowed.forEach(key => {
      const value = raw[key];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        clean[key] = value;
      }
    });

    const detailsText = summarizeDetails(raw.details !== undefined ? raw.details : raw.details_json);
    if (detailsText) clean.details_text = detailsText;

    if (!Object.keys(clean).length) return null;
    return clean;
  }

  function notificationOrderId(event) {
    const direct = pickFirst(event, ['order_id', 'orderId']);
    if (direct !== undefined && direct !== null && String(direct).trim()) return String(direct);
    const entityType = String(pickFirst(event, ['entity_type', 'entityType']) || '').toLowerCase();
    const entityId = pickFirst(event, ['entity_id', 'entityId']);
    if ((!entityType || entityType === 'order') && entityId !== undefined && entityId !== null && String(entityId).trim()) {
      return String(entityId);
    }
    return '';
  }

  function notificationTitle(event) {
    const explicit = pickFirst(event, ['title', 'subject', 'name']);
    if (explicit !== undefined) return String(explicit);
    const type = pickFirst(event, ['event_type', 'eventType', 'type', 'event', 'kind', 'status', 'state']);
    if (type !== undefined) return humanizeToken(String(type).replace(/[\/]+/g, ' '));
    return 'Automation event';
  }

  function notificationMessage(event) {
    const message = pickFirst(event, ['message', 'description', 'detail', 'body', 'error', 'details_text', 'detailsText']);
    return message === undefined ? '' : String(message);
  }

  function notificationTone(event) {
    const level = String(pickFirst(event, ['severity', 'level', 'tone']) || '').toLowerCase();
    if (/(error|fail|critical)/.test(level)) return 'danger';
    if (/(warn|retry|hold|pause)/.test(level)) return 'warning';
    if (/(info|notice)/.test(level)) return 'info';
    const type = String(pickFirst(event, ['event_type', 'eventType', 'type', 'event', 'kind']) || '').toLowerCase();
    if (/(fail|error|reject|cancel)/.test(type)) return 'danger';
    if (/(review|clarification|pause|retry|hold|warn)/.test(type)) return 'warning';
    const status = pickFirst(event, ['status', 'state', 'type', 'event', 'event_type', 'eventType']);
    return status === undefined ? 'muted' : getStatusInfo(status).tone;
  }

  function persistNotificationState() {
    if (!notifStateAccountKey) return;
    try {
      localStorage.setItem(notificationStorageKey(notifStateAccountKey), JSON.stringify({
        cursor: notifCursor,
        readCursor: notifReadCursor,
        events: notifEvents.slice(-NOTIF_MAX_EVENTS),
        readIds: Array.from(notifReadIds).slice(-NOTIF_MAX_READ_IDS),
        browserAlerts: notifBrowserAlerts
      }));
    } catch {
      // Storage can be unavailable in private mode; notifications still work in memory.
    }
  }

  function loadNotificationState() {
    notifEvents = [];
    notifCursor = null;
    notifReadCursor = null;
    notifReadIds = new Set();
    notifBrowserAlerts = false;
    notifHasFetched = false;
    notifLastError = '';
    notifUnavailable = false;
    notifPollInFlight = false;
    notifActionMessage = '';

    if (!notifStateAccountKey) return;
    try {
      const raw = localStorage.getItem(notificationStorageKey(notifStateAccountKey));
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.cursor !== undefined && parsed.cursor !== null) notifCursor = parsed.cursor;
      if (parsed.readCursor !== undefined && parsed.readCursor !== null) notifReadCursor = parsed.readCursor;
      if (Array.isArray(parsed.events)) {
        notifEvents = parsed.events
          .filter(event => event && typeof event === 'object')
          .slice(-NOTIF_MAX_EVENTS)
          .map((event, index) => {
            const clean = sanitizeNotificationEvent(event) || {};
            clean._key = typeof event._key === 'string' ? event._key : notificationEventKey(clean, index);
            return clean;
          })
          .filter(event => Object.keys(event).length > 1);
      }
      if (Array.isArray(parsed.readIds)) {
        parsed.readIds.forEach(id => {
          if (typeof id === 'string') notifReadIds.add(id);
        });
      }
      if (parsed.browserAlerts === true && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        notifBrowserAlerts = true;
      }
    } catch {
      // Ignore malformed local state.
    }
  }

  function updateNotifBadge() {
    const unread = notifEvents.reduce((count, event) => {
      return count + (notifReadIds.has(event._key) ? 0 : 1);
    }, 0);
    if (notifUnreadBadgeEl) {
      notifUnreadBadgeEl.textContent = unread > 99 ? '99+' : String(unread);
      notifUnreadBadgeEl.hidden = unread === 0;
    }
    if (btnNotificationsEl) {
      btnNotificationsEl.setAttribute('aria-label', unread > 0 ? `Notifications, ${unread} unread` : 'Notifications');
    }
    if (notifReadStatusEl) {
      notifReadStatusEl.textContent = `${unread} unread`;
    }
  }

  function updateNotifToolbarState() {
    if (!btnNotifEnableEl) return;
    const supported = typeof Notification !== 'undefined';
    if (!supported) {
      btnNotifEnableEl.textContent = 'Browser alerts unavailable';
      btnNotifEnableEl.disabled = true;
      btnNotifEnableEl.setAttribute('aria-pressed', 'false');
      return;
    }
    if (Notification.permission === 'denied') {
      btnNotifEnableEl.textContent = 'Browser alerts blocked';
      btnNotifEnableEl.disabled = true;
      btnNotifEnableEl.setAttribute('aria-pressed', 'false');
      return;
    }
    btnNotifEnableEl.disabled = false;
    btnNotifEnableEl.setAttribute('aria-pressed', notifBrowserAlerts ? 'true' : 'false');
    btnNotifEnableEl.textContent = notifBrowserAlerts ? 'Browser alerts on' : 'Enable browser alerts';
    if (btnNotifMarkReadEl) {
      const unread = notifEvents.some(event => !notifReadIds.has(event._key));
      btnNotifMarkReadEl.disabled = !unread;
    }
  }

  function renderNotifications() {
    if (!notifListEl) return;
    const focusedKey = notifListEl.contains(document.activeElement)
      ? (document.activeElement?.dataset?.notifKey || '')
      : '';
    notifListEl.replaceChildren();
    const ordered = notifEvents.slice().reverse();

    if (notifEmptyEl) notifEmptyEl.style.display = ordered.length ? 'none' : 'block';

    ordered.forEach(event => {
      const item = document.createElement('div');
      item.className = 'notif-item' + (notifReadIds.has(event._key) ? '' : ' unread');
      item.dataset.notifKey = event._key;
      item.setAttribute('role', 'listitem');

      const dot = document.createElement('span');
      dot.className = 'notif-dot';
      dot.dataset.tone = notificationTone(event);

      const content = document.createElement('div');
      const top = document.createElement('div');
      top.className = 'notif-item-top';
      const title = document.createElement('div');
      title.className = 'notif-item-title';
      title.textContent = notificationTitle(event);
      const timeValue = pickFirst(event, ['created_at', 'createdAt', 'timestamp', 'at', 'time']);
      const time = document.createElement('span');
      time.className = 'notif-item-time';
      time.textContent = formatShortTime(timeValue);
      time.title = formatDateTime(timeValue);
      top.append(title, time);
      content.appendChild(top);

      const message = notificationMessage(event);
      if (message && message !== title.textContent) {
        const msg = document.createElement('div');
        msg.className = 'notif-item-msg';
        msg.textContent = message;
        content.appendChild(msg);
      }

      const orderId = notificationOrderId(event);
      if (orderId) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'notif-item-action';
        action.dataset.notifKey = event._key;
        action.textContent = 'View order';
        action.addEventListener('click', () => openOrderFromNotification(orderId));
        content.appendChild(action);
      }

      item.append(dot, content);
      notifListEl.appendChild(item);
    });

    if (focusedKey) {
      const candidates = notifListEl.querySelectorAll('[data-notif-key]');
      for (const candidate of candidates) {
        if (candidate.dataset.notifKey === focusedKey && typeof candidate.focus === 'function') {
          try {
            candidate.focus({ preventScroll: true });
          } catch {
            candidate.focus();
          }
          break;
        }
      }
    }

    if (notifErrorEl) {
      notifErrorEl.textContent = notifLastError || '';
      notifErrorEl.style.display = notifLastError ? 'block' : 'none';
    }
    if (notifActionMsgEl) {
      notifActionMsgEl.textContent = notifActionMessage || '';
      notifActionMsgEl.style.display = notifActionMessage ? 'block' : 'none';
    }
    if (notifPollStatusEl) {
      if (notifUnavailable) notifPollStatusEl.textContent = 'Notifications unavailable';
      else if (notifPollInFlight) notifPollStatusEl.textContent = 'Checking…';
      else if (notifLastError) notifPollStatusEl.textContent = 'Retrying automatically';
      else if (document.hidden) notifPollStatusEl.textContent = 'Paused while tab hidden';
      else notifPollStatusEl.textContent = 'Polling every 10s';
    }
    updateNotifToolbarState();
    updateNotifBadge();
  }

  function markNotificationsRead() {
    if (!notifEvents.length) {
      updateNotifBadge();
      return;
    }
    notifEvents.forEach(event => notifReadIds.add(event._key));
    if (notifCursor !== null && notifCursor !== undefined) notifReadCursor = notifCursor;
    if (notifReadIds.size > NOTIF_MAX_READ_IDS) {
      notifReadIds = new Set(Array.from(notifReadIds).slice(-NOTIF_MAX_READ_IDS));
    }
    persistNotificationState();
    updateNotifBadge();
    updateNotifToolbarState();
  }

  function mergeNotificationEvents(incoming, options = {}) {
    const wasFirstFetch = options.firstFetch === true;
    const knownKeys = new Set(notifEvents.map(event => event._key));
    const merged = notifEvents.slice();
    const newEvents = [];

    incoming.forEach((raw, index) => {
      const clean = sanitizeNotificationEvent(raw);
      if (!clean) return;
      const key = notificationEventKey(clean, index);
      if (knownKeys.has(key)) return;
      clean._key = key;
      knownKeys.add(key);
      merged.push(clean);
      newEvents.push(clean);
    });

    notifEvents = merged.slice(-NOTIF_MAX_EVENTS);
    if (notifPanelOpen) {
      newEvents.forEach(event => notifReadIds.add(event._key));
    }
    if (notifReadIds.size > NOTIF_MAX_READ_IDS) {
      notifReadIds = new Set(Array.from(notifReadIds).slice(-NOTIF_MAX_READ_IDS));
    }
    persistNotificationState();

    if (!wasFirstFetch && newEvents.length && notifBrowserAlerts && document.hidden) {
      showBrowserNotification(newEvents);
    }
    return newEvents;
  }

  function showBrowserNotification(events) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const first = events[0];
      const title = events.length === 1 ? notificationTitle(first) : `${events.length} new automation notifications`;
      const body = events.length === 1
        ? notificationMessage(first).slice(0, 180)
        : notificationTitle(first);
      new Notification(title, { body, tag: 'vydy-automation-notification' });
    } catch {
      // Browser notifications are optional; ignore platform restrictions.
    }
  }

  async function pollAdminEvents(options = {}) {
    if (!isAuthenticated) return false;
    if (!options.manual && (document.hidden || notifUnavailable)) return false;
    if (notifPollInFlight) return false;

    if (options.manual) {
      notifUnavailable = false;
      notifLastError = '';
    }
    notifPollInFlight = true;
    renderNotifications();

    try {
      const url = notifCursor !== null && notifCursor !== undefined && notifCursor !== ''
        ? `/api/admin/events?after=${encodeURIComponent(String(notifCursor))}`
        : '/api/admin/events';
      const res = await fetch(url);
      if (res.status === 403 || res.status === 404) {
        notifUnavailable = true;
        notifLastError = 'Notifications are not available for this account.';
        return false;
      }
      if (!res.ok) {
        notifLastError = await responseErrorMessage(res, `Could not load notifications (${res.status}).`);
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (!isAuthenticated) return false;

      const wasFirstFetch = !notifHasFetched;
      notifHasFetched = true;
      notifLastError = '';
      notifUnavailable = false;

      const nextCursor = pickFirst(data, ['cursor', 'next_cursor', 'nextCursor']);
      if (nextCursor !== undefined) notifCursor = nextCursor;

      mergeNotificationEvents(Array.isArray(data.events) ? data.events : [], { firstFetch: wasFirstFetch });
      return true;
    } catch (err) {
      if (!isAuthenticated) return false;
      notifLastError = `Notifications could not be refreshed: ${err.message}`;
      return false;
    } finally {
      notifPollInFlight = false;
      persistNotificationState();
      renderNotifications();
    }
  }

  function startNotificationPolling() {
    stopNotificationPolling();
    notifPollTimer = setInterval(() => {
      if (!isAuthenticated || document.hidden) return;
      pollAdminEvents();
    }, NOTIF_POLL_MS);
    if (!document.hidden) pollAdminEvents();
  }

  function stopNotificationPolling() {
    if (notifPollTimer) {
      clearInterval(notifPollTimer);
      notifPollTimer = null;
    }
  }

  function initializeNotificationSession() {
    const accountKey = notificationAccountKey();
    if (notifStateAccountKey !== accountKey) {
      notifStateAccountKey = accountKey;
      loadNotificationState();
    }
    renderNotifications();
  }

  function clearNotificationSession(removeStorage) {
    stopNotificationPolling();
    const accountKey = notifStateAccountKey;
    if (removeStorage && accountKey) {
      try {
        localStorage.removeItem(notificationStorageKey(accountKey));
      } catch {
        // Ignore storage restrictions.
      }
    }
    notifEvents = [];
    notifCursor = null;
    notifReadCursor = null;
    notifReadIds = new Set();
    notifStateAccountKey = null;
    notifHasFetched = false;
    notifLastError = '';
    notifUnavailable = false;
    notifPollInFlight = false;
    notifBrowserAlerts = false;
    notifActionMessage = '';
    renderNotifications();
  }

  async function openOrderFromNotification(orderId) {
    if (!orderId) return;
    closeNotificationPanel();
    if (activeView !== 'orders') switchView('orders');
    await loadOrders({ silent: true });
    await selectOrder(orderId);
  }

  function openNotificationPanel() {
    if (!isAuthenticated || !notificationPanelEl) return;
    notifLastFocusedEl = document.activeElement;
    notifActionMessage = '';
    notifPanelOpen = true;
    notificationPanelEl.style.display = 'flex';
    if (notifBackdropEl) notifBackdropEl.style.display = 'block';
    if (btnNotificationsEl) btnNotificationsEl.setAttribute('aria-expanded', 'true');
    markNotificationsRead();
    renderNotifications();
    if (!notifHasFetched && !notifUnavailable) pollAdminEvents();
    setTimeout(() => {
      try {
        (btnNotifCloseEl || notificationPanelEl).focus();
      } catch {
        // Ignore focus errors.
      }
    }, 0);
  }

  function closeNotificationPanel(restoreFocus = true) {
    if (!notificationPanelEl) return;
    const wasOpen = notifPanelOpen || notificationPanelEl.style.display !== 'none';
    notifPanelOpen = false;
    notificationPanelEl.style.display = 'none';
    if (notifBackdropEl) notifBackdropEl.style.display = 'none';
    if (btnNotificationsEl) btnNotificationsEl.setAttribute('aria-expanded', 'false');
    if (wasOpen && restoreFocus) {
      const target = notifLastFocusedEl && typeof notifLastFocusedEl.focus === 'function'
        ? notifLastFocusedEl
        : btnNotificationsEl;
      try {
        target.focus();
      } catch {
        // Ignore focus errors.
      }
    }
    notifLastFocusedEl = null;
  }

  function toggleNotificationPanel() {
    if (notifPanelOpen) closeNotificationPanel();
    else openNotificationPanel();
  }

  function handleNotificationPanelKeydown(event) {
    if (!notifPanelOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeNotificationPanel();
      return;
    }
    if (event.key !== 'Tab' || !notificationPanelEl) return;
    const focusable = Array.from(notificationPanelEl.querySelectorAll(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(element => element.offsetParent !== null || element === notificationPanelEl);
    if (!focusable.length) {
      event.preventDefault();
      notificationPanelEl.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function toggleBrowserAlerts() {
    if (!isAuthenticated) return false;
    if (typeof Notification === 'undefined') {
      notifActionMessage = 'Browser alerts are not supported in this browser.';
      renderNotifications();
      return false;
    }
    if (notifBrowserAlerts) {
      notifBrowserAlerts = false;
      notifActionMessage = 'Browser alerts turned off for this session.';
      persistNotificationState();
      renderNotifications();
      return true;
    }
    if (Notification.permission === 'denied') {
      notifActionMessage = 'Browser alerts are blocked in browser settings.';
      renderNotifications();
      return false;
    }

    try {
      let permission = Notification.permission;
      if (permission === 'default') {
        permission = await Notification.requestPermission();
      }
      notifBrowserAlerts = permission === 'granted';
      notifActionMessage = notifBrowserAlerts
        ? 'Browser alerts enabled.'
        : 'Browser alerts were not allowed.';
      persistNotificationState();
      renderNotifications();
      return notifBrowserAlerts;
    } catch (err) {
      notifActionMessage = `Browser alerts could not be enabled: ${err.message}`;
      renderNotifications();
      return false;
    }
  }

  // Load Conversations
  async function loadConversations() {
    try {
      const res = await fetch('/api/conversations');
      if (!res.ok) return;
      const data = await res.json();
      currentConversations = data.conversations || [];
      renderConversations();
    } catch (err) {
      console.warn('Failed to load conversations:', err);
    }
  }

  // Render Conversations
  function renderConversations() {
    if (!convListEl) return;
    convListEl.innerHTML = '';
    const filter = (inputSearchEl?.value || '').toLowerCase().trim();

    const filtered = currentConversations.filter(c =>
      (c.name || '').toLowerCase().includes(filter) ||
      c.phoneNumber.includes(filter) ||
      c.id.toLowerCase().includes(filter)
    );

    if (filtered.length === 0) {
      convListEl.innerHTML = '<div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">No active conversations yet.</div>';
      return;
    }

    filtered.forEach(c => {
      const item = document.createElement('div');
      item.id = `conv-${c.waId}`;
      item.className = `conv-item ${activeCustomer && activeCustomer.waId === c.waId ? 'active' : ''}`;

      const cswClass = c.csw.isActive ? 'csw-active' : 'csw-closed';
      const lastMsgText = c.lastMessage?.body || `[${c.lastMessage?.type || 'Message'}]`;

      const displayName = c.name || c.phoneNumber || 'User';
      let initials = getInitials(c.name);

      item.innerHTML = `
        <div class="conv-avatar">${escapeHtml(initials)}</div>
        <div class="conv-content">
          <div class="conv-header">
            <span class="conv-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
            <span class="conv-cust-id">${escapeHtml(c.id)}</span>
          </div>
          <div class="conv-snippet">${escapeHtml(lastMsgText)}</div>
          <div class="conv-footer">
            <span class="conv-csw ${cswClass}">${escapeHtml(c.csw.label)}</span>
          </div>
        </div>
      `;

      item.addEventListener('click', () => selectCustomer(c.waId));
      convListEl.appendChild(item);
    });
  }

  function getInitials(name) {
    if (!name) return 'WA';
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    if (words.length === 1 && words[0].length >= 2) return words[0].slice(0, 2).toUpperCase();
    return (words[0] || 'WA').slice(0, 1).toUpperCase();
  }

  // Select Customer & Load Messages
  async function selectCustomer(waId) {
    activeCustomer = currentConversations.find(c => c.waId === waId) || null;
    if (!activeCustomer) return false;

    renderConversations();
    setMobileView('chat', true);

    const headerAvatarEl = document.getElementById('chat-header-avatar');
    if (headerAvatarEl) headerAvatarEl.textContent = getInitials(activeCustomer.name);

    chatEmptyEl.style.display = 'none';
    chatHeaderEl.style.display = 'flex';
    messagesContainerEl.style.display = 'flex';
    composerPaneEl.style.display = 'flex';

    chatTitleNameEl.textContent = activeCustomer.name || activeCustomer.phoneNumber;

    // Subtitle formatted like WhatsApp status under contact name
    if (activeCustomer.csw.isActive) {
      chatTitleIdEl.innerHTML = `<span style="color:#25d366; font-weight:500;">Active window, ${activeCustomer.csw.remainingHours}h left</span>`;
    } else {
      chatTitleIdEl.innerHTML = `<span style="color:#f59e0b; font-weight:500;">Window closed (templates only)</span>`;
    }

    const cswClass = activeCustomer.csw.isActive ? 'csw-active' : 'csw-closed';
    chatCswPillEl.className = `conv-csw ${cswClass}`;
    chatCswPillEl.textContent = activeCustomer.csw.label;

    if (!activeCustomer.csw.isActive) {
      bannerCswClosedEl.style.display = 'flex';
      inputMsgEl.disabled = true;
      btnSendEl.disabled = true;
      inputMsgEl.placeholder = 'Customer service window closed (>24h).';
    } else {
      bannerCswClosedEl.style.display = 'none';
      inputMsgEl.disabled = false;
      btnSendEl.disabled = false;
      inputMsgEl.placeholder = 'Type a message or consultation reply...';
    }

    startCswCountdown(activeCustomer.csw.expiresAt);
    updateCustomerDrawerData();

    try {
      const res = await fetch(`/api/messages/${waId}`);
      if (res.ok) {
        const data = await res.json();
        currentMessages = data.messages || [];
        renderMessages();
      }
    } catch (err) {
      console.warn('Failed to load messages for', waId, err);
    }

    return true;
  }

  // CSW Countdown Clock for Drawer
  function startCswCountdown(expiresAt) {
    if (cswClockTimer) clearInterval(cswClockTimer);
    function tick() {
      const now = Math.floor(Date.now() / 1000);
      const remaining = Math.max(0, expiresAt - now);
      if (drawerCswClockEl) {
        if (remaining <= 0) {
          drawerCswClockEl.textContent = 'Window expired';
          drawerCswClockEl.style.color = '#f87171';
        } else {
          const hours = Math.floor(remaining / 3600);
          const mins = Math.floor((remaining % 3600) / 60);
          const secs = remaining % 60;
          drawerCswClockEl.textContent = `${hours}h ${mins}m ${secs}s remaining`;
          drawerCswClockEl.style.color = '#38bdf8';
        }
      }
    }
    tick();
    cswClockTimer = setInterval(tick, 1000);
  }

  // Render Messages with Rich PDF, Lightbox, and Audio Options
  function renderMessages() {
    if (!messagesContainerEl) return;
    messagesContainerEl.innerHTML = '';

    const filterText = (inputMsgSearchEl?.value || '').toLowerCase().trim();
    let matchCount = 0;

    if (currentMessages.length === 0) {
      messagesContainerEl.innerHTML = '<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; margin-top: 2rem;">No messages yet.</div>';
      return;
    }

    currentMessages.forEach(msg => {
      const isMatch = !filterText || (msg.body && msg.body.toLowerCase().includes(filterText)) || (msg.media_filename && msg.media_filename.toLowerCase().includes(filterText));
      if (isMatch && filterText) matchCount++;

      const row = document.createElement('div');
      row.id = `msg-${msg.id}`;
      row.className = `msg-row ${msg.direction}`;
      if (!isMatch && filterText) {
        row.style.opacity = '0.25';
      }

      let mediaHtml = '';
      if (msg.type === 'interactive' && msg.direction === 'outbound') {
        try {
          const payload = typeof msg.raw_payload === 'string' ? JSON.parse(msg.raw_payload) : msg.raw_payload;
          const interactive = payload?.interactive ?? payload?.whatsappMessage?.interactive;
          const action = interactive?.action;
          const labels = interactive?.type === 'button'
            ? (action?.buttons?.map(button => button?.reply?.title).filter(Boolean) || [])
            : interactive?.type === 'flow'
              ? (action?.parameters?.flow_cta ? [String(action.parameters.flow_cta)] : [])
              : (action?.sections?.flatMap(section => section.rows?.map(item => item?.title) || []).filter(Boolean) || []);
          if (labels.length) {
            mediaHtml = `<div style="display:flex;flex-wrap:wrap;gap:0.25rem;margin-top:0.35rem">${labels.map(label =>
              `<span class="media-action-pill">${escapeHtml(label)}</span>`
            ).join('')}</div>`;
          }
        } catch {
          // The message body remains visible if its payload is missing or malformed.
        }
      } else if (msg.status === 'media_capped_free_limit') {
        mediaHtml = `
          <div class="capped-alert-card">
            <strong>R2 Free Limit Reached - Media Capped</strong>
            <div>Media download was skipped to prevent billing. Conversation text is preserved.</div>
          </div>
        `;
      } else if (msg.media_url) {
        const isPdf = (msg.media_mime && msg.media_mime.includes('pdf')) || (msg.media_filename && msg.media_filename.toLowerCase().endsWith('.pdf'));
        const isImage = msg.media_mime ? msg.media_mime.startsWith('image/') : (msg.type === 'image' || (!isPdf && !msg.media_mime?.startsWith('audio/')));
        const isAudio = msg.media_mime ? msg.media_mime.startsWith('audio/') : (msg.type === 'audio');

        if (isImage) {
          mediaHtml = `
            <div class="media-card-wrap">
              <img src="${msg.media_url}" alt="${escapeHtml(msg.media_filename || 'WhatsApp Image')}" loading="lazy" data-msg-id="${msg.id}" data-url="${msg.media_url}">
              <div class="media-hover-bar">
                <button class="media-action-pill primary btn-view-image" data-url="${msg.media_url}" data-title="${escapeHtml(msg.media_filename || 'Image Preview')}">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><line x1="16" y1="16" x2="21" y2="21"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
                  <span>View</span>
                </button>
                <button class="media-action-pill btn-fwd-msg" data-msg-id="${msg.id}">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg>
                  <span>Forward</span>
                </button>
                <a class="media-action-pill" href="${msg.media_url}" download="${escapeHtml(msg.media_filename || 'image.jpg')}" target="_blank">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  <span>Download</span>
                </a>
              </div>
            </div>
          `;
        } else if (isPdf) {
          const cleanDocName = msg.media_filename || 'Prescription_Vydy.pdf';
          const cleanSize = formatBytes(msg.media_size || 0);

          mediaHtml = `
            <div class="doc-card">
              <div class="doc-card-main">
                <div class="doc-icon-badge">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                    <polyline points="14 2 14 8 20 8"/>
                    <line x1="16" y1="13" x2="8" y2="13"/>
                    <line x1="16" y1="17" x2="8" y2="17"/>
                  </svg>
                </div>
                <div class="doc-meta-col">
                  <span class="doc-title" title="${escapeHtml(cleanDocName)}">${escapeHtml(cleanDocName)}</span>
                  <span class="doc-subtitle">PDF, ${cleanSize}</span>
                </div>
              </div>
              <div class="doc-card-actions">
                <button class="media-action-pill primary btn-view-pdf" data-url="${msg.media_url}" data-filename="${escapeHtml(cleanDocName)}" data-size="${cleanSize}" data-msg-id="${msg.id}">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><line x1="16" y1="16" x2="21" y2="21"/></svg>
                  <span>View PDF</span>
                </button>
                <a class="media-action-pill" href="${msg.media_url}" target="_blank">
                  <span>Open tab</span>
                </a>
                <a class="media-action-pill" href="${msg.media_url}" download="${escapeHtml(cleanDocName)}" target="_blank">
                  <span>Download</span>
                </a>
                <button class="media-action-pill btn-fwd-msg" data-msg-id="${msg.id}">
                  <span>Forward</span>
                </button>
              </div>
            </div>
          `;
        } else if (isAudio) {
          mediaHtml = `
            <div class="audio-card">
              <div class="audio-header">
                <span>Voice Consultation Record</span>
                <button class="media-action-pill btn-fwd-msg" data-msg-id="${msg.id}" style="padding: 0.15rem 0.45rem;">Forward</button>
              </div>
              <audio controls src="${msg.media_url}" class="audio-element"></audio>
              <div class="audio-actions">
                <button class="media-action-pill btn-audio-speed" type="button">1.0x</button>
                <a class="media-action-pill" href="${msg.media_url}" download="${escapeHtml(msg.media_filename || 'voice_note.mp3')}" target="_blank">Download</a>
              </div>
            </div>
          `;
        } else {
          mediaHtml = `
            <a class="file-download-btn" href="${msg.media_url}" target="_blank" download="${escapeHtml(msg.media_filename || 'download')}">
              Download ${escapeHtml(msg.media_filename || 'Document')} (${formatBytes(msg.media_size || 0)})
            </a>
          `;
        }
      }

      let errorHtml = '';
      if (msg.status === 'failed') {
        errorHtml = `
          <div style="color: #f87171; font-size: 0.75rem; margin-top: 0.25rem;">
            Failed: ${escapeHtml(msg.error_message || msg.error_code || 'Delivery error')}
          </div>
        `;
      }

      const timeStr = new Date(msg.created_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const statusClass = `status-${msg.status}`;

      row.innerHTML = `
        <div class="msg-bubble">
          ${msg.body ? `<div class="msg-text">${escapeHtml(msg.body)}</div>` : ''}
          ${mediaHtml}
          ${errorHtml}
          <div class="msg-footer">
            <span class="msg-time">${timeStr}</span>
            ${msg.direction === 'outbound' ? `<span class="msg-status ${statusClass}">${msg.status}</span>` : ''}
            ${!mediaHtml ? `<button class="btn-msg-fwd-icon btn-fwd-msg" data-msg-id="${msg.id}" title="Forward this message" type="button"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"></polyline><path d="M4 20v-7a4 4 0 0 1 4-4h12"></path></svg></button>` : ''}
          </div>
        </div>
      `;

      // Attach button event listeners
      row.querySelectorAll('.btn-view-image').forEach(b => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          openImageLightbox(b.getAttribute('data-url'), b.getAttribute('data-title'));
        });
      });

      row.querySelectorAll('.btn-view-pdf').forEach(b => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          openPdfViewer(b.getAttribute('data-url'), b.getAttribute('data-filename'), b.getAttribute('data-size'), b.getAttribute('data-msg-id'));
        });
      });

      row.querySelectorAll('.btn-fwd-msg').forEach(b => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          openForwardModal(b.getAttribute('data-msg-id'));
        });
      });

      row.querySelectorAll('.btn-audio-speed').forEach(b => {
        b.addEventListener('click', () => {
          const audio = row.querySelector('audio');
          if (!audio) return;
          if (audio.playbackRate === 1.0) {
            audio.playbackRate = 1.5;
            b.textContent = '1.5x';
          } else if (audio.playbackRate === 1.5) {
            audio.playbackRate = 2.0;
            b.textContent = '2.0x';
          } else {
            audio.playbackRate = 1.0;
            b.textContent = '1.0x';
          }
        });
      });

      const imgEl = row.querySelector('.media-card-wrap img');
      if (imgEl) {
        imgEl.addEventListener('click', () => {
          openImageLightbox(imgEl.getAttribute('data-url'), imgEl.alt);
        });
      }

      messagesContainerEl.appendChild(row);
    });

    if (filterText && chatSearchCountEl) {
      chatSearchCountEl.textContent = `${matchCount} match${matchCount !== 1 ? 'es' : ''}`;
    }

    messagesContainerEl.scrollTop = messagesContainerEl.scrollHeight;
  }

  // PDF Viewer Modal Controller
  function openPdfViewer(url, filename, size, msgId) {
    if (!pdfModalEl) return;
    activeModalName = 'pdf';
    pdfViewerFilenameEl.textContent = filename || 'Prescription_Document.pdf';
    pdfViewerMetaEl.textContent = `PDF, ${size || 'Verified'}`;
    btnPdfDownloadEl.href = url;
    btnPdfDownloadEl.setAttribute('download', filename || 'document.pdf');
    btnPdfFallbackDlEl.href = url;

    btnPdfOpenTabEl.onclick = () => window.open(url, '_blank');
    btnPdfForwardEl.onclick = () => {
      closePdfViewer();
      if (msgId) openForwardModal(msgId);
    };

    pdfViewerFrameEl.src = `${url}#toolbar=1&navpanes=0`;
    pdfModalEl.style.display = 'flex';
  }

  function closePdfViewer() {
    if (!pdfModalEl) return;
    pdfModalEl.style.display = 'none';
    if (pdfViewerFrameEl) pdfViewerFrameEl.src = 'about:blank';
    if (activeModalName === 'pdf') activeModalName = null;
  }

  // Lightbox Modal Controller
  function openImageLightbox(url, title) {
    if (!lightboxModalEl) return;
    activeModalName = 'lightbox';
    lightboxTitleEl.textContent = title || 'Vydy AYUSH Store Image';
    lightboxImgEl.src = url;
    btnLightboxDownloadEl.href = url;
    lightboxZoom = 1;
    lightboxRotation = 0;
    updateLightboxTransform();

    btnLightboxForwardEl.onclick = () => {
      closeLightbox();
      const matched = currentMessages.find(m => m.media_url === url);
      if (matched) openForwardModal(matched.id);
    };

    lightboxModalEl.style.display = 'flex';
  }

  function updateLightboxTransform() {
    if (lightboxImgEl) {
      lightboxImgEl.style.transform = `scale(${lightboxZoom}) rotate(${lightboxRotation}deg)`;
    }
  }

  function closeLightbox() {
    if (!lightboxModalEl) return;
    lightboxModalEl.style.display = 'none';
    if (lightboxImgEl) lightboxImgEl.src = '';
    if (activeModalName === 'lightbox') activeModalName = null;
  }

  // Forward Modal Controller
  function openForwardModal(messageId) {
    if (!forwardModalEl) return;
    activeModalName = 'forward';
    activeForwardMessageId = messageId;
    const msg = currentMessages.find(m => m.id === messageId);

    if (forwardPreviewStripEl) {
      if (msg) {
        const previewText = msg.body ? escapeHtml(msg.body.slice(0, 75)) : (msg.media_filename || `[${msg.type || 'Media'}]`);
        forwardPreviewStripEl.innerHTML = `<strong>Forwarding:</strong> <span>${previewText}</span>`;
      } else {
        forwardPreviewStripEl.innerHTML = `<strong>Forwarding message ID:</strong> <span>${escapeHtml(messageId)}</span>`;
      }
    }

    renderForwardContacts();
    forwardModalEl.style.display = 'flex';
  }

  function closeForwardModal() {
    if (!forwardModalEl) return;
    forwardModalEl.style.display = 'none';
    activeForwardMessageId = null;
    if (activeModalName === 'forward') activeModalName = null;
  }

  function renderForwardContacts() {
    if (!forwardContactsListEl) return;
    forwardContactsListEl.innerHTML = '';
    const query = (inputForwardSearchEl?.value || '').toLowerCase().trim();

    const filtered = currentConversations.filter(c =>
      (c.name || '').toLowerCase().includes(query) ||
      c.phoneNumber.includes(query)
    );

    if (filtered.length === 0) {
      forwardContactsListEl.innerHTML = '<div style="padding: 1rem; text-align: center; color: var(--text-muted); font-size: 0.8rem;">No contacts match search.</div>';
      updateForwardButton();
      return;
    }

    filtered.forEach(c => {
      const item = document.createElement('label');
      item.className = 'forward-contact-item';
      const cswBadge = c.csw.isActive
        ? `<span class="badge badge-success" style="font-size: 0.68rem;">Active Free (${c.csw.remainingHours}h)</span>`
        : `<span class="badge badge-warning" style="font-size: 0.68rem;">Window Closed</span>`;

      item.innerHTML = `
        <input type="checkbox" class="contact-check fwd-check" value="${c.waId}">
        <div style="flex:1; display:flex; flex-direction:column; gap:2px;">
          <strong style="font-size:0.84rem; color:#f1f5f9;">${escapeHtml(c.name || c.phoneNumber)}</strong>
          <small style="color:var(--text-secondary); font-size:0.72rem;">${escapeHtml(c.phoneNumber)}</small>
        </div>
        ${cswBadge}
      `;

      item.querySelector('input').addEventListener('change', updateForwardButton);
      forwardContactsListEl.appendChild(item);
    });

    updateForwardButton();
  }

  function updateForwardButton() {
    const selected = document.querySelectorAll('.fwd-check:checked');
    if (!btnForwardSubmitEl) return;
    const count = selected.length;
    btnForwardSubmitEl.disabled = count === 0;
    btnForwardSubmitEl.textContent = `Forward (${count} selected)`;
  }

  async function executeForward() {
    if (!activeForwardMessageId) return false;
    const selected = Array.from(document.querySelectorAll('.fwd-check:checked')).map(cb => cb.value);
    if (selected.length === 0) return false;

    btnForwardSubmitEl.disabled = true;
    btnForwardSubmitEl.textContent = 'Forwarding...';

    try {
      const res = await nativeFetch('/api/messages/forward', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: activeForwardMessageId, targetWaIds: selected })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        alert(`Forwarded successfully to ${data.sentCount || selected.length} recipient(s).`);
        closeForwardModal();
        if (activeCustomer && selected.includes(activeCustomer.waId)) {
          await selectCustomer(activeCustomer.waId);
        }
        await loadConversations();
        return true;
      } else {
        alert(`Forward failed: ${data.message || data.error || 'Server error'}`);
        btnForwardSubmitEl.disabled = false;
        return false;
      }
    } catch (err) {
      alert(`Forward failed: ${err.message}`);
      btnForwardSubmitEl.disabled = false;
      return false;
    }
  }

  // Multi-Send Modal Controller
  function openMultiSendModal() {
    if (!multisendModalEl) return;
    activeModalName = 'multisend';
    if (msProgressPanelEl) msProgressPanelEl.style.display = 'none';
    renderMultiSendContacts();
    multisendModalEl.style.display = 'flex';
  }

  function closeMultiSendModal() {
    if (!multisendModalEl) return;
    multisendModalEl.style.display = 'none';
    if (activeModalName === 'multisend') activeModalName = null;
  }

  function renderMultiSendContacts() {
    if (!msContactsListEl) return;
    msContactsListEl.innerHTML = '';
    const query = (inputMsSearchEl?.value || '').toLowerCase().trim();

    const filtered = currentConversations.filter(c =>
      (c.name || '').toLowerCase().includes(query) ||
      c.phoneNumber.includes(query)
    );

    if (filtered.length === 0) {
      msContactsListEl.innerHTML = '<div style="padding: 1rem; text-align: center; color: var(--text-muted); font-size: 0.8rem;">No contacts found.</div>';
      updateMultiSendButton();
      return;
    }

    filtered.forEach(c => {
      const item = document.createElement('label');
      item.className = 'forward-contact-item';
      const cswActive = c.csw.isActive;
      const cswBadge = cswActive
        ? `<span class="badge badge-success" style="font-size: 0.65rem;">Free (${c.csw.remainingHours}h)</span>`
        : `<span class="badge badge-warning" style="font-size: 0.65rem;">Closed</span>`;

      item.innerHTML = `
        <input type="checkbox" class="contact-check ms-check" value="${c.waId}" data-active-csw="${cswActive ? '1' : '0'}">
        <div style="flex:1; display:flex; flex-direction:column; gap:2px;">
          <strong style="font-size:0.82rem; color:#f1f5f9;">${escapeHtml(c.name || c.phoneNumber)}</strong>
          <small style="color:var(--text-secondary); font-size:0.7rem;">${escapeHtml(c.phoneNumber)}</small>
        </div>
        ${cswBadge}
      `;

      item.querySelector('input').addEventListener('change', updateMultiSendButton);
      msContactsListEl.appendChild(item);
    });

    updateMultiSendButton();
  }

  function updateMultiSendButton() {
    const selected = document.querySelectorAll('.ms-check:checked');
    if (!btnMsSendEl) return;
    const count = selected.length;
    btnMsSendEl.disabled = count === 0;
    btnMsSendEl.textContent = `Send Broadcast (${count} recipient${count !== 1 ? 's' : ''})`;
  }

  async function executeMultiSend(customPayload) {
    const selected = customPayload?.recipients || Array.from(document.querySelectorAll('.ms-check:checked')).map(cb => cb.value);
    const text = customPayload?.text || (inputMsTextEl ? inputMsTextEl.value.trim() : '');
    const flyerAttached = customPayload?.media_url || (btnMsAttachFlyerEl && btnMsAttachFlyerEl.classList.contains('active'));

    if (selected.length === 0) {
      alert('Please select at least one recipient.');
      return false;
    }

    if (!text && !flyerAttached) {
      alert('Please enter a broadcast message or attach the festive flyer.');
      return false;
    }

    if (btnMsSendEl) btnMsSendEl.disabled = true;
    if (msProgressPanelEl) msProgressPanelEl.style.display = 'flex';
    if (msProgressLabelEl) msProgressLabelEl.textContent = `Broadcasting to ${selected.length} customer(s)...`;
    if (msProgressFillEl) msProgressFillEl.style.width = '45%';

    const payload = {
      recipients: selected,
      text: text || undefined,
      type: flyerAttached ? 'image' : 'text',
      media_url: flyerAttached ? (customPayload?.media_url || VYDY_FLYER_URL) : undefined,
      media_filename: flyerAttached ? VYDY_FLYER_NAME : undefined,
      caption: flyerAttached ? (text || 'Festive AYUSH Offer') : undefined
    };

    try {
      const res = await nativeFetch('/api/send-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (msProgressFillEl) msProgressFillEl.style.width = '100%';
        if (msProgressLabelEl) msProgressLabelEl.textContent = `Broadcast completed!`;
        if (msStatusReportEl) {
          msStatusReportEl.textContent = `Successfully sent: ${data.sentCount || selected.length} | Failed / Window Expired: ${data.failedCount || 0}`;
        }
        await loadConversations();
        await loadStats();
        return true;
      } else {
        alert(`Broadcast error: ${data.message || data.error || 'Server error'}`);
        if (btnMsSendEl) btnMsSendEl.disabled = false;
        return false;
      }
    } catch (err) {
      alert(`Broadcast failed: ${err.message}`);
      if (btnMsSendEl) btnMsSendEl.disabled = false;
      return false;
    }
  }

  // Customer Drawer Controller
  function toggleCustomerDrawer() {
    isCustomerDrawerOpen = !isCustomerDrawerOpen;
    if (customerDrawerEl) {
      customerDrawerEl.style.display = isCustomerDrawerOpen ? 'flex' : 'none';
    }
    if (isCustomerDrawerOpen) updateCustomerDrawerData();
  }

  function updateCustomerDrawerData() {
    if (!activeCustomer) return;
    if (drawerAvatarEl) drawerAvatarEl.textContent = getInitials(activeCustomer.name);
    if (drawerNameEl) drawerNameEl.textContent = activeCustomer.name || activeCustomer.phoneNumber;
    if (drawerPhoneEl) drawerPhoneEl.textContent = activeCustomer.phoneNumber;
    if (drawerIdEl) drawerIdEl.textContent = `Customer ID: ${activeCustomer.id}`;

    if (drawerCswStatusEl) {
      drawerCswStatusEl.textContent = activeCustomer.csw.isActive
        ? `Active (${activeCustomer.csw.source === 'ad' ? 'Ad 72h' : 'Organic 24h'})`
        : 'Closed (>24h)';
      drawerCswStatusEl.className = activeCustomer.csw.isActive ? 'badge badge-success' : 'badge badge-warning';
    }

    if (drawerNotesInputEl) {
      const saved = localStorage.getItem(`vydy_notes_${activeCustomer.waId}`) || '';
      drawerNotesInputEl.value = saved;
    }
  }

  // Staged Attachment Handlers
  function stageAttachment(type, url, filename, size, file = null) {
    stagedAttachment = { type, url, filename, size, file };
    if (stagedAttachmentBarEl) stagedAttachmentBarEl.style.display = 'flex';
    if (stagedFilenameEl) stagedFilenameEl.textContent = filename;
    if (stagedSizeEl) stagedSizeEl.textContent = formatBytes(size);
    if (stagedIconEl) {
      if (type === 'image') {
        stagedIconEl.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
      } else if (type === 'document') {
        stagedIconEl.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
      } else if (type === 'audio') {
        stagedIconEl.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>';
      } else {
        stagedIconEl.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
      }
    }
  }

  function clearStagedAttachment() {
    stagedAttachment = null;
    if (stagedAttachmentBarEl) stagedAttachmentBarEl.style.display = 'none';
    if (fileInputImageEl) fileInputImageEl.value = '';
    if (fileInputDocEl) fileInputDocEl.value = '';
    if (fileInputAudioEl) fileInputAudioEl.value = '';
  }

  // Send Message (Text or Media Attachment)
  async function sendMessage(customText) {
    if (!activeCustomer) return { success: false, error: 'No active conversation' };
    const content = customText !== undefined ? customText : (inputMsgEl ? inputMsgEl.value.trim() : '');

    if (!content && !stagedAttachment) {
      return { success: false, error: 'Empty message' };
    }

    btnSendEl.disabled = true;

    try {
      let finalMediaUrl = stagedAttachment?.url;
      let finalFilename = stagedAttachment?.filename;
      let finalType = stagedAttachment?.type || 'text';

      // If a local file was uploaded via file picker, stream it into /api/upload first
      if (stagedAttachment && stagedAttachment.file) {
        const uploadRes = await nativeFetch('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': stagedAttachment.file.type || 'application/octet-stream' },
          body: stagedAttachment.file
        });

        if (!uploadRes.ok) {
          const errData = await uploadRes.json().catch(() => ({}));
          alert(`Upload failed: ${errData.message || 'Resource limit'}`);
          btnSendEl.disabled = false;
          return { success: false, error: errData.message };
        }

        const uploadData = await uploadRes.json();
        finalMediaUrl = uploadData.url;
      }

      const payload = {
        to: activeCustomer.waId,
        text: content || undefined,
        type: finalType,
        media_url: finalMediaUrl,
        media_filename: finalFilename,
        caption: content || undefined
      };

      const res = await nativeFetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await res.json();
      if (!res.ok) {
        alert(`Error: ${data.message || data.error}`);
        btnSendEl.disabled = false;
        return { success: false, error: data.message || data.error };
      }

      if (inputMsgEl) inputMsgEl.value = '';
      clearStagedAttachment();
      btnSendEl.disabled = false;

      await selectCustomer(activeCustomer.waId);
      await loadStats();
      return { success: true };
    } catch (err) {
      alert(`Send failed: ${err.message}`);
      btnSendEl.disabled = false;
      return { success: false, error: err.message };
    }
  }

  // Global Event Listeners Setup
  function setupEventListeners() {
    btnSendEl?.addEventListener('click', () => sendMessage());
    inputMsgEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    inputSearchEl?.addEventListener('input', renderConversations);
    btnViewChatEl?.addEventListener('click', () => switchView('chat'));
    btnViewWaitlistEl?.addEventListener('click', () => switchView('waitlist'));
    btnViewOrdersEl?.addEventListener('click', () => switchView('orders'));
    btnViewMultisendEl?.addEventListener('click', () => switchView('multisend'));
    btnViewAiSettingsEl?.addEventListener('click', () => switchView('ai-settings'));
    btnAiSaveEl?.addEventListener('click', saveAiProviders);
    btnAiDiscardEl?.addEventListener('click', discardAiProviders);
    btnAiAddProviderEl?.addEventListener('click', addAiProvider);
    btnAiReloadConflictEl?.addEventListener('click', reloadAiProvidersForce);
    btnWaitlistRefreshEl?.addEventListener('click', () => loadWaitlist());
    inputWaitlistSearchEl?.addEventListener('input', renderWaitlist);

    // Orders inbox controls
    inputOrderSearchEl?.addEventListener('input', renderOrdersList);
    ordersFiltersEl?.querySelectorAll('[data-order-filter]').forEach(button => {
      button.addEventListener('click', () => {
        ordersFilter = button.getAttribute('data-order-filter') || 'all';
        ordersFiltersEl.querySelectorAll('[data-order-filter]').forEach(peer => {
          peer.setAttribute('aria-pressed', peer === button ? 'true' : 'false');
        });
        renderOrdersList();
      });
    });
    btnOrdersRefreshEl?.addEventListener('click', async () => {
      await Promise.all([loadOrders(), loadAutomationStatus()]);
      if (activeOrder && activeOrder.id) loadOrderDetail(activeOrder.id, { silent: true });
    });
    btnOrderRetryEl?.addEventListener('click', retryActiveOrder);
    btnOrderBackEl?.addEventListener('click', () => {
      if (ordersViewEl) ordersViewEl.classList.remove('order-detail-open');
      if (btnViewOrdersEl) btnViewOrdersEl.focus();
    });
    btnAutomationPauseEl?.addEventListener('click', toggleAutomationPause);

    // Notification centre controls
    btnNotificationsEl?.addEventListener('click', toggleNotificationPanel);
    btnNotifCloseEl?.addEventListener('click', () => closeNotificationPanel());
    notifBackdropEl?.addEventListener('click', () => closeNotificationPanel());
    btnNotifMarkReadEl?.addEventListener('click', () => {
      markNotificationsRead();
      renderNotifications();
    });
    btnNotifRefreshEl?.addEventListener('click', () => pollAdminEvents({ manual: true }));
    btnNotifEnableEl?.addEventListener('click', toggleBrowserAlerts);
    notificationPanelEl?.addEventListener('keydown', handleNotificationPanelKeydown);

    // Visibility: resume polling only when the tab is visible and authenticated.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isAuthenticated) {
        pollAdminEvents();
        fetchLiveUpdates();
      } else if (document.hidden) {
        renderNotifications();
      }
    });

    // Live Sync Manual Trigger
    btnSyncNowEl?.addEventListener('click', () => fetchLiveUpdates());

    // Search inside Messages
    btnSearchMessagesEl?.addEventListener('click', () => {
      if (!chatSearchBarEl) return;
      const isVisible = chatSearchBarEl.style.display !== 'none';
      chatSearchBarEl.style.display = isVisible ? 'none' : 'flex';
      if (!isVisible && inputMsgSearchEl) {
        inputMsgSearchEl.focus();
      } else {
        if (inputMsgSearchEl) inputMsgSearchEl.value = '';
        renderMessages();
      }
    });

    btnCloseMsgSearchEl?.addEventListener('click', () => {
      if (chatSearchBarEl) chatSearchBarEl.style.display = 'none';
      if (inputMsgSearchEl) inputMsgSearchEl.value = '';
      renderMessages();
    });

    inputMsgSearchEl?.addEventListener('input', renderMessages);

    // Customer Drawer Toggle
    btnToggleCustomerDrawerEl?.addEventListener('click', toggleCustomerDrawer);
    btnCloseDrawerEl?.addEventListener('click', toggleCustomerDrawer);
    btnSaveDrawerNotesEl?.addEventListener('click', () => {
      if (activeCustomer && drawerNotesInputEl) {
        localStorage.setItem(`vydy_notes_${activeCustomer.waId}`, drawerNotesInputEl.value.trim());
        if (drawerNotesSavedMsgEl) {
          drawerNotesSavedMsgEl.style.display = 'inline';
          setTimeout(() => { drawerNotesSavedMsgEl.style.display = 'none'; }, 2000);
        }
      }
    });

    // Composer Tools & Popovers
    btnAttachmentEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (templatesPopoverEl) templatesPopoverEl.style.display = 'none';
      if (attachmentPopoverEl) {
        const isOpen = attachmentPopoverEl.style.display === 'flex';
        attachmentPopoverEl.style.display = isOpen ? 'none' : 'flex';
      }
    });

    btnQuickTemplatesEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (attachmentPopoverEl) attachmentPopoverEl.style.display = 'none';
      if (templatesPopoverEl) {
        const isOpen = templatesPopoverEl.style.display === 'flex';
        templatesPopoverEl.style.display = isOpen ? 'none' : 'flex';
      }
    });

    // Close popovers on click outside
    document.addEventListener('click', (e) => {
      if (attachmentPopoverEl && !attachmentPopoverEl.contains(e.target) && e.target !== btnAttachmentEl) {
        attachmentPopoverEl.style.display = 'none';
      }
      if (templatesPopoverEl && !templatesPopoverEl.contains(e.target) && e.target !== btnQuickTemplatesEl) {
        templatesPopoverEl.style.display = 'none';
      }
    });

    // Attachment Popover Actions
    popAttachImageEl?.addEventListener('click', () => {
      attachmentPopoverEl.style.display = 'none';
      fileInputImageEl?.click();
    });
    popAttachDocEl?.addEventListener('click', () => {
      attachmentPopoverEl.style.display = 'none';
      fileInputDocEl?.click();
    });
    popAttachAudioEl?.addEventListener('click', () => {
      attachmentPopoverEl.style.display = 'none';
      fileInputAudioEl?.click();
    });
    popAttachFlyerEl?.addEventListener('click', () => {
      attachmentPopoverEl.style.display = 'none';
      stageAttachment('image', VYDY_FLYER_URL, VYDY_FLYER_NAME, 286000);
    });

    btnRemoveAttachmentEl?.addEventListener('click', clearStagedAttachment);

    // File Input Handlers
    fileInputImageEl?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) stageAttachment('image', URL.createObjectURL(file), file.name, file.size, file);
    });
    fileInputDocEl?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) stageAttachment('document', URL.createObjectURL(file), file.name, file.size, file);
    });
    fileInputAudioEl?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) stageAttachment('audio', URL.createObjectURL(file), file.name, file.size, file);
    });

    // Templates Popover Actions
    templatesPopoverEl?.querySelectorAll('[data-template]').forEach(item => {
      item.addEventListener('click', () => {
        const key = item.getAttribute('data-template');
        if (key && AYUSH_TEMPLATES[key]) {
          if (inputMsgEl) inputMsgEl.value = AYUSH_TEMPLATES[key];
        }
        templatesPopoverEl.style.display = 'none';
      });
    });

    // PDF Viewer Modal Controls
    btnPdfCloseEl?.addEventListener('click', closePdfViewer);

    // Lightbox Controls
    btnLightboxCloseEl?.addEventListener('click', closeLightbox);
    btnLightboxZoomInEl?.addEventListener('click', () => {
      lightboxZoom = Math.min(3, lightboxZoom + 0.25);
      updateLightboxTransform();
    });
    btnLightboxZoomOutEl?.addEventListener('click', () => {
      lightboxZoom = Math.max(0.5, lightboxZoom - 0.25);
      updateLightboxTransform();
    });
    btnLightboxRotateEl?.addEventListener('click', () => {
      lightboxRotation = (lightboxRotation + 90) % 360;
      updateLightboxTransform();
    });

    // Forward Modal Controls
    btnForwardCloseEl?.addEventListener('click', closeForwardModal);
    btnForwardCancelEl?.addEventListener('click', closeForwardModal);
    btnForwardSubmitEl?.addEventListener('click', executeForward);
    inputForwardSearchEl?.addEventListener('input', renderForwardContacts);

    // Multi-Send Modal Controls
    btnMultisendCloseEl?.addEventListener('click', closeMultiSendModal);
    btnMsCancelEl?.addEventListener('click', closeMultiSendModal);
    btnMsSendEl?.addEventListener('click', () => executeMultiSend());
    inputMsSearchEl?.addEventListener('input', renderMultiSendContacts);

    btnMsSelectActiveCswEl?.addEventListener('click', () => {
      document.querySelectorAll('.ms-check').forEach(cb => {
        cb.checked = cb.getAttribute('data-active-csw') === '1';
      });
      updateMultiSendButton();
    });
    btnMsSelectAllEl?.addEventListener('click', () => {
      document.querySelectorAll('.ms-check').forEach(cb => { cb.checked = true; });
      updateMultiSendButton();
    });
    btnMsDeselectAllEl?.addEventListener('click', () => {
      document.querySelectorAll('.ms-check').forEach(cb => { cb.checked = false; });
      updateMultiSendButton();
    });

    btnMsAttachFlyerEl?.addEventListener('click', () => {
      btnMsAttachFlyerEl.classList.toggle('active');
      if (msStagedAttachmentEl) {
        const isActive = btnMsAttachFlyerEl.classList.contains('active');
        msStagedAttachmentEl.style.display = isActive ? 'flex' : 'none';
        if (msStagedNameEl) msStagedNameEl.textContent = VYDY_FLYER_NAME;
      }
    });

    btnMsRemoveMediaEl?.addEventListener('click', () => {
      if (btnMsAttachFlyerEl) btnMsAttachFlyerEl.classList.remove('active');
      if (msStagedAttachmentEl) msStagedAttachmentEl.style.display = 'none';
    });

    msFileInputEl?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file && msStagedAttachmentEl) {
        msStagedAttachmentEl.style.display = 'flex';
        if (msStagedNameEl) msStagedNameEl.textContent = file.name;
      }
    });

    // Multi-Send Template Tag Buttons
    multisendModalEl?.querySelectorAll('.btn-template-tag').forEach(tag => {
      tag.addEventListener('click', () => {
        const key = tag.getAttribute('data-template');
        if (key && AYUSH_TEMPLATES[key] && inputMsTextEl) {
          inputMsTextEl.value = AYUSH_TEMPLATES[key];
        }
      });
    });

    // Auth Buttons
    btnTogglePasswordEl?.addEventListener('click', (e) => {
      e.preventDefault();
      if (!inputAuthPasswordEl) return;
      const isPassword = inputAuthPasswordEl.type === 'password';
      inputAuthPasswordEl.type = isPassword ? 'text' : 'password';
      btnTogglePasswordEl.setAttribute('aria-pressed', isPassword ? 'true' : 'false');
      btnTogglePasswordEl.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
      btnTogglePasswordEl.innerHTML = isPassword
        ? `<svg class="icon-eye-off" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`
        : `<svg class="icon-eye" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
    });

    btnAuthLoginEl?.addEventListener('click', (e) => {
      e.preventDefault();
      performLogin();
    });
    inputAuthPasswordEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        performLogin();
      }
    });
    btnAuthLogoutEl?.addEventListener('click', (e) => {
      e.preventDefault();
      performLogout();
    });

    // Mobile Back Button
    btnChatBackEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      setMobileView('list', true);
    });

    // Window resize handler (ensures header state matches screen width)
    window.addEventListener('resize', () => {
      const headerEl = document.querySelector('header');
      if (mobileActiveView === 'chat' && window.innerWidth <= 900) {
        if (headerEl) headerEl.style.display = 'none';
      } else if (headerEl) {
        headerEl.style.removeProperty('display');
      }
    });

    // Browser / Android Hardware Back Gesture
    window.addEventListener('popstate', (e) => {
      if (e.state && e.state.mobileView) {
        setMobileView(e.state.mobileView, false);
      } else if (mobileActiveView === 'chat') {
        setMobileView('list', false);
      }
    });

    // Keyboard shortcuts (Escape closes modals)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (notifPanelOpen) {
          closeNotificationPanel();
          return;
        }
        if (activeView === 'orders' && ordersViewEl?.classList.contains('order-detail-open') && window.innerWidth <= 900) {
          ordersViewEl.classList.remove('order-detail-open');
          btnViewOrdersEl?.focus();
          return;
        }
        if (pdfModalEl?.style.display !== 'none') closePdfViewer();
        if (lightboxModalEl?.style.display !== 'none') closeLightbox();
        if (forwardModalEl?.style.display !== 'none') closeForwardModal();
        if (multisendModalEl?.style.display !== 'none') closeMultiSendModal();
        if (isCustomerDrawerOpen) toggleCustomerDrawer();
      }
    });
  }

  // Format Helper Utilities
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  // =========================================================================
  // AI PROVIDER SETTINGS & ROUTING CONTROLLER
  // =========================================================================

  function cloneProviders(list) {
    if (!Array.isArray(list)) return [];
    return list.map(p => ({
      id: p.id,
      label: p.label || 'Provider',
      type: p.type || 'gemini',
      model: p.model || '',
      baseUrl: p.baseUrl || null,
      enabled: Boolean(p.enabled),
      hasApiKey: Boolean(p.hasApiKey),
      keySource: p.keySource || 'none',
      capabilities: {
        images: Boolean(p.capabilities?.images),
        pdf: Boolean(p.capabilities?.pdf)
      },
      lastTest: p.lastTest ? {
        at: p.lastTest.at,
        status: p.lastTest.status,
        code: p.lastTest.code || null,
        message: p.lastTest.message || ''
      } : null,
      _newApiKey: '',
      _clearApiKey: false,
      _isNew: Boolean(p._isNew)
    }));
  }

  function getUrlHost(urlStr) {
    if (!urlStr) return '';
    try {
      const u = new URL(urlStr);
      return u.origin.toLowerCase();
    } catch {
      return urlStr.trim().toLowerCase();
    }
  }

  function hasHostOrTypeChanged(originalP, draftP) {
    if (!originalP) return false;
    if (originalP.type !== draftP.type) return true;
    const origHost = getUrlHost(originalP.baseUrl);
    const draftHost = getUrlHost(draftP.baseUrl);
    return origHost !== draftHost;
  }

  function isAiProvidersDirty() {
    if (!aiProvidersOriginal || !aiProvidersDraft) return false;
    if (aiProvidersOriginal.length !== aiProvidersDraft.length) return true;
    for (let i = 0; i < aiProvidersDraft.length; i++) {
      const d = aiProvidersDraft[i];
      const o = aiProvidersOriginal[i];
      if (d._isNew) return true;
      if (d.id !== o.id) return true;
      if (d.label !== o.label) return true;
      if (d.type !== o.type) return true;
      if (d.model !== o.model) return true;
      if ((d.baseUrl || '') !== (o.baseUrl || '')) return true;
      if (Boolean(d.enabled) !== Boolean(o.enabled)) return true;
      if (d._newApiKey && d._newApiKey.length > 0) return true;
      if (d._clearApiKey) return true;
    }
    return false;
  }

  let aiStatusTimeout = null;
  function showAiStatus(message, type = 'error') {
    if (!aiStatusMsgEl) return;
    if (aiStatusTimeout) clearTimeout(aiStatusTimeout);
    aiStatusMsgEl.className = 'ai-status-message ' + type;
    aiStatusMsgEl.textContent = message;
    aiStatusMsgEl.style.display = 'block';
    if (type === 'success') {
      aiStatusTimeout = setTimeout(() => {
        if (aiStatusMsgEl) aiStatusMsgEl.style.display = 'none';
      }, 4000);
    }
  }

  function updateAiDirtyState() {
    const dirty = isAiProvidersDirty();
    if (aiDirtyPillEl) {
      aiDirtyPillEl.style.display = dirty ? 'inline-flex' : 'none';
    }
    if (btnAiSaveEl) {
      btnAiSaveEl.disabled = !dirty || aiProvidersSaving;
    }
    if (btnAiDiscardEl) {
      btnAiDiscardEl.disabled = !dirty || aiProvidersSaving;
    }
    if (aiProvidersListEl) {
      aiProvidersListEl.querySelectorAll('.btn-ai-test').forEach(btn => {
        const card = btn.closest('.ai-provider-card');
        const id = card?.getAttribute('data-provider-id');
        const p = (aiProvidersDraft || []).find(x => x.id === id);
        const isTesting = Boolean(aiProvidersTesting[id]);
        if (dirty || p?._isNew || isTesting) {
          btn.disabled = true;
          btn.title = dirty ? 'Save changes before testing' : 'Test provider connection';
        } else {
          btn.disabled = false;
          btn.title = 'Test provider connection';
        }
      });
    }
  }

  function resetAiProvidersState() {
    aiProvidersEpoch++;
    aiProvidersOriginal = null;
    aiProvidersDraft = null;
    aiProvidersRevision = 0;
    aiProvidersLoading = false;
    aiProvidersSaving = false;
    aiProvidersTesting = {};
    if (aiStatusTimeout) clearTimeout(aiStatusTimeout);
    if (aiProvidersListEl) {
      aiProvidersListEl.querySelectorAll('input').forEach(input => {
        input.value = '';
      });
      aiProvidersListEl.innerHTML = '';
    }
    if (aiDirtyPillEl) aiDirtyPillEl.style.display = 'none';
    if (btnAiSaveEl) btnAiSaveEl.disabled = true;
    if (btnAiDiscardEl) btnAiDiscardEl.disabled = true;
    if (aiConflictBannerEl) aiConflictBannerEl.style.display = 'none';
    if (aiStatusMsgEl) aiStatusMsgEl.style.display = 'none';
  }

  function renderTestBadge(test) {
    if (!test) return '<span class="ai-test-pill pill-untested">Untested</span>';
    const timeStr = test.at ? new Date(test.at).toLocaleTimeString() : '';
    if (test.status === 'healthy') {
      return `<span class="ai-test-pill pill-healthy"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"></polyline></svg> Healthy: ${escapeHtml(test.message || 'Connection verified')} <span class="ai-test-note">${timeStr}</span></span>`;
    }
    if (test.status === 'failed') {
      return `<span class="ai-test-pill pill-failed"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg> Failed: ${test.code ? '[' + escapeHtml(test.code) + '] ' : ''}${escapeHtml(test.message || 'Connection failed')} <span class="ai-test-note">${timeStr}</span></span>`;
    }
    if (test.status === 'unsupported') {
      return `<span class="ai-test-pill pill-unsupported"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg> Unsupported: ${escapeHtml(test.message || 'Configuration unsupported')} <span class="ai-test-note">${timeStr}</span></span>`;
    }
    return '<span class="ai-test-pill pill-untested">Untested</span>';
  }

  function renderAiProviders() {
    if (!aiProvidersListEl) return;
    if (!aiProvidersDraft || aiProvidersDraft.length === 0) {
      aiProvidersListEl.innerHTML = '';
      if (aiEmptyStateEl) aiEmptyStateEl.style.display = 'flex';
      updateAiDirtyState();
      return;
    }
    if (aiEmptyStateEl) aiEmptyStateEl.style.display = 'none';

    let firstEnabledFound = false;
    let fallbackCounter = 1;

    let html = '';
    aiProvidersDraft.forEach((p, idx) => {
      let isPrimary = false;
      let fallbackNum = null;
      if (p.enabled) {
        if (!firstEnabledFound) {
          isPrimary = true;
          firstEnabledFound = true;
        } else {
          fallbackNum = fallbackCounter++;
        }
      }

      const origP = (aiProvidersOriginal || []).find(o => o.id === p.id);
      const hostChanged = hasHostOrTypeChanged(origP, p);
      const keyReentryRequired = origP && origP.hasApiKey && p.type !== 'workers_ai' && hostChanged && !(p._newApiKey && p._newApiKey.length > 0);

      const isFirst = idx === 0;
      const isLast = idx === aiProvidersDraft.length - 1;
      const isTesting = Boolean(aiProvidersTesting[p.id]);
      const isDirty = isAiProvidersDirty();

      const endpointSummary = p.type === 'workers_ai'
        ? 'Direct Workers AI binding'
        : (p.baseUrl || 'No base URL configured');

      html += `
        <div class="ai-provider-card ${p.enabled ? '' : 'is-disabled'}" data-provider-id="${escapeHtml(p.id)}" data-index="${idx}">
          <div class="ai-card-topbar">
            <div class="ai-card-left">
              <div class="ai-reorder-group">
                <button type="button" class="btn-ai-icon btn-ai-up" title="Move ${escapeHtml(p.label)} up" aria-label="Move ${escapeHtml(p.label)} up" ${isFirst ? 'disabled' : ''}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"></polyline></svg>
                </button>
                <button type="button" class="btn-ai-icon btn-ai-down" title="Move ${escapeHtml(p.label)} down" aria-label="Move ${escapeHtml(p.label)} down" ${isLast ? 'disabled' : ''}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
                </button>
              </div>
              <input type="text" class="ai-provider-name-input" value="${escapeHtml(p.label)}" placeholder="Provider name" aria-label="Provider name">
              <div class="ai-card-badges">
                ${isPrimary
                  ? '<span class="ai-badge ai-badge-primary">Primary</span>'
                  : (p.enabled
                      ? `<span class="ai-badge ai-badge-fallback">Fallback #${fallbackNum}</span>`
                      : '<span class="ai-badge ai-badge-disabled">Disabled</span>')}
                <span class="ai-badge ai-badge-protocol">${p.type === 'gemini' ? 'Gemini native' : p.type === 'workers_ai' ? 'Workers AI' : 'OpenAI compatible'}</span>
              </div>
            </div>
            <div class="ai-card-right">
              <label class="ai-toggle-wrap">
                <span class="ai-toggle-switch">
                  <input type="checkbox" class="ai-provider-toggle" ${p.enabled ? 'checked' : ''} aria-label="Enable ${escapeHtml(p.label)}">
                  <span class="ai-toggle-slider"></span>
                </span>
                <span>${p.enabled ? 'Enabled' : 'Disabled'}</span>
              </label>
              <button type="button" class="btn-ai-icon btn-ai-remove" title="Remove ${escapeHtml(p.label)}" aria-label="Remove ${escapeHtml(p.label)}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
              </button>
            </div>
          </div>

          <div class="ai-card-grid">
            <div class="ai-field">
              <label class="ai-label">Protocol Type</label>
              <select class="ai-input ai-select-type" aria-label="Protocol type">
                <option value="gemini" ${p.type === 'gemini' ? 'selected' : ''}>Google Gemini (Native REST)</option>
                <option value="openai" ${p.type === 'openai' ? 'selected' : ''}>OpenAI Compatible (v1/chat/completions)</option>
                <option value="workers_ai" ${p.type === 'workers_ai' ? 'selected' : ''}>Cloudflare Workers AI (Direct binding)</option>
              </select>
            </div>

            <div class="ai-field">
              <label class="ai-label">Model Identifier</label>
              <input type="text" class="ai-input ai-input-model" value="${escapeHtml(p.model || '')}" placeholder="e.g. gemini-3.8-flash-low or @cf/google/gemma-4-26b-a4b-it" aria-label="Model identifier">
              ${p.type === 'workers_ai' ? '<span class="ai-input-hint">Default: <code>@cf/google/gemma-4-26b-a4b-it</code></span>' : ''}
            </div>

            <div class="ai-field ai-field-full">
              <label class="ai-label">Base URL (Origin only) <span class="ai-provider-endpoint-tag">${escapeHtml(endpointSummary)}</span></label>
              <input type="url" class="ai-input ai-input-url" value="${escapeHtml(p.baseUrl || '')}" ${p.type === 'workers_ai' ? 'disabled' : ''} placeholder="${p.type === 'workers_ai' ? 'Not required for Workers AI binding' : 'https://generativelanguage.googleapis.com'}" aria-label="Base URL">
              <span class="ai-input-hint">Base origin only (e.g. <code>https://api.openai.com</code> or <code>https://*.trycloudflare.com</code>). Do not include <code>/v1/chat/completions</code> or <code>/v1beta/models</code>.</span>
              ${keyReentryRequired ? '<span class="ai-input-warn"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg> Changing provider address requires re-entering the API key.</span>' : ''}
            </div>

            <div class="ai-field ai-field-full">
              <label class="ai-label">API Key (Masked write-only)</label>
              ${p.type === 'workers_ai'
                ? '<div class="ai-key-box"><span class="ai-key-source-tag active">Direct Workers AI binding: No API key needed.</span></div>'
                : `
                  <div class="ai-key-input-row">
                    <input type="password" autocomplete="new-password" spellcheck="false" class="ai-input ai-input-key" placeholder="${p.hasApiKey && !hostChanged ? 'Leave blank to keep existing key' : (keyReentryRequired ? 'Required: Enter key for new host' : 'Enter API key (masked write-only)')}" aria-label="API Key">
                    <button type="button" class="ai-key-eye" title="Show or hide API key" aria-label="Toggle password visibility">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>
                    </button>
                  </div>
                  <div class="ai-key-meta">
                    <span class="ai-key-source-tag ${p.hasApiKey ? 'active' : ''}">
                      ${p.keySource === 'environment' ? 'Using server environment key' : (p.keySource === 'stored' ? 'Using saved server key' : 'No key configured')}
                    </span>
                    ${p.hasApiKey ? `<label class="ai-clear-key-label"><input type="checkbox" class="ai-clear-key-checkbox" ${p._clearApiKey ? 'checked' : ''}> Clear saved key</label>` : ''}
                  </div>
                  ${keyReentryRequired ? '<span class="ai-input-warn">Changing provider address requires re-entering the API key.</span>' : ''}
                `}
            </div>
          </div>

          <div class="ai-caps-bar">
            <div class="ai-chips-list">
              <span class="ai-chip ${p.capabilities?.images ? 'chip-yes' : 'chip-no'}">Images: ${p.capabilities?.images ? 'Supported' : 'No'}</span>
              ${p.type !== 'workers_ai' ? `<span class="ai-chip ${p.capabilities?.pdf ? 'chip-yes' : 'chip-no'}">PDF: ${p.capabilities?.pdf ? 'Supported' : 'No native'}</span>` : ''}
              ${p.type === 'workers_ai' ? '<span class="ai-chip chip-yes">PDF: Text extraction + page OCR (up to 6 pages)</span>' : ''}
            </div>
            <span class="ai-test-note">Used in this priority order &bull; Automatic fallback on failure</span>
          </div>

          ${p.type === 'workers_ai'
            ? `<div class="ai-gemma-quota-box">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>
                <span><strong>Workers AI Quota:</strong> 10,000 Neurons/day shared free tier across all models (measured in compute Neurons, not raw requests). Capped fallback, not infinite.</span>
              </div>`
            : ''}

          <div class="ai-card-footer">
            <div class="ai-test-wrap">
              <button type="button" class="btn-ai-test" ${isDirty || p._isNew || isTesting ? 'disabled' : ''} title="${isDirty ? 'Save changes before testing' : 'Test provider connection'}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                <span>${isTesting ? 'Testing...' : 'Test provider'}</span>
              </button>
              ${renderTestBadge(p.lastTest)}
            </div>
            <span class="ai-test-note">Note: Test sends a live probe and may consume quota.</span>
          </div>
        </div>
      `;
    });

    aiProvidersListEl.innerHTML = html;
    aiProvidersListEl.querySelectorAll('.ai-provider-card').forEach((card, index) => {
      const input = card.querySelector('.ai-input-key');
      if (input) input.value = aiProvidersDraft[index]._newApiKey || '';
    });
    bindAiProviderCardEvents();
    updateAiDirtyState();
  }

  function bindAiProviderCardEvents() {
    if (!aiProvidersListEl) return;
    const cards = aiProvidersListEl.querySelectorAll('.ai-provider-card');
    cards.forEach((card, idx) => {
      const p = aiProvidersDraft[idx];
      if (!p) return;

      const btnUp = card.querySelector('.btn-ai-up');
      btnUp?.addEventListener('click', () => {
        if (idx > 0) {
          const temp = aiProvidersDraft[idx];
          aiProvidersDraft[idx] = aiProvidersDraft[idx - 1];
          aiProvidersDraft[idx - 1] = temp;
          renderAiProviders();
        }
      });

      const btnDown = card.querySelector('.btn-ai-down');
      btnDown?.addEventListener('click', () => {
        if (idx < aiProvidersDraft.length - 1) {
          const temp = aiProvidersDraft[idx];
          aiProvidersDraft[idx] = aiProvidersDraft[idx + 1];
          aiProvidersDraft[idx + 1] = temp;
          renderAiProviders();
        }
      });

      const inputName = card.querySelector('.ai-provider-name-input');
      inputName?.addEventListener('input', (e) => {
        p.label = e.target.value.trim() || 'Provider';
        updateAiDirtyState();
      });

      const toggle = card.querySelector('.ai-provider-toggle');
      toggle?.addEventListener('change', (e) => {
        if (!e.target.checked) {
          const remainingEnabled = aiProvidersDraft.filter((x, i) => i !== idx && x.enabled);
          if (remainingEnabled.length === 0) {
            e.target.checked = true;
            showAiStatus('At least one provider must remain enabled.', 'error');
            return;
          }
        }
        p.enabled = e.target.checked;
        renderAiProviders();
      });

      const btnRemove = card.querySelector('.btn-ai-remove');
      btnRemove?.addEventListener('click', () => {
        if (p.enabled) {
          const remainingEnabled = aiProvidersDraft.filter((x, i) => i !== idx && x.enabled);
          if (remainingEnabled.length === 0) {
            showAiStatus('Cannot remove the only enabled provider. Keep at least one enabled.', 'error');
            return;
          }
        }
        const isDestructive = !p._isNew && (p.hasApiKey || p.keySource === 'stored' || p.keySource === 'environment');
        if (isDestructive) {
          if (!confirm(`Remove provider "${p.label}"? This will delete its configuration and saved credentials upon saving.`)) {
            return;
          }
        }
        aiProvidersDraft.splice(idx, 1);
        renderAiProviders();
      });

      const selectType = card.querySelector('.ai-select-type');
      selectType?.addEventListener('change', (e) => {
        const nextType = e.target.value;
        p.type = nextType;
        if (nextType === 'workers_ai') {
          p.baseUrl = null;
          p.model = p.model && !p.model.startsWith('gemini') && !p.model.startsWith('gpt') ? p.model : '@cf/google/gemma-4-26b-a4b-it';
          p.capabilities = { images: true, pdf: false };
        } else if (nextType === 'gemini') {
          p.baseUrl = p.baseUrl || 'https://generativelanguage.googleapis.com';
          p.model = p.model && !p.model.startsWith('@cf') ? p.model : 'gemini-3.8-flash-low';
          p.capabilities = { images: true, pdf: true };
        } else if (nextType === 'openai') {
          p.baseUrl = p.baseUrl || 'https://api.openai.com';
          p.model = p.model && !p.model.startsWith('@cf') ? p.model : 'gpt-4o-mini';
          p.capabilities = { images: true, pdf: false };
        }
        renderAiProviders();
      });

      const inputModel = card.querySelector('.ai-input-model');
      inputModel?.addEventListener('input', (e) => {
        p.model = e.target.value.trim();
        updateAiDirtyState();
      });

      const inputUrl = card.querySelector('.ai-input-url');
      inputUrl?.addEventListener('input', (e) => {
        p.baseUrl = e.target.value.trim() || null;
        const origP = (aiProvidersOriginal || []).find(o => o.id === p.id);
        const hostChanged = hasHostOrTypeChanged(origP, p);
        const warnSpan = card.querySelector('.ai-input-warn');
        if (origP && origP.hasApiKey && hostChanged) {
          if (!warnSpan) {
            renderAiProviders();
            return;
          }
        }
        updateAiDirtyState();
      });

      const inputKey = card.querySelector('.ai-input-key');
      inputKey?.addEventListener('input', (e) => {
        p._newApiKey = e.target.value;
        updateAiDirtyState();
      });

      const btnEye = card.querySelector('.ai-key-eye');
      btnEye?.addEventListener('click', () => {
        if (!inputKey) return;
        const isPassword = inputKey.type === 'password';
        inputKey.type = isPassword ? 'text' : 'password';
        btnEye.innerHTML = isPassword
          ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>'
          : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
      });

      const checkClear = card.querySelector('.ai-clear-key-checkbox');
      checkClear?.addEventListener('change', (e) => {
        p._clearApiKey = e.target.checked;
        updateAiDirtyState();
      });

      const btnTest = card.querySelector('.btn-ai-test');
      btnTest?.addEventListener('click', () => {
        testAiProvider(p.id);
      });
    });
  }

  async function loadAiProviders(force = false) {
    if (currentUserRole !== 'admin') return;
    const epoch = ++aiProvidersEpoch;
    if (!force && aiProvidersOriginal && !isAiProvidersDirty()) {
      return;
    }
    aiProvidersLoading = true;
    if (aiProvidersListEl && (!aiProvidersDraft || aiProvidersDraft.length === 0)) {
      aiProvidersListEl.innerHTML = '<div class="ai-loading-state"><div class="ai-spinner"></div><span>Loading provider configuration...</span></div>';
    }
    try {
      const res = await nativeFetch('/api/ai/providers');
      if (epoch !== aiProvidersEpoch || currentUserRole !== 'admin') return;
      if (res.status === 401 || res.status === 403) {
        setAuthenticatedState(false);
        showAiStatus('Unauthorized. Admin permissions required to view AI providers.', 'error');
        return;
      }
      if (!res.ok) {
        showAiStatus('Failed to load AI providers.', 'error');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (epoch !== aiProvidersEpoch || currentUserRole !== 'admin') return;
      aiProvidersRevision = typeof data.revision === 'number' ? data.revision : 0;
      aiProvidersOriginal = Array.isArray(data.providers) ? data.providers : [];
      aiProvidersDraft = cloneProviders(aiProvidersOriginal);
      renderAiProviders();
    } catch (err) {
      if (epoch !== aiProvidersEpoch) return;
      showAiStatus('Error loading AI providers.', 'error');
    } finally {
      if (epoch === aiProvidersEpoch) aiProvidersLoading = false;
    }
  }

  async function saveAiProviders() {
    if (currentUserRole !== 'admin' || !aiProvidersDraft || aiProvidersSaving) return;
    const epoch = aiProvidersEpoch;

    const enabledProviders = aiProvidersDraft.filter(p => p.enabled);
    if (enabledProviders.length === 0) {
      showAiStatus('At least one provider must remain enabled.', 'error');
      return;
    }

    for (const p of aiProvidersDraft) {
      const origP = (aiProvidersOriginal || []).find(o => o.id === p.id);
      if (origP && origP.hasApiKey && p.type !== 'workers_ai') {
        const hostChanged = hasHostOrTypeChanged(origP, p);
        if (hostChanged && !(p._newApiKey && p._newApiKey.trim().length > 0)) {
          showAiStatus(`Changing provider address for "${p.label}" requires re-entering the API key to authorize the new destination.`, 'error');
          return;
        }
      }
    }

    aiProvidersSaving = true;
    updateAiDirtyState();
    if (btnAiSaveEl) {
      btnAiSaveEl.disabled = true;
      btnAiSaveEl.textContent = 'Saving...';
    }

    try {
      const payloadProviders = aiProvidersDraft.map(p => {
        const item = {
          id: p.id,
          label: p.label,
          type: p.type,
          model: p.model,
          baseUrl: p.type === 'workers_ai' ? null : (p.baseUrl || null),
          enabled: Boolean(p.enabled)
        };
        if (p._newApiKey && p._newApiKey.trim().length > 0) {
          item.apiKey = p._newApiKey.trim();
        }
        if (p._clearApiKey) {
          item.clearApiKey = true;
        }
        return item;
      });

      const res = await nativeFetch('/api/ai/providers', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: aiProvidersRevision,
          providers: payloadProviders
        })
      });

      if (epoch !== aiProvidersEpoch || currentUserRole !== 'admin') return;
      if (res.status === 409) {
        if (aiConflictBannerEl) aiConflictBannerEl.style.display = 'flex';
        showAiStatus('Conflict: Provider settings were updated on the server. Your draft is preserved.', 'error');
        return;
      }

      if (res.status === 401 || res.status === 403) {
        showAiStatus('Unauthorized. Admin permissions required.', 'error');
        setAuthenticatedState(false);
        return;
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        showAiStatus(errData.message || errData.error || 'Failed to save provider settings.', 'error');
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (epoch !== aiProvidersEpoch || currentUserRole !== 'admin') return;
      aiProvidersRevision = typeof data.revision === 'number' ? data.revision : (aiProvidersRevision + 1);
      aiProvidersOriginal = Array.isArray(data.providers) ? data.providers : [];
      aiProvidersDraft = cloneProviders(aiProvidersOriginal);
      if (aiConflictBannerEl) aiConflictBannerEl.style.display = 'none';
      showAiStatus('AI provider settings saved successfully.', 'success');
      renderAiProviders();
    } catch (err) {
      if (epoch !== aiProvidersEpoch) return;
      showAiStatus('Network error while saving settings.', 'error');
    } finally {
      if (epoch !== aiProvidersEpoch) return;
      aiProvidersSaving = false;
      if (btnAiSaveEl) {
        btnAiSaveEl.textContent = 'Save changes';
      }
      updateAiDirtyState();
    }
  }

  function discardAiProviders() {
    if (!aiProvidersOriginal) return;
    aiProvidersDraft = cloneProviders(aiProvidersOriginal);
    if (aiConflictBannerEl) aiConflictBannerEl.style.display = 'none';
    showAiStatus('Local changes discarded.', 'success');
    renderAiProviders();
  }

  async function reloadAiProvidersForce() {
    if (aiConflictBannerEl) aiConflictBannerEl.style.display = 'none';
    await loadAiProviders(true);
  }

  function addAiProvider() {
    if (!aiProvidersDraft) aiProvidersDraft = [];
    const newId = 'provider-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const newProvider = {
      id: newId,
      label: 'New Provider ' + (aiProvidersDraft.length + 1),
      type: 'gemini',
      model: 'gemini-3.8-flash-low',
      baseUrl: 'https://generativelanguage.googleapis.com',
      enabled: true,
      hasApiKey: false,
      keySource: 'none',
      capabilities: { images: true, pdf: true },
      lastTest: null,
      _isNew: true
    };
    aiProvidersDraft.push(newProvider);
    renderAiProviders();
    const newCard = aiProvidersListEl?.querySelector(`[data-provider-id="${newId}"]`);
    if (newCard) newCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function testAiProvider(id) {
    if (currentUserRole !== 'admin') return;
    const epoch = aiProvidersEpoch;
    if (isAiProvidersDirty()) {
      showAiStatus('Please save changes before testing providers.', 'error');
      return;
    }
    const provider = (aiProvidersDraft || []).find(p => p.id === id);
    if (!provider || provider._isNew) return;

    aiProvidersTesting[id] = true;
    renderAiProviders();

    try {
      const res = await nativeFetch('/api/ai/providers/' + encodeURIComponent(id) + '/test', {
        method: 'POST'
      });
      const data = await res.json().catch(() => ({}));
      if (epoch !== aiProvidersEpoch || currentUserRole !== 'admin') return;
      if (res.status === 401 || res.status === 403) {
        setAuthenticatedState(false);
        return;
      }
      let lastTestResult = data.lastTest || (data.status ? data : null);
      if (!lastTestResult) {
        lastTestResult = {
          at: new Date().toISOString(),
          status: res.ok ? 'healthy' : 'failed',
          code: res.ok ? null : String(res.status),
          message: data.message || data.error || (res.ok ? 'Connection verified' : 'Test failed')
        };
      }
      provider.lastTest = lastTestResult;
      const origP = (aiProvidersOriginal || []).find(p => p.id === id);
      if (origP) origP.lastTest = lastTestResult;
    } catch (err) {
      if (epoch !== aiProvidersEpoch) return;
      provider.lastTest = {
        at: new Date().toISOString(),
        status: 'failed',
        code: 'NETWORK_ERROR',
        message: 'Could not connect to test endpoint'
      };
    } finally {
      if (epoch !== aiProvidersEpoch) return;
      delete aiProvidersTesting[id];
      renderAiProviders();
    }
  }

  // =========================================================================
  // SUBAGENT TESTABILITY ENGINE (window.site)
  // Allows AI subagents to navigate, inspect, and test without screenshots
  // =========================================================================
  window.site = {
    isReady: () => isReadyState,

    getRole: () => currentUserRole,
    getAiProviders: () => aiProvidersDraft?.map(({ _newApiKey, ...provider }) => ({ ...provider })),
    getAiProvidersRevision: () => aiProvidersRevision,
    isAiProvidersDirty: () => isAiProvidersDirty(),
    saveAiProviders: async () => await saveAiProviders(),
    loadAiProviders: async (force) => await loadAiProviders(force),
    testAiProvider: async (id) => await testAiProvider(id),

    login: async (emailOrPassword, maybePassword) => {
      return await performLogin(emailOrPassword, maybePassword);
    },

    logout: async () => {
      return await performLogout();
    },

    switchView: (viewName) => {
      switchView(viewName);
      return activeView;
    },

    setMobileView: (view) => {
      setMobileView(view, false);
      return mobileActiveView;
    },

    getMobileView: () => mobileActiveView,

    getWaitlist: () => currentWaitlist,

    openPdfViewer: (url, filename, size) => {
      openPdfViewer(url || VYDY_FLYER_URL, filename || 'Prescription.pdf', size || '420 KB');
      return true;
    },

    closePdfViewer: () => {
      closePdfViewer();
      return true;
    },

    openImageLightbox: (url, title) => {
      openImageLightbox(url || VYDY_FLYER_URL, title || 'AYUSH Flyer');
      return true;
    },

    closeLightbox: () => {
      closeLightbox();
      return true;
    },

    openForwardModal: (msgId) => {
      const targetId = msgId || (currentMessages[0] ? currentMessages[0].id : 'msg_default');
      openForwardModal(targetId);
      return true;
    },

    closeForwardModal: () => {
      closeForwardModal();
      return true;
    },

    executeForward: async (msgId, targetWaIds) => {
      activeForwardMessageId = msgId || activeForwardMessageId;
      const targets = Array.isArray(targetWaIds) ? targetWaIds : [targetWaIds];
      const res = await nativeFetch('/api/messages/forward', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: activeForwardMessageId, targetWaIds: targets })
      });
      return await res.json();
    },

    openMultiSendModal: () => {
      openMultiSendModal();
      return true;
    },

    closeMultiSendModal: () => {
      closeMultiSendModal();
      return true;
    },

    executeMultiSend: async (payload) => {
      return await executeMultiSend(payload);
    },

    toggleCustomerDrawer: () => {
      toggleCustomerDrawer();
      return isCustomerDrawerOpen;
    },

    stageFestiveFlyer: () => {
      stageAttachment('image', VYDY_FLYER_URL, VYDY_FLYER_NAME, 286000);
      return stagedAttachment;
    },

    clearStagedAttachment: () => {
      clearStagedAttachment();
      return true;
    },

    insertTemplate: (templateKey) => {
      if (AYUSH_TEMPLATES[templateKey] && inputMsgEl) {
        inputMsgEl.value = AYUSH_TEMPLATES[templateKey];
        return inputMsgEl.value;
      }
      return null;
    },

    triggerLiveSync: async () => {
      await fetchLiveUpdates();
      return { lastSyncTimestamp, stats: currentStats };
    },

    getOrders: () => currentOrders,

    getActiveOrder: () => activeOrder,

    getAutomationStatus: () => automationStatus,

    loadOrders: async (options) => {
      await loadOrders(options || {});
      return currentOrders;
    },

    selectOrder: async (orderId) => {
      if (!isAuthenticated) return false;
      return await selectOrder(orderId);
    },

    retryOrder: async () => {
      if (!isAuthenticated) return false;
      return await retryActiveOrder();
    },

    toggleAutomationPause: async () => {
      if (!isAuthenticated) return false;
      return await toggleAutomationPause();
    },

    openNotificationCentre: () => {
      openNotificationPanel();
      return notifPanelOpen;
    },

    closeNotificationCentre: () => {
      closeNotificationPanel();
      return notifPanelOpen;
    },

    pollNotifications: async () => {
      if (!isAuthenticated) return false;
      return await pollAdminEvents({ manual: true });
    },

    getNotificationState: () => ({
      panelOpen: notifPanelOpen,
      cursor: notifCursor,
      readCursor: notifReadCursor,
      unreadCount: notifEvents.reduce((count, event) => count + (notifReadIds.has(event._key) ? 0 : 1), 0),
      eventCount: notifEvents.length,
      browserAlerts: notifBrowserAlerts,
      lastError: notifLastError,
      unavailable: notifUnavailable,
      hasFetched: notifHasFetched
    }),

    selectCustomer: async (waId) => {
      if (!isAuthenticated) {
        console.warn('Authentication required before selecting customer.');
        return false;
      }
      return await selectCustomer(waId);
    },

    sendMessage: async (text) => {
      if (!isAuthenticated) {
        console.warn('Authentication required before sending message.');
        return false;
      }
      return await sendMessage(text);
    },

    getState: () => {
      const rawR2 = currentStats?.r2 && typeof currentStats.r2 === 'object' ? currentStats.r2 : {};
      const r2 = {
        storageBytes: numberFrom(rawR2.storageBytes) ?? 0,
        classAOps: numberFrom(rawR2.classAOps) ?? 0,
        classBOps: numberFrom(rawR2.classBOps) ?? 0,
        isCapped: rawR2.isCapped === true,
        activeCapReason: typeof rawR2.activeCapReason === 'string' ? rawR2.activeCapReason : null
      };

      return {
        isAuthenticated,
        role: currentUserRole,
        activeView,
        mobileView: mobileActiveView,
        activeModal: activeModalName,
        isCustomerDrawerOpen,
        stagedAttachment: stagedAttachment ? { type: stagedAttachment.type, filename: stagedAttachment.filename } : null,
        route: !isAuthenticated
          ? '/login'
          : (activeView === 'orders'
            ? '/orders'
            : (activeView === 'waitlist'
              ? '/waitlist'
              : (activeView === 'ai-settings'
                ? '/settings/ai'
                : (activeCustomer ? `/chat/${activeCustomer.waId}` : '/conversations')))),
        aiProvidersCount: aiProvidersDraft ? aiProvidersDraft.length : 0,
        isAiDirty: isAiProvidersDirty(),
        activeCustomerWaId: activeCustomer?.waId || null,
        activeCustomerId: activeCustomer?.id || null,
        customerCount: currentConversations.length,
        messageCount: currentMessages.length,
        waitlistCount: currentWaitlist.length,
        orderCount: currentOrders.length,
        attentionOrderCount: currentOrders.filter(order => {
          const info = getStatusInfo(orderStatusRaw(order));
          return (info.tone === 'danger' || info.tone === 'warning') && isOrderRetryable(order, info);
        }).length,
        activeOrderId: activeOrder?.id || null,
        automation: automationStatus ? {
          enabled: automationStatus.enabled,
          configured: automationStatus.configured,
          paused: automationStatus.paused
        } : null,
        notifications: {
          unreadCount: notifEvents.reduce((count, event) => count + (notifReadIds.has(event._key) ? 0 : 1), 0),
          eventCount: notifEvents.length,
          readCursor: notifReadCursor,
          panelOpen: notifPanelOpen,
          polling: Boolean(notifPollTimer),
          unavailable: notifUnavailable
        },
        freeMonthlyRemaining: (() => {
          const count = numberFrom(currentStats?.monthlyServiceCount);
          const limit = numberFrom(currentStats?.monthlyServiceLimit);
          if (count !== null && limit !== null) return Math.max(0, limit - count);
          return currentStats ? 0 : 1000;
        })(),
        dailyRemaining: (() => {
          const count = numberFrom(currentStats?.dailyRecipientsCount);
          const limit = numberFrom(currentStats?.dailyRecipientsLimit);
          if (count !== null && limit !== null) return Math.max(0, limit - count);
          return currentStats ? 0 : 250;
        })(),
        cswActive: activeCustomer?.csw.isActive || false,
        cswRemainingMinutes: activeCustomer?.csw.remainingMinutes || 0,
        lastSyncTimestamp,
        r2Usage: {
          storageBytes: r2.storageBytes,
          storageMb: Number((r2.storageBytes / (1024 * 1024)).toFixed(2)),
          classAOps: r2.classAOps,
          isCapped: r2.isCapped,
          activeCapReason: r2.activeCapReason
        }
      };
    },

    getAsciiDiagram: () => {
      if (!isAuthenticated) {
        return `
+-----------------------------------------------------------------------------------------+
|                           WHATSAPP BUSINESS HUB - LOGIN                                 |
+-----------------------------------------------------------------------------------------+
|                            +-------------------------------+                            |
|                            |  [#auth-modal] Access Portal  |                            |
|                            |                               |                            |
|                            |  [#input-auth-email]          |                            |
|                            |  [ email@example.com ]        |                            |
|                            |                               |                            |
|                            |  [#input-auth-password]       |                            |
|                            |  [ •••••••••••••••• ]         |                            |
|                            |                               |                            |
|                            |  [#btn-auth-login]            |                            |
|                            |  [ Unlock Dashboard ]         |                            |
|                            +-------------------------------+                            |
+-----------------------------------------------------------------------------------------+`;
      }

      if (activeModalName === 'pdf') {
        return `
+-----------------------------------------------------------------------------------------+
| [MODAL: PDF Document Viewer] ${pdfViewerFilenameEl?.textContent || 'Prescription.pdf'}   |
+-----------------------------------------------------------------------------------------+
| [#btn-pdf-open-tab] Open Tab | [#btn-pdf-download] Download | [#btn-pdf-forward] Forward|
| [#btn-pdf-close] Close [X]                                                              |
|-----------------------------------------------------------------------------------------|
| [==================== EMBEDDED HIGH RESOLUTION PDF VIEWER ============================] |
| [ Document: AYUSH Prescription / Catalog / Invoice                                    ] |
| [ Scale: 100% | Pages: Multi-page document support                                    ] |
| [=====================================================================================] |
+-----------------------------------------------------------------------------------------+`;
      }

      if (activeModalName === 'multisend') {
        return `
+-----------------------------------------------------------------------------------------+
| [MODAL: Multi-Send & AYUSH Broadcast Campaign]                                          |
+-----------------------------------------------------------------------------------------+
| RECIPIENTS (Select All / Active CSW Only)    | COMPOSER & ATTACHMENT                    |
|----------------------------------------------+------------------------------------------|
| [x] Santhosh M K (+917904127446) [Active CSW]| [#input-ms-text] [Type announcement...]  |
| [ ] Customer B (+919876543210) [Window Close]| AYUSH Templates: [Festive 10% OFF] [Rx]  |
|                                              | Attachment: [Vydy Festive AYUSH Flyer]   |
|                                              | [#btn-ms-send] Send Broadcast (1 chosen) |
+-----------------------------------------------------------------------------------------+`;
      }

      if (activeModalName === 'forward') {
        return `
+-----------------------------------------------------------------------------------------+
| [MODAL: Forward Message]                                                                |
+-----------------------------------------------------------------------------------------+
| Forwarding: ${forwardPreviewStripEl?.textContent || 'Message Content'}                  |
| Search: [#input-forward-search]                                                         |
| [x] Select target recipients...                                                         |
| [#btn-forward-cancel] Cancel | [#btn-forward-submit] Forward Message                     |
+-----------------------------------------------------------------------------------------+`;
      }

      if (activeView === 'waitlist') {
        return `
+-----------------------------------------------------------------------------------------+
| [Header] Phone: +91 91766 50591 | [View: Waitlist (${currentWaitlist.length})] | [#btn-auth-logout]            |
+-----------------------------------------------------------------------------------------+
| [#btn-view-chat] [Messages] | *[#btn-view-waitlist] [Waitlist Requests]                 |
+-----------------------------------------------------------------------------------------+`;
      }

      if (activeView === 'orders') {
        const automation = describeAutomationStatus();
        return `
+-----------------------------------------------------------------------------------------+
| [View: Orders (${currentOrders.length})] | [${automation.label}] | [Notifications: ${notifEvents.length}] |
+-----------------------------------------------------------------------------------------+
| [Demo - no payment] [#input-order-search] [#btn-orders-refresh] [#btn-automation-pause]  |
|---------------------------------------------------------------------------------------------|
| ORDER LIST                          | ORDER DETAIL                                      |
| ${activeOrder ? `Order #${activeOrder.id} selected` : 'Select an order row'}${' '.repeat(Math.max(0, 30))}| ${orderActionError || orderActionMessage || 'Processing status and events'} |
+-----------------------------------------------------------------------------------------+`;
      }

      const stats = currentStats || { monthlyServiceCount: 0, dailyRecipientsCount: 0, walletBalance: 0.5 };
      const monthly = numberFrom(stats.monthlyServiceCount);
      const daily = numberFrom(stats.dailyRecipientsCount);
      const wallet = numberFrom(stats.walletBalance);
      const rawR2 = stats.r2 && typeof stats.r2 === 'object' ? stats.r2 : {};
      const storageBytes = numberFrom(rawR2.storageBytes) ?? 0;
      const r2Mb = (storageBytes / (1024 * 1024)).toFixed(2);
      const r2Status = rawR2.isCapped === true ? 'CAPPED' : 'SAFE';

      let out = `
+-----------------------------------------------------------------------------------------+
| [Header] Vydy WhatsApp Hub | Monthly: ${monthly ?? '—'}/1000 | Daily: ${daily ?? '—'}/250 | Bal: ${wallet !== null ? `$${wallet.toFixed(2)}` : '—'} |
| [Live Sync: Active] | R2: ${r2Mb} MB / 9.00 GB ${r2Status} | [#btn-sync-now] [Sync]                    |
+-----------------------------------------------------------------------------------------+
| [#btn-view-chat] [Messages] | [#btn-view-orders] [Orders] | [#btn-view-waitlist] [Waitlist] | [#btn-view-multisend] [Multi Send] |
+-----------------------------------------------------------------------------------------+\n`;

      if (!activeCustomer) {
        out += '| (No conversation selected - pick one from sidebar)                              |\n';
        out += '+-----------------------------------------------------------------------------------------+\n';
        return out;
      }

      out += `| CONVERSATIONS                       | CHAT: ${activeCustomer.name} (${activeCustomer.phoneNumber}) [${activeCustomer.id}]\n`;
      out += `|                                     | [CSW: ${activeCustomer.csw.label}] [#btn-search-messages] [#btn-toggle-customer-drawer]\n`;
      out += '|-------------------------------------+---------------------------------------------------|\n';
      currentMessages.slice(-5).forEach(m => {
        const who = m.direction === 'inbound' ? 'Customer' : 'Store';
        const typeInfo = m.type !== 'text' ? `[${m.type.toUpperCase()}: ${m.media_filename || 'media'}]` : '';
        const body = (m.body || typeInfo).slice(0, 35);
        out += `|                                     | ${who}: ${body}\n`;
      });
      out += '|-------------------------------------+---------------------------------------------------|\n';
      if (stagedAttachment) {
        out += `|                                     | [STAGED ATTACHMENT: ${stagedAttachment.type} - ${stagedAttachment.filename}]\n`;
      }
      out += `|                                     | [#btn-attachment] [#btn-quick-templates] [#input-msg]\n`;
      out += `|                                     | [#btn-send] Send Reply\n`;
      out += '+-----------------------------------------------------------------------------------------+\n';
      return out;
    }
  };

  // Initial Boot
  async function init() {
    setupEventListeners();
    try {
      const res = await nativeFetch('/api/auth/check');
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.authenticated) {
          currentAccountEmail = normalizeAccountEmail(data.user?.email || data.email || '');
          currentUserRole = data.user?.role || data.role || null;
          setAuthenticatedState(true);
          await Promise.all([loadStats(), loadConversations(), loadWaitlist()]);
        } else {
          currentAccountEmail = null;
          currentUserRole = null;
          setAuthenticatedState(false);
        }
      } else {
        currentAccountEmail = null;
        setAuthenticatedState(false);
      }
    } catch (err) {
      console.warn('Auth check failed:', err);
      setAuthenticatedState(false);
    } finally {
      isReadyState = true;
    }
  }

  init();
})();
