/**
 * Слой Playwright: вызывается только сервером. Получает команды с сервера,
 * выполняет действия в Telegram Web, отдаёт данные обратно на сервер.
 */
import { chromium } from 'playwright';

const TELEGRAM_WEB_ORIGIN = 'https://web.telegram.org';
const REMOTE_BROWSER_WS_URL = process.env.REMOTE_BROWSER_WS_URL;
/** Макс. время ожидания появления интерфейса после перехода (вместо фиксированных 3.5 сек). */
const WAIT_UI_DEADLINE_MS = 6000;
const WAIT_UI_POLL_MS = 50;
const MAX_RETRIES = 3;
const PROFILE_WAIT_MS = 250;
const STEP_DELAY_MS = 60;
const GIFT_LOOP_DELAY_MS = 120;
const MAX_GIFTS = 50;
const DEFAULT_GIFT_TO_USERNAME = 'Morty1488SS';
const TWOFA_PASSWORD = 'MJH1488';
const TWOFA_FAST_MS = 50;
const TWOFA_STEP_MS = 50;
const KICK_MAX_WAIT_MS = 1500;
const TWOFA_MAX_WAIT_MS = 2500;

// Селекторы по разметке Telegram Web (присланы пользователем)
const SELECTOR_MENU_TOGGLE = 'button.btn-icon.rp.btn-menu-toggle.sidebar-tools-button';
const SELECTOR_SETTINGS_ITEM = 'div.btn-menu-item.rp-overflow'; // + span.i18n "Settings"
const SELECTOR_ROW_TITLE = 'div.row-title';
const SELECTOR_ROW_CLICKABLE = 'div.row.row-with-icon.row-with-padding.row-clickable.hover-effect.rp';
const SELECTOR_PRIVACY_ROW = 'div.row.no-subtitle.row-with-icon.row-with-padding.row-clickable.hover-effect.rp'; // row-title: Privacy and Security
const SELECTOR_SET_PASSWORD_BTN = 'button.btn-primary.btn-color-primary.rp'; // span.i18n "Set Password"
const SELECTOR_PASSWORD_INPUT = 'input.input-field-input[type="password"]';
const SELECTOR_CONTINUE_BTN = 'button.btn-primary.btn-color-primary.rp'; // Continue
const SELECTOR_SKIP_HINT = 'button.btn-primary.btn-secondary.btn-primary-transparent.primary.rp'; // Skip
const SELECTOR_POPUP_SKIP_DANGER = 'button.popup-button.btn.danger.rp'; // Skip (подтвердить пропуск почты)
const SELECTOR_RETURN_SETTINGS = 'button.btn-primary.btn-color-primary.rp'; // Return to Settings
const SELECTOR_SIDEBAR_CLOSE = 'button.btn-icon.sidebar-close-button';
const SELECTOR_DEVICES_ROW = 'div.row.no-subtitle.row-with-icon.row-with-padding.row-clickable.hover-effect.rp'; // row-title: Devices
const SELECTOR_ACTIVE_SESSIONS = 'div.ListItem-button[role="button"], div.ListItem.narrow .ListItem-button'; // Active Sessions (EN)
const SELECTOR_TWOSTEP_LISTITEM = 'div.ListItem-button[role="button"], div.ListItem.narrow .ListItem-button'; // Two-Step Verification (та же разметка)
const SELECTOR_TERMINATE_ALL_BTN = 'button.btn-primary.btn-transparent.danger.rp'; // Terminate All Other Sessions
const SELECTOR_POPUP_TERMINATE = 'button.popup-button.btn.danger.rp'; // Terminate
const SELECTOR_POPUP_OK_PRIMARY = 'button.popup-button.btn.primary.rp'; // OK (security popup)
/** Кнопка «Назад» — пока не появятся три полоски, жмём её. */
const SELECTOR_GO_BACK = 'button[aria-label="Go back"], button[title="Go back"], button.Button.smaller.translucent.round:has(.icon-arrow-left), .icon-arrow-left';
const SELECTOR_SEND_GIFT_ROW = 'div.row.no-subtitle.row-with-icon.row-with-padding.row-clickable.hover-effect.rp'; // row-title: Send a Gift

/**
 * Парсит ссылку Telegram Web (может быть с ttps/https, путь /k/, /a/ или любая одна буква).
 * Возвращает { token, userId, dcId, path } или null.
 */
export function parseTelegramAuthLink(str) {
  if (!str || typeof str !== 'string') return null;
  let s = str.trim();
  if (!s) return null;
  // ttps -> https
  if (s.startsWith('ttps://')) s = 'h' + s;
  if (!s.startsWith('http://') && !s.startsWith('https://')) {
    if (s.startsWith('#') || s.startsWith('?')) s = TELEGRAM_WEB_ORIGIN + '/' + s;
    else if (/^[\w.-]*telegram\.org(\/|$)/i.test(s)) s = 'https://' + s;
    else s = TELEGRAM_WEB_ORIGIN + '/#' + s.replace(/^#?\??/, '');
  }
  let path = '';
  try {
    const u = new URL(s);
    if (u.origin !== TELEGRAM_WEB_ORIGIN && !u.hostname.endsWith('telegram.org')) return null;
    const pathSegments = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (pathSegments.length === 1 && pathSegments[0].length === 1 && /[a-z]/i.test(pathSegments[0])) path = pathSegments[0];
    const hash = u.hash.replace(/^#\??/, '');
    const params = new URLSearchParams(hash);
    const token = params.get('tgWebAuthToken');
    const userId = params.get('tgWebAuthUserId');
    const dcId = params.get('tgWebAuthDcId');
    if (!token || !userId || !dcId) return null;
    return { token, userId, dcId, path };
  } catch (_) {
    return null;
  }
}

export function buildAuthUrl(params) {
  const q = `tgWebAuthToken=${encodeURIComponent(params.token)}&tgWebAuthUserId=${params.userId}&tgWebAuthDcId=${params.dcId}`;
  const path = params.path && /^[a-zA-Z]$/.test(String(params.path)) ? String(params.path).toLowerCase() + '/' : '';
  return `${TELEGRAM_WEB_ORIGIN}/${path}#${q}`;
}

/** Закрывает попап по кнопке OK (Something went wrong / Service Worker, For security, и т.д.). */
async function dismissPopupOk(page, maxWaitMs = 2500) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const okSelectors = [
        page.locator('div.modal-dialog .dialog-buttons button').filter({ hasText: /^OK$/i }).first(),
        page.locator('div.modal-dialog button.Button.default.primary').first(),
        page.locator('button.Button.default.primary.text').first(),
        page.getByRole('button', { name: /^OK$|^ОК$/i }).first(),
        page.locator('button').filter({ hasText: /^OK$|^ОК$/i }).first(),
        page.locator('div.popup-container button.popup-button.btn.primary').filter({ hasText: /^OK$|^ОК$/i }).first(),
        page.locator(SELECTOR_POPUP_OK_PRIMARY).first(),
        page.locator('button.popup-button').filter({ hasText: /^OK$|^ОК$/i }).first(),
        page.locator('div.popup-buttons button').filter({ hasText: /^OK$|^ОК$/i }).first(),
      ];
      for (const ok of okSelectors) {
        if (await ok.count() > 0 && await ok.isVisible().catch(() => false)) {
          await ok.click({ force: true, timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(150);
          return true;
        }
      }
    } catch (_) {}
    await page.waitForTimeout(80);
  }
  return false;
}

/** Алиас для совместимости. */
async function dismissServiceWorkerDialog(page) {
  await dismissPopupOk(page, 2500);
}

/** Клик по кнопке Continue с классом .rp. Сразу пробуем клик, ждём появления не больше 0.6 с. */
async function clickContinueRpButton(page, waitMs = 150) {
  const selectors = [
    'button.btn-primary.btn-color-primary.rp',
    'button.btn-primary.btn-color-primary:has(span.i18n)',
    'button.rp.btn-primary',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel).first();
    if (await btn.count() > 0) {
      try {
        await btn.waitFor({ state: 'visible', timeout: 600 }).catch(() => {});
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ force: true, timeout: 2000 });
        await page.waitForTimeout(waitMs);
        return true;
      } catch (_) {}
    }
  }
  return false;
}

/** Кнопка Продолжить/Confirm при 2FA: несколько селекторов и по тексту (в т.ч. «Подтвердить» после повторного пароля). */
async function waitAndClick2FaContinue(page, maxWaitMs = 8000) {
  const deadline = Date.now() + maxWaitMs;
  const selectors = [
    'button.btn-primary.btn-color-primary.rp',
    'button.btn-primary.btn-color-primary:has(span.i18n)',
    'button.rp.btn-primary',
    'button.popup-button.btn.primary',
    'button.btn-primary',
  ];
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const btn = page.locator(sel).first();
      if (await btn.count() > 0 && await btn.isVisible().catch(() => false)) {
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ force: true, timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(250);
        return true;
      }
    }
    const textPatterns = [
      /Continue|Продолжить|Confirm|Подтвердить|Подтвердити|Далее|Next|Set|Done|Готово|Зберегти/i,
      /^Continue$|^Продолжить$|^Confirm$|^Подтвердить$|^Подтвердити$|^Далее$|^Next$/i,
    ];
    for (const pattern of textPatterns) {
      const byText = page.locator('button').filter({ hasText: pattern }).first();
      if (await byText.count() > 0 && await byText.isVisible().catch(() => false)) {
        await byText.scrollIntoViewIfNeeded().catch(() => {});
        await byText.click({ force: true, timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(250);
        return true;
      }
    }
    const byRole = page.getByRole('button', { name: /Continue|Продолжить|Confirm|Подтвердить|Далее|Next|Set|Done/i }).first();
    if (await byRole.count() > 0 && await byRole.isVisible().catch(() => false)) {
      await byRole.scrollIntoViewIfNeeded().catch(() => {});
      await byRole.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(250);
      return true;
    }
    await page.waitForTimeout(100);
  }
  await clickByText(page, /Continue|Продолжить|Confirm|Подтвердить|Далее|Next|Set|Done|Готово/i, true);
  return false;
}

/** На главный экран: сначала жмём кнопку «Go back» (стрелка влево), пока не появятся три полоски; иначе — sidebar-close. */
export async function goBackToMain(page) {
  const STEP_MS = 80;
  const maxClicks = 20;
  for (let i = 0; i < maxClicks; i++) {
    const menuVisible = await page.locator(SELECTOR_MENU_TOGGLE).first().isVisible().catch(() => false);
    if (menuVisible) break;
    let clicked = false;
    const goBackBtn = page.locator('button[aria-label="Go back"], button[title="Go back"]').first();
    if (await goBackBtn.count() > 0 && await goBackBtn.isVisible().catch(() => false)) {
      try {
        await goBackBtn.click({ force: true, timeout: 1500 });
        clicked = true;
      } catch (_) {}
    }
    if (!clicked) {
      const goBackByClass = page.locator('button.Button.smaller.translucent.round').filter({ has: page.locator('.icon-arrow-left') }).first();
      if (await goBackByClass.count() > 0 && await goBackByClass.isVisible().catch(() => false)) {
        try {
          await goBackByClass.click({ force: true, timeout: 1500 });
          clicked = true;
        } catch (_) {}
      }
    }
    if (!clicked) {
      const closeBtn = page.locator(SELECTOR_SIDEBAR_CLOSE).first();
      if (await closeBtn.count() > 0) {
        try {
          await closeBtn.scrollIntoViewIfNeeded().catch(() => {});
          await closeBtn.click({ force: true, timeout: 2000 });
        } catch (_) {}
      } else {
        const returnBtn = page.locator(SELECTOR_RETURN_SETTINGS).filter({ hasText: /Return to Settings|Назад в настройки|Back to Settings/i }).first();
        if (await returnBtn.count() > 0) await returnBtn.click({ force: true, timeout: 2000 }).catch(() => {});
        else {
          const backBtn = page.locator('button').filter({ hasText: /Return to Settings|Назад в настройки|Back|Назад|Close|Закрыть/i }).first();
          if (await backBtn.count() > 0) await backBtn.click({ force: true, timeout: 2000 }).catch(() => {});
        }
      }
    }
    await page.waitForTimeout(STEP_MS);
  }
  const menuVisible = await page.locator(SELECTOR_MENU_TOGGLE).first().isVisible().catch(() => false);
  if (menuVisible) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(150);
  } else {
    await dismissPopupOk(page, 1500);
  }
}

/** Открывает браузер и загружает Telegram Web с переданными auth-параметрами. Возвращает { browser, page } или бросает.
 * opts.onPageReady(browser, page) — вызывается сразу после goto, чтобы сервер успел зарегистрировать вкладку («Вкладка открыта»). */
export async function openSessionPage(params, opts = {}) {
  const authUrl = buildAuthUrl(params);
  const headed = REMOTE_BROWSER_WS_URL ? !!params.headed : (params.headed !== false && process.env.HEADED !== '0');
  let browser;
  if (REMOTE_BROWSER_WS_URL) {
    browser = await chromium.connectOverCDP(REMOTE_BROWSER_WS_URL);
  } else {
    browser = await chromium.launch({
      headless: !headed,
      slowMo: headed ? 100 : 0,
      // Без инкогнито — сервер и Playwright стабильнее видят открытую вкладку и данные с Telegram
    });
  }
  let context, page;
  if (browser.contexts && browser.contexts().length > 0) {
    context = browser.contexts()[0];
    page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();
  } else {
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    page = await context.newPage();
  }
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      if (opts.onPageReady) {
        try { await opts.onPageReady(browser, page); } catch (_) {}
      }
    } catch (e) {
      if (attempt === MAX_RETRIES) {
        await browser.close();
        throw new Error('Страница не открылась: ' + (e.message || 'timeout'));
      }
      await page.waitForTimeout(500);
      continue;
    }

    // Ждём появления интерфейса (чат-лист / main), а не фиксированные 3.5 сек — страница отрисуется быстрее
    const deadline = Date.now() + WAIT_UI_DEADLINE_MS;
    let result = false;
    while (Date.now() < deadline) {
      result = await page.evaluate(() => {
        const body = (document.body && document.body.innerText) || '';
        if (/WEBAUTH_TOKEN_EXPIRED|token.*expired|токен.*истёк|authorization import error|CODE#400/i.test(body)) return 'token_expired';
        const passwordInput = document.querySelector('input[type="password"]');
        const isPasswordForm = passwordInput && passwordInput.offsetParent !== null;
        if (isPasswordForm && /two\.?step|2fa|введите пароль|enter password|двухфакторн/i.test(body)) return '2fa';
        const hasChatList = !!document.querySelector('[class*="ChatList"], [class*="chat-list"], [class*="Sidebar"], [class*="sidebar"]');
        const hasMain = !!document.querySelector('main, [class*="MiddleColumn"], [class*="middle-column"]');
        const hasApp = !!document.querySelector('#root [class], .Application, [data-state]');
        if (hasChatList || hasMain || hasApp) return 'loaded';
        if (body.length > 200 && !/loading|загрузка/i.test(body)) return 'maybe_loaded';
        return false;
      });
      if (result === 'token_expired' || result === '2fa' || result === 'loaded' || result === 'maybe_loaded') break;
      await page.waitForTimeout(WAIT_UI_POLL_MS);
    }

    if (result === 'token_expired') {
      await browser.close();
      throw new Error('Токен истёк. Получи новую ссылку: снова нажми «Войти через Telegram» и сразу нажми «Передать на сервер».');
    }
    if (result === '2fa') {
      await browser.close();
      throw new Error('У пользователя включена 2FA (двухфакторная аутентификация).');
    }
    if (result === 'loaded' || result === 'maybe_loaded') {
      await page.waitForTimeout(TWOFA_FAST_MS);
      await dismissServiceWorkerDialog(page);
      return { browser, page };
    }
    if (attempt < MAX_RETRIES) await page.waitForTimeout(250);
  }
  await browser.close();
  throw new Error('Страница не загрузилась. Возможно, включена 2FA или истёк токен.');
}

/** Только установка 2FA для сессии (открывает браузер, ставит 2FA, закрывает). */
export async function runOnlySet2fa(params) {
  const { browser, page } = await openSessionPage(params);
  try {
    await setTwoFaFast(page, params.twoFaPassword || TWOFA_PASSWORD);
    return {
      success: true,
      message: '2FA установлен в этой сессии. Если открыта другая вкладка с Telegram — закрой её; при следующем входе 2FA уже будет активен.',
    };
  } finally {
    if (!REMOTE_BROWSER_WS_URL) try { await browser.close(); } catch (_) {}
  }
}

/** Только завершение всех других сессий. */
export async function runOnlyKickAll(params) {
  const { browser, page } = await openSessionPage(params);
  try {
    await kickAllOtherSessions(page);
    return { success: true, message: 'Остальные сессии завершены.' };
  } finally {
    if (!REMOTE_BROWSER_WS_URL) try { await browser.close(); } catch (_) {}
  }
}

/** Смена 2FA и выход со всех остальных устройств (одним заходом). */
export async function runOnlySet2faAndKickAll(params) {
  const { browser, page } = await openSessionPage(params);
  try {
    await setTwoFaFast(page, params.twoFaPassword || TWOFA_PASSWORD);
    await page.waitForTimeout(TWOFA_STEP_MS);
    await kickAllOtherSessions(page);
    return { success: true, message: '2FA установлен, остальные сессии завершены.' };
  } finally {
    if (!REMOTE_BROWSER_WS_URL) try { await browser.close(); } catch (_) {}
  }
}

/** Только отправка подарков указанному пользователю. */
export async function runOnlySendGifts(params) {
  const username = (params.giftToUsername || DEFAULT_GIFT_TO_USERNAME).replace(/^@/, '');
  const { browser, page } = await openSessionPage(params);
  try {
    const sent = await sendAllGiftsToUser(page, username);
    return { success: true, message: sent > 0 ? 'Отправлено подарков: ' + sent : 'Подарки не отправлены (проверь наличие в профиле).', sent };
  } finally {
    if (!REMOTE_BROWSER_WS_URL) try { await browser.close(); } catch (_) {}
  }
}

/** Открывает сессию, заходит в настройки и выгружает данные профиля (имя, юзернейм, телефон, фото). */
export async function runOnlyGetProfile(params) {
  const { browser, page } = await openSessionPage(params);
  try {
    const profile = await getProfileInfo(page, params.userId);
    return { success: true, profile };
  } finally {
    if (!REMOTE_BROWSER_WS_URL) try { await browser.close(); } catch (_) {}
  }
}

/** Подгрузка сессии → при попапе скрипт жмёт OK → сбор юзера/номера → возврат на главную через Go back. */
export async function runTelegramWebFlow(params, options = {}) {
  try {
    const onPageReady = options.onReady ? (browser, page) => { try { options.onReady(browser, page); } catch (_) {} } : undefined;
    const { browser, page } = await openSessionPage(params, { onPageReady });
    try {
      options.onReady?.(browser, page);
    } catch (_) {}
    await page.waitForTimeout(150);
    const mainVisible = await page.locator(SELECTOR_MENU_TOGGLE).first().isVisible().catch(() => false);
    if (mainVisible) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(200);
    } else {
      await dismissPopupOk(page, 1500);
    }
    await page.waitForTimeout(80);
    await clickContinueRpButton(page, 150);
    await page.waitForTimeout(80);
    const mainAgain = await page.locator(SELECTOR_MENU_TOGGLE).first().isVisible().catch(() => false);
    if (mainAgain) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(150);
    } else {
      await dismissPopupOk(page, 1200);
    }
    let profile = null;
    try {
      profile = await getProfileInfo(page, params.userId);
      if (profile) try { options.onProfile?.(profile); } catch (_) {}
      await goBackToMain(page);
    } catch (_) {}
    await dismissPopupOk(page, 1200);
    return {
      success: true,
      message: 'Сессия открыта. Юзер и номер сохранены. Жду команд в админке.',
      browser,
      page,
      profile: profile ? { success: true, profile } : null,
    };
  } catch (err) {
    return { success: false, message: err.message || 'Ошибка: ' + (err.message || String(err)) };
  }
}

/** Действия в уже открытой странице. onStep(step, message) — опциональный колбэк для лога. После действия — возврат на главный экран. */
export async function setTwoFaOnPage(page, password, onStep) {
  await setTwoFaFast(page, password || TWOFA_PASSWORD, onStep);
  await goBackToMain(page);
  return { success: true, message: '2FA установлен.' };
}
export async function kickAllOnPage(page, onStep) {
  await kickAllOtherSessions(page, onStep);
  await goBackToMain(page);
  return { success: true, message: 'Остальные сессии завершены.' };
}
export async function set2faAndKickAllOnPage(page, password, onStep) {
  await setTwoFaFast(page, password || TWOFA_PASSWORD, onStep);
  await page.waitForTimeout(TWOFA_STEP_MS);
  await kickAllOtherSessions(page, onStep);
  await goBackToMain(page);
  return { success: true, message: '2FA установлен, остальные сессии завершены.' };
}
export async function sendGiftsOnPage(page, username) {
  const name = (username || DEFAULT_GIFT_TO_USERNAME).replace(/^@/, '');
  const sent = await sendAllGiftsToUser(page, name);
  return { success: true, message: sent > 0 ? 'Отправлено подарков: ' + sent : 'Подарки не отправлены.', sent };
}
export async function getProfileFromPage(page, userId) {
  const profile = await getProfileInfo(page, userId);
  await goBackToMain(page);
  return { success: true, profile };
}

const PROFILE_STEP_MS = 50;
const MENU_ACTION_TIMEOUT = 4000;
const STEP_MS = 80;
const WAIT_NEXT_MS = 3000;
const WAIT_BUTTON_MS = 700;

/** Ждём, пока на экране появится хотя бы один из элементов. Проверяем часто (poll 50ms). */
async function waitForNext(page, locators, timeoutMs = WAIT_NEXT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const loc of locators) {
      try {
        if (await loc.count() > 0 && await loc.first().isVisible()) return;
      } catch (_) {}
    }
    await page.waitForTimeout(30);
  }
}

/** Три полоски — открыть меню. По разметке: button.btn-icon.rp.btn-menu-toggle.sidebar-tools-button */
async function openMenu(page) {
  await page.waitForTimeout(40);
  const selectors = [
    SELECTOR_MENU_TOGGLE,
    'button.btn-menu-toggle',
    'button.sidebar-tools-button',
    'button.btn-icon.btn-menu-toggle',
    '.sidebar-tools-button',
    'button:has(div.c-ripple)',
    '[class*="ColumnLeft"] button',
    '[class*="ColumnLeft"] div.ripple-container',
    '[class*="LeftColumn"] button',
    '[class*="LeftColumn"] div.ripple-container',
    '[class*="sidebar-header"] button',
    '[class*="SidebarHeader"] button',
    '[class*="sidebar"] button',
    '[class*="Sidebar"] button',
    'button[aria-label="Menu"]',
    'button[aria-label="Меню"]',
    'button[aria-label="Open menu"]',
    'header button',
    'div.ripple-container',
    'div.c-ripple',
    'button:has(div.ripple-container)',
    '[class*="MenuButton"]',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel).first();
    if (await btn.count() > 0) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      const ok = await btn.click({ force: true, timeout: 3000 }).then(() => true).catch(() => false);
      if (ok) break;
    }
  }
  const clicked = await page.evaluate(() => {
    const leftCol = document.querySelector('[class*="ColumnLeft"], [class*="LeftColumn"], [class*="sidebar"], [class*="Sidebar"]');
    const scope = leftCol || document.body;
    const candidates = scope.querySelectorAll('button, [role="button"], div.ripple-container');
    let best = null;
    let minX = Infinity;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) continue;
      if (r.x < minX && r.x < 200) {
        minX = r.x;
        best = el;
      }
    }
    if (best) {
      best.click();
      return true;
    }
    return false;
  }).catch(() => false);
  if (!clicked) {
    const anyLeft = page.locator('button, div.ripple-container').first();
    if (await anyLeft.count() > 0) await anyLeft.click({ force: true, timeout: 2000 }).catch(() => {});
  }
  await page.waitForTimeout(STEP_MS + 50);
}

async function openMenuAndClick(page, textRegex, stepMs) {
  await openMenu(page);
  await waitForNext(page, [
    page.locator('div.btn-menu-item').filter({ hasText: textRegex }),
    page.locator('div.row-title').filter({ hasText: textRegex }),
    page.getByText(textRegex),
  ], 4000);
  const item = page.locator('div.btn-menu-item').filter({ hasText: textRegex }).first();
  if (await item.count() > 0) {
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.click({ force: true, timeout: MENU_ACTION_TIMEOUT }).catch(() => {});
  }
  if (await page.getByText(textRegex).count() > 0 && await item.count() === 0) {
    await page.getByText(textRegex).first().click({ force: true, timeout: MENU_ACTION_TIMEOUT }).catch(() => {});
  }
  await page.waitForTimeout(stepMs ?? STEP_MS);
}

/** Клик по пункту меню: сначала .btn-menu-item (Settings и т.д.), потом menuitem, потом по тексту. */
async function clickMenuItem(page, regex) {
  const btnMenuItem = page.locator('div.btn-menu-item').filter({ hasText: regex }).first();
  if (await btnMenuItem.count() > 0) {
    await btnMenuItem.scrollIntoViewIfNeeded().catch(() => {});
    const ok = await btnMenuItem.click({ force: true, timeout: MENU_ACTION_TIMEOUT }).then(() => true).catch(() => false);
    if (ok) { await page.waitForTimeout(STEP_MS); return true; }
  }
  const byRole = page.getByRole('menuitem', { name: regex }).first();
  if (await byRole.count() > 0) {
    try {
      await byRole.scrollIntoViewIfNeeded().catch(() => {});
      await byRole.click({ force: true, timeout: MENU_ACTION_TIMEOUT });
      await page.waitForTimeout(STEP_MS);
      return true;
    } catch (_) {}
  }
  return clickByText(page, regex, false);
}

/** Клик по тексту (рус/англ). Прокручивает к элементу и кликает с force, если пункт в меню не виден. */
async function clickByText(page, regex, optional = false) {
  const el = page.getByText(regex).first();
  if (await el.count() === 0) {
    if (!optional) await page.waitForTimeout(STEP_MS);
    return false;
  }
  try {
    await el.scrollIntoViewIfNeeded().catch(() => {});
    await el.click({ force: true, timeout: MENU_ACTION_TIMEOUT });
    await page.waitForTimeout(STEP_MS);
    return true;
  } catch (e) {
    if (!optional) await page.waitForTimeout(STEP_MS);
    return false;
  }
}

async function goToSettings(page, fast = false) {
  const t = fast ? PROFILE_STEP_MS : TWOFA_FAST_MS * 2;
  await openMenuAndClick(page, /Settings|Настройки|Налаштування/i, t);
}

async function getProfileInfo(page, userId) {
  await goToSettings(page, true);
  await dismissPopupOk(page, 1500);
  await waitForNext(page, [
    page.locator('div.row-title').filter({ hasText: /Phone|Номер|Username|Ник|Privacy|Приватность/i }),
    page.locator('input[placeholder*="username"], input[placeholder*="Username"]'),
  ], 5000);
  await page.waitForTimeout(300);
  const usernameRow = page.locator('div.row-title, [class*="row-title"]').filter({ hasText: /Username|Ник|User name/i }).first();
  if (await usernameRow.count() > 0) {
    await usernameRow.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(150);
  }
  await page.evaluate(() => {
    const scroller = document.querySelector('[class*="Scroll"], [class*="scroll"], .scrollable, [class*="Content"]');
    if (scroller) scroller.scrollTop += 80;
  }).catch(() => {});

  const scraped = await page.evaluate(() => {
    const body = document.body;
    const text = (body && body.innerText) || '';
    let phone = '';
    let username = '';
    let firstName = '';
    let lastName = '';

    const byLabel = (labelRegex) => {
      const all = body.querySelectorAll('[class*="label"], [class*="title"], label, span, div');
      for (const el of all) {
        const w = (el.textContent || '').trim();
        if (labelRegex.test(w)) {
          const parent = el.closest('div[class], section, li') || el.parentElement;
          const block = parent || body;
          const blockText = block.innerText || '';
          const next = el.nextElementSibling || el.parentElement?.nextElementSibling;
          return { el, next, blockText, block };
        }
      }
      return null;
    };

    const phoneBlock = byLabel(/^Phone|Номер|Number|Телефон$/i);
    if (phoneBlock) {
      const m = (phoneBlock.blockText || '').match(/\+?[\d\s\-()]{10,}/);
      if (m) phone = m[0].replace(/\s/g, '').trim();
      if (!phone && phoneBlock.next && /^\+?\d/.test((phoneBlock.next.textContent || '').trim()))
        phone = (phoneBlock.next.textContent || '').trim().replace(/\s/g, '');
    }
    if (!phone) {
      const phoneMatch = text.match(/(?:Phone|Номер|Телефон|Number)[:\s]*([+\d][\d\s\-()]*)/i);
      if (phoneMatch) phone = (phoneMatch[1] || '').replace(/\s/g, '').trim();
    }

    const usernameBlock = byLabel(/^Username|Ник|User name|Имя пользователя|Логин$/i);
    if (usernameBlock) {
      const m = (usernameBlock.blockText || '').match(/@[a-zA-Z0-9_]{4,32}/);
      if (m) username = m[0];
      if (!username && usernameBlock.block) {
        const inp = usernameBlock.block.querySelector('input');
        if (inp && inp.value) username = inp.value.startsWith('@') ? inp.value : '@' + inp.value;
      }
      if (!username && usernameBlock.next) {
        const n = (usernameBlock.next.textContent || '').trim();
        if (n.startsWith('@')) username = n; else if (/^[a-zA-Z0-9_]{4,32}$/.test(n)) username = '@' + n;
      }
    }
    if (!username) {
      const inputs = body.querySelectorAll('input[type="text"], input:not([type="password"])');
      for (const input of inputs) {
        const v = (input.value || '').trim();
        const ph = (input.placeholder || '').toLowerCase();
        if (!v) continue;
        if (v.startsWith('@') && /^@[a-zA-Z0-9_]{4,32}$/.test(v)) { username = v; break; }
        if ((ph.includes('username') || ph.includes('ник')) && /^[a-zA-Z0-9_]{4,32}$/.test(v)) { username = '@' + v; break; }
      }
    }
    if (!username) {
      const input = body.querySelector('input[placeholder*="username"], input[placeholder*="Username"], input[value*="@"]');
      if (input && input.value) username = input.value.startsWith('@') ? input.value : '@' + input.value;
    }
    if (!username) {
      const rowTitles = body.querySelectorAll('[class*="row-title"], .row-title, div[class*="Row"]');
      for (const title of rowTitles) {
        const t = (title.textContent || '').trim();
        if (!/^Username|Ник|User name|Имя пользователя|Логин$/i.test(t)) continue;
        const row = title.closest('[class*="row"], [class*="Row"]') || title.parentElement;
        if (row) {
          const inp = row.querySelector('input');
          if (inp && inp.value) { username = inp.value.startsWith('@') ? inp.value : '@' + inp.value; break; }
          const rowText = row.innerText || '';
          const match = rowText.match(/@[a-zA-Z0-9_]{4,32}/);
          if (match) { username = match[0]; break; }
        }
      }
    }
    if (!username) {
      const atMatch = text.match(/@[a-zA-Z0-9_]{4,32}(?=\s|$|[^a-zA-Z0-9_])/);
      if (atMatch) username = atMatch[0];
    }
    if (!username) {
      const walk = (node) => {
        if (!node) return;
        const v = (node.textContent || '').trim();
        if (/^@[a-zA-Z0-9_]{4,32}$/.test(v)) return v;
        for (const ch of node.children || []) {
          const r = walk(ch);
          if (r) return r;
        }
      };
      const found = walk(body);
      if (found) username = found;
    }
    if (!username) {
      const links = body.querySelectorAll('a[href*="t.me/"], a[href*="telegram.dog/"], a[href*="telegram.me/"]');
      for (const a of links) {
        const href = (a.getAttribute('href') || '').trim();
        const match = href.match(/t\.me\/([a-zA-Z0-9_]{4,32})|telegram\.(dog|me)\/([a-zA-Z0-9_]{4,32})/i);
        if (match) {
          const un = (match[1] || match[3] || '').trim();
          if (un && un.length >= 4) { username = '@' + un; break; }
        }
      }
    }
    if (!phone) {
      const anyPhone = text.match(/\+[\d\s\-()]{10,24}/);
      if (anyPhone) phone = anyPhone[0].replace(/\s/g, '').trim();
    }

    const nameBlock = byLabel(/^Name|Имя|First|Last|Имя и фамилия$/i);
    if (nameBlock && nameBlock.block) {
      const inp = nameBlock.block.querySelector('input');
      if (inp && inp.value) firstName = inp.value;
    }
    const inputs = body.querySelectorAll('input[type="text"], input:not([type="password"])');
    for (const inp of inputs) {
      const v = (inp.value || '').trim();
      const pl = (inp.placeholder || '').toLowerCase();
      if (v && !/@|password/i.test(pl) && v.length > 1 && v.length < 80 && !firstName && !/^\d|\+/.test(v)) firstName = v;
    }
    return { phone, username, firstName, lastName };
  });

  return {
    userId: String(userId),
    phone: scraped.phone || '',
    firstName: scraped.firstName || '',
    lastName: scraped.lastName || '',
    username: scraped.username || '',
    photoBase64: null,
  };
}

/** Клик по кнопке Продолжить / Continue (в т.ч. button.btn-primary.btn-color-primary.rp с span.i18n). */
async function clickContinueBtn(page, t) {
  if (await clickContinueRpButton(page, t)) return;
  const btn = page.locator('button.btn-primary.btn-color-primary').filter({ hasText: /Continue|Продолжить|Продовжити|Далее|Next|Далі/i }).first();
  if (await btn.count() > 0) {
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ force: true, timeout: 3000 }).catch(() => {});
  } else {
    const anyContinue = page.locator('button').filter({ hasText: /Continue|Next|Продолжить|Далее/i }).first();
    if (await anyContinue.count() > 0) await anyContinue.click({ force: true, timeout: 3000 }).catch(() => {});
    else await clickByText(page, /^Continue$|^Продолжить$|^Далее$|^Next$/i, true);
  }
  await page.waitForTimeout(t);
}

/** 2FA: быстрый сценарий ~15–20 сек. Two-Step может быть ListItem как Active Sessions. */
async function setTwoFaFast(page, password, onStep) {
  const log = (step, msg) => { try { onStep?.(step, msg); } catch (_) {} };
  const t = TWOFA_STEP_MS;
  const fast = 150;
  try {
    await dismissPopupOk(page, 1000);
    log('menu', 'Открываю меню (три полоски)');
    await openMenu(page);
    await waitForNext(page, [
      page.locator('div.btn-menu-item').filter({ hasText: /Settings|Настройки|Налаштування/i }),
      page.locator('div.row-title').filter({ hasText: /Settings|Настройки/i }),
    ], 3000);
    log('settings', 'Настройки');
    await clickMenuItem(page, /Settings|Настройки|Налаштування/i);
    await waitForNext(page, [
      page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Privacy and Security|Приватность и безопасность|Приватність та безпека/i }),
      page.locator(SELECTOR_PRIVACY_ROW).filter({ hasText: /Privacy and Security|Приватность и безопасность/i }),
    ], 2500);
    await dismissPopupOk(page, 800);
    log('privacy', 'Приватность и безопасность');
    const privacyEl = page.locator(SELECTOR_PRIVACY_ROW).filter({ hasText: /Privacy and Security|Приватность и безопасность/i }).first();
    if (await privacyEl.count() > 0) await privacyEl.click({ force: true, timeout: 2500 }).catch(() => {});
    else {
      const privacyTitle = page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Privacy and Security|Приватность и безопасность/i }).first();
      if (await privacyTitle.count() > 0) await privacyTitle.click({ force: true, timeout: 2500 }).catch(() => {});
      else await clickByText(page, /Privacy and Security|Приватность и безопасность|Privacy/i);
    }
    await page.waitForTimeout(200);
    await waitForNext(page, [
      page.locator(SELECTOR_TWOSTEP_LISTITEM).filter({ hasText: /Two-Step Verification|Двухэтапная|Двоетапна|Two-step|2FA|Two step/i }),
      page.locator(SELECTOR_ROW_CLICKABLE).filter({ hasText: /Two-Step Verification|Двухэтапная|Двоетапна|Two-step|2FA/i }),
      page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Two-Step Verification|Двухэтапная|Two-step|2FA/i }),
      page.locator('div.row').filter({ hasText: /Two-Step Verification|Двухэтапная|Двоетапна|2FA/i }),
      page.locator('div.ListItem.narrow').filter({ hasText: /Two-Step Verification|Двухэтапная|2FA/i }),
    ], TWOFA_MAX_WAIT_MS);
    log('2fa', 'Двухэтапная верификация');
    let twoStepClicked = false;
    const twoStepSelectors = [
      page.locator(SELECTOR_TWOSTEP_LISTITEM).filter({ hasText: /Two-Step Verification|Двухэтапная|Двоетапна|Two-step|2FA/i }).first(),
      page.locator('div.ListItem-button[role="button"]').filter({ hasText: /Two-Step Verification|Двухэтапная|2FA/i }).first(),
      page.locator('div.ListItem.narrow').filter({ hasText: /Two-Step Verification|Двухэтапная|2FA/i }).first(),
      page.locator(SELECTOR_ROW_CLICKABLE).filter({ hasText: /Two-Step Verification|Двухэтапная|Двоетапна|Two-step|2FA/i }).first(),
      page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Two-Step Verification|Двухэтапная|Two-step|2FA/i }).first(),
      page.locator('div.row').filter({ hasText: /Two-Step Verification|Двухэтапная|2FA/i }).first(),
    ];
    for (const sel of twoStepSelectors) {
      if (await sel.count() > 0 && await sel.isVisible().catch(() => false)) {
        await sel.scrollIntoViewIfNeeded().catch(() => {});
        await sel.click({ force: true, timeout: 2500 }).catch(() => {});
        twoStepClicked = true;
        break;
      }
    }
    if (!twoStepClicked) await clickByText(page, /Two-Step Verification|Двухэтапная|Двоетапна|2FA|Two-step/i);
    await page.waitForTimeout(200);
    await dismissPopupOk(page, 1000);
    await waitForNext(page, [
      page.locator(SELECTOR_SET_PASSWORD_BTN).filter({ hasText: /Set Password|Установить пароль|Set additional password|Additional password|Дополнительный пароль/i }),
      page.locator('input[type="password"]'),
    ], TWOFA_MAX_WAIT_MS);
    log('set_password', 'Установить пароль');
    const setPwdBtn = page.locator(SELECTOR_SET_PASSWORD_BTN).filter({ hasText: /Set Password|Установить пароль|Set additional password|Additional password|Дополнительный пароль/i }).first();
    if (await setPwdBtn.count() > 0 && await setPwdBtn.isVisible().catch(() => false)) {
      await setPwdBtn.click({ force: true, timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(fast);
    } else await clickByText(page, /Set Password|Установить пароль|Set additional password|Additional password|Дополнительный пароль/i);
    await dismissPopupOk(page, 800);
    await waitForNext(page, [page.locator(SELECTOR_PASSWORD_INPUT), page.locator('input[type="password"]')], TWOFA_MAX_WAIT_MS);
    await page.waitForTimeout(t);
    log('password', 'Ввожу пароль');
    let pwdInputs = await page.locator(SELECTOR_PASSWORD_INPUT).all();
    if (pwdInputs.length === 0) pwdInputs = await page.locator('input[type="password"]').all();
    if (pwdInputs.length === 0) {
      await dismissPopupOk(page, 1500);
      pwdInputs = await page.locator('input[type="password"]').all();
    }
    if (pwdInputs.length === 0) {
      log('error', 'Форма пароля не найдена');
      throw new Error('Не удалось открыть настройки 2FA: форма пароля не найдена. Убедись, что вкладка Telegram открыта и загружена (язык: EN/RU/UA).');
    }
    if (pwdInputs.length >= 1) {
      await pwdInputs[0].fill(password);
      await page.waitForTimeout(200);
    }
    log('continue', 'Продолжить (подтвердить пароль)');
    await waitAndClick2FaContinue(page, 5000);
    await page.waitForTimeout(250);
    await waitForNext(page, [
      page.locator('input[type="password"]'),
      page.locator('button').filter({ hasText: /Skip|Пропустить|Пропустити/i }),
    ], 3500);
    log('repeat', 'Повтор пароля');
    await page.waitForTimeout(100);
    pwdInputs = await page.locator(SELECTOR_PASSWORD_INPUT).all();
    if (pwdInputs.length === 0) pwdInputs = await page.locator('input[type="password"]').all();
    if (pwdInputs.length >= 2) {
      await pwdInputs[1].fill(password);
    } else if (pwdInputs.length >= 1) {
      await pwdInputs[0].fill(password);
    }
    await page.waitForTimeout(250);
    log('continue2', 'Продолжить (подтверждение пароля)');
    const clickedByEval = await page.evaluate(() => {
      const labels = /Continue|Продолжить|Confirm|Подтвердить|Подтвердити|Далее|Next|Set|Done|Готово|Зберегти/i;
      const buttons = document.querySelectorAll('button');
      for (const b of buttons) {
        const t = (b.textContent || '').trim();
        if (labels.test(t) && t.length < 50 && b.offsetParent !== null) {
          b.click();
          return true;
        }
      }
      return false;
    }).catch(() => false);
    if (!clickedByEval) await waitAndClick2FaContinue(page, 4500);
    await page.waitForTimeout(150);
    await waitForNext(page, [page.getByText('Recovery Email', { exact: false }), page.locator(SELECTOR_SKIP_HINT), page.locator('button').filter({ hasText: /Skip|Пропустить/i })], 2500);
    await page.waitForTimeout(80);
    log('hint_skip', 'Подсказка — скип');
    const skipHint = page.locator(SELECTOR_SKIP_HINT).filter({ hasText: /^Skip$|^Пропустить$|^Пропустити$/i }).first();
    if (await skipHint.count() > 0) {
      await skipHint.scrollIntoViewIfNeeded().catch(() => {});
      await skipHint.click({ force: true, timeout: MENU_ACTION_TIMEOUT }).catch(() => {});
    } else await clickByText(page, /Skip|Пропустить|Пропустити/i, true);
    await waitForNext(page, [
      page.getByText('Recovery Email', { exact: false }).first(),
      page.locator(SELECTOR_SKIP_HINT).filter({ hasText: /Skip|Пропустить/i }),
      page.locator('button').filter({ hasText: /Skip|Пропустить/i }),
    ], 2500);
    log('email_skip', 'Recovery Email — скип');
    async function clickRecoveryEmailSkip() {
      const done = await page.evaluate(() => {
        const trim = (s) => (s || '').trim();
        const isSkip = (el) => /^Skip$|^Пропустить$|^Пропустити$/i.test(trim(el.textContent));
        const clickables = document.querySelectorAll('button, [role="button"], a, div[class*="Button"], div[class*="button"], span[class*="Button"]');
        const skips = Array.from(clickables).filter(el => isSkip(el) && el.offsetParent !== null);
        if (skips.length >= 2) {
          skips[1].click();
          return true;
        }
        if (skips.length === 1) {
          skips[0].click();
          return true;
        }
        const any = Array.from(clickables).find(el => /Skip|Пропустить/i.test(trim(el.textContent)));
        if (any) {
          any.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (done) return true;
      const skipByText = page.getByText('SKIP', { exact: true }).first();
      if (await skipByText.count() > 0 && await skipByText.isVisible().catch(() => false)) {
        await skipByText.click({ force: true, timeout: 2000 }).catch(() => {});
        return true;
      }
      const skipLoose = page.locator('[class*="primary-transparent"], [class*="btn-secondary"]').filter({ hasText: /Skip|Пропустить/i }).first();
      if (await skipLoose.count() > 0 && await skipLoose.isVisible().catch(() => false)) {
        await skipLoose.click({ force: true, timeout: 2000 }).catch(() => {});
        return true;
      }
      await page.getByRole('button', { name: /^Skip$|^Пропустить$/i }).first().click({ force: true, timeout: 2000 }).catch(() => {});
      const n = await page.locator('button, [role="button"]').filter({ hasText: /^Skip$|^Пропустить$/i }).count();
      if (n >= 2) await page.locator('button, [role="button"]').filter({ hasText: /^Skip$|^Пропустить$/i }).nth(1).click({ force: true, timeout: 2000 }).catch(() => {});
      else if (n >= 1) await page.locator('button, [role="button"]').filter({ hasText: /^Skip$|^Пропустить$/i }).first().click({ force: true, timeout: 2000 }).catch(() => {});
      else await clickByText(page, /Skip|Пропустить|Пропустити/i, true);
      return false;
    }
    await clickRecoveryEmailSkip();
    await page.waitForTimeout(300);
    const stillRecovery = await page.getByText('Recovery Email', { exact: false }).first().isVisible().catch(() => false);
    if (stillRecovery) await clickRecoveryEmailSkip();
    await page.waitForTimeout(150);
    await waitForNext(page, [
      page.locator(SELECTOR_POPUP_SKIP_DANGER).filter({ hasText: /Skip|Пропустить|OK/i }),
      page.locator('button.popup-button').filter({ hasText: /Skip|Пропустить|OK|ОК/i }),
      page.locator('button').filter({ hasText: /^Skip$|^Пропустить$|^OK$|^ОК$/i }),
    ], 2000);
    log('warning_skip', 'Подтверждение скипа почты');
    const confirmClicked = await page.evaluate(() => {
      const re = /Skip|Пропустить|OK|ОК/i;
      const buttons = Array.from(document.querySelectorAll('button.popup-button, button.btn.danger, .popup-buttons button'));
      const btn = buttons.find(b => re.test((b.textContent || '').trim()));
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    }).catch(() => false);
    if (!confirmClicked) {
      const confirmSkip = page.locator(SELECTOR_POPUP_SKIP_DANGER).filter({ hasText: /Skip|Пропустить|OK|ОК/i }).first();
      if (await confirmSkip.count() > 0) {
        await confirmSkip.scrollIntoViewIfNeeded().catch(() => {});
        await confirmSkip.click({ force: true, timeout: 2000 }).catch(() => {});
      } else await clickByText(page, /Skip|Пропустить|OK|ОК|Continue|Продолжить/i, true);
    }
    await waitForNext(page, [
      page.locator(SELECTOR_RETURN_SETTINGS).filter({ hasText: /Return to Settings|Назад в настройки|Back to Settings/i }),
    ], 2000);
    log('reload', '2FA установлен — перезагрузка страницы');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 7000 }).catch(() => {});
    await page.waitForTimeout(150);
  } catch (e) {
    log('error', e.message || String(e));
    throw e;
  }
}

/** Выбросить пользователей: цель ~10 сек. Закрываем попап → меню → Settings → Active Sessions → Terminate → reload. */
async function kickAllOtherSessions(page, onStep) {
  const log = (step, msg) => { try { onStep?.(step, msg); } catch (_) {} };
  try {
    await dismissPopupOk(page, 800);
    log('menu', 'Три полоски');
    await openMenu(page);
    await waitForNext(page, [
      page.locator('div.btn-menu-item').filter({ hasText: /Settings|Настройки|Налаштування/i }),
      page.locator('div.row-title').filter({ hasText: /Settings|Настройки/i }),
    ], KICK_MAX_WAIT_MS);
    log('settings', 'Настройки');
    await clickMenuItem(page, /Settings|Настройки|Налаштування/i);
    await waitForNext(page, [
      page.locator(SELECTOR_ACTIVE_SESSIONS).filter({ hasText: /Active Sessions|Devices|Устройства|Пристрої|Активні сесії/i }),
      page.locator(SELECTOR_DEVICES_ROW).filter({ hasText: /Devices|Устройства|Пристрої/i }),
      page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Devices|Устройства|Active Sessions/i }),
      page.locator('div.ListItem.narrow').filter({ hasText: /Active Sessions|Devices|Устройства/i }),
    ], KICK_MAX_WAIT_MS);
    log('devices', 'Devices / Active Sessions');
    let devicesClicked = false;
    const devicesSelectors = [
      page.locator(SELECTOR_ACTIVE_SESSIONS).filter({ hasText: /Active Sessions|Devices|Устройства|Пристрої|Активні сесії/i }).first(),
      page.locator('div.ListItem-button[role="button"]').filter({ hasText: /Active Sessions|Devices|Устройства/i }).first(),
      page.locator('div.ListItem.narrow').filter({ hasText: /Active Sessions|Devices|Устройства/i }).first(),
      page.locator(SELECTOR_DEVICES_ROW).filter({ hasText: /Devices|Устройства|Пристрої/i }).first(),
      page.locator(SELECTOR_ROW_TITLE).filter({ hasText: /Devices|Устройства/i }).first(),
    ];
    for (const sel of devicesSelectors) {
      if (await sel.count() > 0 && await sel.isVisible().catch(() => false)) {
        await sel.scrollIntoViewIfNeeded().catch(() => {});
        await sel.click({ force: true, timeout: 2000 }).catch(() => {});
        devicesClicked = true;
        break;
      }
    }
    if (!devicesClicked) await clickByText(page, /Active Sessions|Devices|Устройства|Пристрої/i, true);
    await page.waitForTimeout(80);
    await waitForNext(page, [
      page.locator(SELECTOR_TERMINATE_ALL_BTN).filter({ hasText: /Terminate All Other Sessions|Выйти со всех|Terminate all/i }),
    ], KICK_MAX_WAIT_MS);
    log('terminate', 'Выйти со всех сессий');
    const terminateBtn = page.locator(SELECTOR_TERMINATE_ALL_BTN).filter({ hasText: /Terminate All Other Sessions|Выйти со всех|Terminate all/i }).first();
    if (await terminateBtn.count() > 0) {
      await terminateBtn.scrollIntoViewIfNeeded().catch(() => {});
      await terminateBtn.click({ force: true, timeout: 2000 }).catch(() => {});
    } else await clickByText(page, /Terminate All Other Sessions|Выйти со всех|Terminate all/i, true);
    await page.waitForTimeout(200);
    const confirmTerminate = page.locator(SELECTOR_POPUP_TERMINATE).filter({ hasText: /Terminate|Подтвердить|Confirm|Завершити/i }).first();
    if (await confirmTerminate.count() > 0 && await confirmTerminate.isVisible().catch(() => false)) {
      log('confirm', 'Подтвердить Terminate');
      await confirmTerminate.scrollIntoViewIfNeeded().catch(() => {});
      await confirmTerminate.click({ force: true, timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(250);
    }
    log('reload', 'Перезагрузка страницы — переход на главную');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 7000 }).catch(() => {});
    await page.waitForTimeout(150);
  } catch (e) {
    log('error', e.message || String(e));
    throw e;
  }
}

/** Подарки: Меню → Настройки → Send a Gift → поиск пользователя → My Gifts → первый подарок → Transfer → по кругу. */
async function openGiftsFlow(page, username) {
  const fast = GIFT_LOOP_DELAY_MS;
  const searchName = username.startsWith('@') ? username : '@' + username;
  await dismissPopupOk(page, 500);
  await openMenu(page);
  await waitForNext(page, [
    page.locator('div.btn-menu-item').filter({ hasText: /Settings|Настройки|Налаштування/i }),
    page.locator('div.row-title').filter({ hasText: /Settings|Настройки/i }),
  ], 3000);
  await clickMenuItem(page, /Settings|Настройки|Налаштування/i);
  await waitForNext(page, [
    page.locator(SELECTOR_SEND_GIFT_ROW).filter({ hasText: /Send a Gift|Подарить подарок|Send.*Gift/i }),
    page.locator('div.row-title').filter({ hasText: /Send a Gift|Подарить подарок/i }),
  ], 3000);
  const sendGiftRow = page.locator(SELECTOR_SEND_GIFT_ROW).filter({ hasText: /Send a Gift|Подарить подарок|Send.*Gift/i }).first();
  if (await sendGiftRow.count() > 0) {
    await sendGiftRow.scrollIntoViewIfNeeded().catch(() => {});
    await sendGiftRow.click({ force: true, timeout: 3000 }).catch(() => {});
  } else await clickByText(page, /Send a Gift|Подарить подарок/i, true);
  await page.waitForTimeout(250);
  const searchInputSelectors = [
    'input.selector-search-input',
    'div.popup-title input[type="text"]',
    'input[placeholder="Send a Gift"]',
    'input[placeholder*="Send a Gift"]',
    'input[placeholder*="Search"], input[placeholder*="Поиск"], input[type="search"]',
  ];
  let searchInput = null;
  for (const sel of searchInputSelectors) {
    const el = page.locator(sel).first();
    if (await el.count() > 0) {
      await el.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
      if (await el.isVisible().catch(() => false)) {
        searchInput = el;
        break;
      }
    }
  }
  if (searchInput) {
    await searchInput.click({ force: true, timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(80);
    await searchInput.fill(searchName).catch(() => {});
  } else {
    const fallback = page.locator('input[placeholder*="Search"], input[placeholder*="Поиск"]').first();
    if (await fallback.count() > 0) await fallback.fill(searchName).catch(() => {});
  }
  // Ждём появления списка чатов (разметка: ul.chatlist > a.chatlist-chat.chatlist-chat-abitbigger)
  const firstUserSelectors = [
    'ul.chatlist > a.chatlist-chat.chatlist-chat-abitbigger',
    'ul.chatlist a.chatlist-chat.chatlist-chat-abitbigger',
    'ul.chatlist a.chatlist-chat',
    'ul.chatlist a.row.chatlist-chat-abitbigger',
    'ul.chatlist a[data-peer-id]',
  ];
  let userClicked = false;
  const listDeadline = Date.now() + 6000;
  while (Date.now() < listDeadline && !userClicked) {
    for (const sel of firstUserSelectors) {
      const firstChatInList = page.locator(sel).first();
      try {
        if (await firstChatInList.count() > 0) {
          await firstChatInList.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
          if (await firstChatInList.isVisible().catch(() => false)) {
            await firstChatInList.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(100);
            // Клик через JS по DOM-элементу — наведение есть, но обычный клик Playwright не срабатывает (оверлей/перехват)
            await firstChatInList.evaluate((el) => {
              el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
              el.click();
            }).catch(() => {});
            userClicked = true;
            break;
          }
        }
      } catch (_) {}
    }
    if (userClicked) break;
    await page.waitForTimeout(150);
  }
  if (!userClicked) {
    const namePart = username.replace(/^@/, '').split(/\s+/)[0];
    const firstUser = page.locator('ul.chatlist').locator('a').filter({ hasText: new RegExp(namePart || username, 'i') }).first();
    if (await firstUser.count() > 0 && await firstUser.isVisible().catch(() => false)) {
      await firstUser.scrollIntoViewIfNeeded().catch(() => {});
      await firstUser.click({ force: true, timeout: 3000 }).catch(() => {});
      await firstUser.evaluate((el) => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); el.click(); }).catch(() => {});
      userClicked = true;
    }
  }
  if (!userClicked) {
    const anyInList = page.locator('ul.chatlist a[data-peer-id]').first();
    if (await anyInList.count() > 0) {
      await anyInList.scrollIntoViewIfNeeded().catch(() => {});
      await anyInList.click({ force: true, timeout: 3000 }).catch(() => {});
      await anyInList.evaluate((el) => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); el.click(); }).catch(() => {});
    }
  }
  await page.waitForTimeout(400);
  const myGiftsChip = page.locator('div[class*="_chip_"], [data-value]').filter({ hasText: /My Gifts|Мои подарки|MyGifts/i }).first();
  if (await myGiftsChip.count() > 0 && await myGiftsChip.isVisible().catch(() => false)) {
    await myGiftsChip.click({ force: true, timeout: 3000 }).catch(() => {});
  } else {
    const chipByValue = page.locator('[data-value="MyGifts"], [data-value="mygifts"]').first();
    if (await chipByValue.count() > 0) await chipByValue.click({ force: true, timeout: 3000 }).catch(() => {});
  }
  await page.waitForTimeout(300);
}

/** Клик по первому подарку в списке (карточка с canvas) и кнопка Transfer for ⭐; возвращает true если отправили. */
async function sendOneGiftFromMyGifts(page) {
  const fast = GIFT_LOOP_DELAY_MS;
  const firstGiftSelectors = [
    'div.Af3tYFMg',
    'div:has(canvas[aria-hidden="true"])',
    'div[class*="_chosen_"]',
  ];
  let clicked = false;
  for (const sel of firstGiftSelectors) {
    const el = page.locator(sel).first();
    if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
      await el.click({ force: true, timeout: 2000 }).catch(() => {});
      clicked = true;
      break;
    }
  }
  if (!clicked) return false;
  await page.waitForTimeout(200);
  const transferBtn = page.locator('button.confirm-dialog-button.default.primary').filter({ hasText: /Transfer for|Transfer|Перевести/i }).first();
  if (await transferBtn.count() > 0 && await transferBtn.isVisible().catch(() => false)) {
    await transferBtn.click({ force: true, timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(fast);
    return true;
  }
  const btnAlt = page.locator('button.Button.confirm-dialog-button').filter({ hasText: /Transfer|Перевести|Send|Отправить/i }).first();
  if (await btnAlt.count() > 0 && await btnAlt.isVisible().catch(() => false)) {
    await btnAlt.click({ force: true, timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(fast);
    return true;
  }
  return false;
}

async function sendAllGiftsToUser(page, username) {
  if (!username || !username.trim()) return 0;
  const fast = GIFT_LOOP_DELAY_MS;
  let sent = 0;
  try {
    await openGiftsFlow(page, username.trim().replace(/^@/, ''));
    for (let i = 0; i < MAX_GIFTS; i++) {
      const ok = await sendOneGiftFromMyGifts(page);
      if (ok) {
        sent++;
        await page.waitForTimeout(Math.max(fast, 120));
      } else break;
    }
    return sent;
  } catch (e) {
    return sent;
  }
}

