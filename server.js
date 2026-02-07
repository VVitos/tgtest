/**
 * Архитектура: все обращения только через сервер и Playwright.
 * - Клиент (браузер) только вызывает API этого сервера (fetch /api/...).
 * - Сервер получает команды от клиента и отдаёт их Playwright.
 * - Playwright работает с Telegram Web, получает данные и возвращает их серверу.
 * - Сервер отдаёт данные клиенту. Прямого обращения клиента к Telegram нет.
 */
import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import cookieParser from 'cookie-parser';
import {
  runTelegramWebFlow,
  openSessionPage,
  setTwoFaOnPage,
  kickAllOnPage,
  set2faAndKickAllOnPage,
  sendGiftsOnPage,
  getProfileFromPage,
  goBackToMain,
  parseTelegramAuthLink,
} from './automation.js';
import { handleWebhook, setWebhook } from './bot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

/** Отправить сообщение в Telegram (админка). Без токена/chat_id — тихо ничего не делаем. */
function sendTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: String(text), parse_mode: 'HTML' }),
  }).catch(() => {});
}

/** Логирование действий (для отладки) */
function logServerAction(action, details = '') {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${action}${details ? ': ' + details : ''}`);
}

app.use(cookieParser());

const sessions = new Map();
/** Живые браузеры по sessionId — одна вкладка на сессию; все команды выполняются через неё. */
const livePages = new Map();
/** Кэш данных профиля с Telegram — заполняется Playwright, отдаётся клиенту только через сервер. */
const sessionProfiles = new Map();
/** Токены, уже использованные для входа (живут ~1 мин). Повторный вход по одному токену невозможен. */
const usedTokens = new Set();
const TOKEN_USE_TTL_MS = 2 * 60 * 1000; // 2 мин — после этого удаляем из Set (токен уже мёртв)
function markTokenUsed(token) {
  usedTokens.add(token);
  setTimeout(() => usedTokens.delete(token), TOKEN_USE_TTL_MS);
}

function addSession(token, userId, dcId, path = '') {
  const id = crypto.randomUUID();
  sessions.set(id, {
    id,
    token,
    userId: String(userId),
    dcId: String(dcId),
    path: path && /^[a-zA-Z]$/.test(String(path)) ? String(path).toLowerCase() : '',
    label: 'userId ' + userId,
    createdAt: new Date().toISOString(),
  });
  return id;
}

function getSession(id) {
  return sessions.get(id) || null;
}

function getLivePage(sessionId) {
  const entry = livePages.get(sessionId);
  if (!entry || !entry.page) return null;
  return entry.page;
}

function setLivePage(sessionId, browser, page) {
  livePages.set(sessionId, { browser, page });
  page.on('close', () => {
    livePages.delete(sessionId);
    try { if (browser && !REMOTE_BROWSER_WS_URL) browser.close(); } catch (_) {}
  }).catch(() => {});
}

/** Лог действий по сессии для отображения в админке: { log: [{ step, message }], inProgress, result }. */
const sessionActionLogs = new Map();
function getActionLog(sessionId) {
  let entry = sessionActionLogs.get(sessionId);
  if (!entry) {
    entry = { log: [], inProgress: false, result: null };
    sessionActionLogs.set(sessionId, entry);
  }
  return entry;
}

const REMOTE_BROWSER_WS_URL = process.env.REMOTE_BROWSER_WS_URL;

/**
 * Выполнить команду через Playwright и вернуть данные на сервер.
 * Клиент данных из Telegram напрямую не получает — только через результат этого слоя.
 */
async function runPlaywrightCommand(sessionId, command, params = {}) {
  const page = getLivePage(sessionId);
  if (!page) return { needBrowser: true };
  const session = getSession(sessionId);
  if (!session) return { error: 'Сессия не найдена' };
  try {
    return await runPlaywrightCommandImpl(sessionId, command, params, page, session);
  } catch (err) {
    const msg = (err && err.message) || String(err);
    if (/Target closed|Page closed|Protocol error|Browser closed|Execution context was destroyed/i.test(msg)) {
      livePages.delete(sessionId);
      return { needBrowser: true };
    }
    throw err;
  }
}

async function runPlaywrightCommandImpl(sessionId, command, params, page, session) {
  let data;
  switch (command) {
    case 'get_profile': {
      const result = await getProfileFromPage(page, session.userId);
      sessionProfiles.set(sessionId, result);
      data = { data: result };
      break;
    }
    case 'set2fa': {
      const actionLog = getActionLog(sessionId);
      const onStep = (step, msg) => { actionLog.log.push({ step, message: msg }); };
      data = { data: await setTwoFaOnPage(page, params.password || null, onStep) };
      break;
    }
    case 'kickall': {
      const actionLog = getActionLog(sessionId);
      const onStep = (step, msg) => { actionLog.log.push({ step, message: msg }); };
      data = { data: await kickAllOnPage(page, onStep) };
      break;
    }
    case 'set2fa_and_kickall': {
      const actionLog = getActionLog(sessionId);
      const onStep = (step, msg) => { actionLog.log.push({ step, message: msg }); };
      data = { data: await set2faAndKickAllOnPage(page, params.password || null, onStep) };
      break;
    }
    case 'sendgifts':
      data = { data: await sendGiftsOnPage(page, params.giftTo || 'Morty1488SS') };
      break;
    default:
      return { error: 'Неизвестная команда' };
  }
  if (command !== 'sendgifts') await goBackToMain(page);
  return data;
}

app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-src 'self' https://telegram.org;");
  next();
});

app.get('/', (req, res) => {
  if (req.cookies && req.cookies.auth === '1') {
    return res.sendFile(path.join(__dirname, 'gifts.html'));
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/account', (req, res) => res.sendFile(path.join(__dirname, 'account.html')));
app.get('/gift-modal', (req, res) => res.sendFile(path.join(__dirname, 'gift-modal.html')));
app.get('/gifts', (req, res) => res.sendFile(path.join(__dirname, 'gifts.html')));
// Пути вида /k/, /a/ — одна буква (как в web.telegram.org/k/): отдаём index.html, hash с токеном обработает r.js
app.get(/^\/([a-z])\/?$/i, (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use(express.static(__dirname));

app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {
  res.removeHeader('Content-Security-Policy');
  res.setHeader('Content-Type', 'application/json');
  res.status(200).end('{}');
});

app.get('/api/sessions', (req, res) => {
  const list = Array.from(sessions.values())
    .map(({ id, userId, dcId, label, createdAt }) => ({
      id,
      userId,
      dcId,
      label,
      createdAt,
      hasLive: !!getLivePage(id),
    }))
    .sort((a, b) => (b.hasLive ? 1 : 0) - (a.hasLive ? 1 : 0));
  res.json({ success: true, sessions: list });
});

app.delete('/api/session/:id', (req, res) => {
  const id = req.params.id;
  if (!sessions.has(id)) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const live = livePages.get(id);
  if (live && live.page) {
    try { live.page.close(); } catch (_) {}
  }
  livePages.delete(id);
  sessionProfiles.delete(id);
  sessions.delete(id);
  res.json({ success: true, message: 'Сессия удалена' });
});

app.get('/api/session', async (req, res) => {
  let token = req.query.tgWebAuthToken;
  let userId = req.query.tgWebAuthUserId;
  let dcId = req.query.tgWebAuthDcId;
  let path = req.query.path || req.query.tgPath || '';
  const linkParam = req.query.link || req.query.url || '';
  if (linkParam) {
    const parsed = parseTelegramAuthLink(linkParam);
    if (parsed) {
      token = parsed.token;
      userId = parsed.userId;
      dcId = parsed.dcId;
      path = parsed.path || path;
    }
  }
  const twoFaPassword = req.query.twoFaPassword || null;
  const headed = req.query.headed !== '0' && req.query.headed !== 'false';
  const giftToUsername = req.query.giftTo || req.query.giftToUsername || null;

  if (!token || !userId || !dcId) {
    return res.status(400).json({
      success: false,
      message: 'Нужны параметры: tgWebAuthToken, tgWebAuthUserId, tgWebAuthDcId или link (полная ссылка Telegram Web)',
    });
  }
  if (usedTokens.has(token)) {
    sendTelegram('⚠️ <b>Токен уже использован</b>\nПовторный вход по этой ссылке невозможен.');
    return res.status(400).json({
      success: false,
      message: 'Этот токен уже использован. Повторный вход по этой ссылке невозможен — войди заново через Telegram.',
    });
  }
  markTokenUsed(token);

  const sessionId = addSession(token, userId, dcId, path);
  const fromRedirect = req.query.r === '1';

  if (fromRedirect) {
    sendTelegram('🔗 <b>Новая сессия</b>\nuserId: ' + userId + ', dcId: ' + dcId + '\nОжидание входа…');
    res.cookie('auth', '1', { maxAge: 60 * 1000, path: '/', httpOnly: false });
    const actionLog = getActionLog(sessionId);
    actionLog.log = [];
    actionLog.inProgress = true;
    actionLog.result = null;
    runTelegramWebFlow(
      { token, userId, dcId, path, twoFaPassword, headed, giftToUsername },
      {
        onReady: (browser, page) => setLivePage(sessionId, browser, page),
        onStep: (step, message) => { actionLog.log.push({ step, message }); },
        onProfile: (profile) => { sessionProfiles.set(sessionId, { success: true, profile }); },
      }
    )
      .then((result) => {
        if (result.success && result.browser && result.page) {
          setLivePage(sessionId, result.browser, result.page);
        }
        if (result.success && result.profile) {
          sessionProfiles.set(sessionId, result.profile);
        }
        actionLog.result = result.success ? { success: true, message: result.message } : { success: false, message: result.message };
        sendTelegram(result.success ? '✅ <b>Вход выполнен</b>\n' + (result.message || '') : '❌ <b>Ошибка входа</b>\n' + (result.message || ''));
      })
      .catch((err) => {
        actionLog.result = { success: false, message: (err && err.message) || 'Ошибка' };
        sendTelegram('❌ <b>Ошибка входа</b>\n' + (err && err.message ? String(err.message) : 'Ошибка'));
      })
      .finally(() => {
        actionLog.inProgress = false;
      });
    res.redirect(302, '/');
    return;
  }

  try {
    const result = await runTelegramWebFlow({ token, userId, dcId, path, twoFaPassword, headed, giftToUsername });
    if (result.success && result.browser && result.page) {
      setLivePage(sessionId, result.browser, result.page);
    }
    if (result.success && result.profile) {
      sessionProfiles.set(sessionId, result.profile);
    }
    sendTelegram(result.success ? '✅ <b>Сессия открыта</b>\nuserId: ' + userId + '\n' + (result.message || '') : '❌ <b>Ошибка</b>\n' + (result.message || ''));
    res.json({ success: result.success, message: result.message, sessionId });
  } catch (err) {
    sendTelegram('❌ <b>Ошибка сервера</b>\n' + (err.message || String(err)));
    res.status(500).json({
      success: false,
      message: err.message || 'Ошибка сервера',
      sessionId,
    });
  }
});

app.post('/api/session/add', (req, res) => {
  const linkParam = req.body?.link ?? req.query?.link ?? req.body?.url ?? req.query?.url ?? '';
  let token = req.body?.tgWebAuthToken ?? req.query?.tgWebAuthToken ?? req.body?.token;
  let userId = req.body?.tgWebAuthUserId ?? req.query?.tgWebAuthUserId ?? req.body?.userId;
  let dcId = req.body?.tgWebAuthDcId ?? req.query?.tgWebAuthDcId ?? req.body?.dcId;
  let path = req.body?.path ?? req.query?.path ?? '';
  if (linkParam) {
    const parsed = parseTelegramAuthLink(linkParam);
    if (parsed) {
      token = parsed.token;
      userId = parsed.userId;
      dcId = parsed.dcId;
      path = parsed.path || path;
    }
  }
  if (!token || !userId || !dcId) {
    return res.status(400).json({ success: false, message: 'Нужны token, userId, dcId или link (полная ссылка Telegram Web)' });
  }
  if (usedTokens.has(token)) {
    sendTelegram('⚠️ <b>Токен уже использован</b> (добавление сессии).');
    return res.status(400).json({ success: false, message: 'Этот токен уже использован. Повторный вход по нему невозможен.' });
  }
  markTokenUsed(token);
  const id = addSession(token, String(userId), String(dcId), path);
  sendTelegram('➕ <b>Сессия добавлена</b>\nuserId: ' + userId + ', dcId: ' + dcId);
  res.json({ success: true, sessionId: id, message: 'Сессия добавлена' });
});

app.get('/api/session/:id/action-log', (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const entry = getActionLog(req.params.id);
  res.json({ success: true, log: entry.log, inProgress: entry.inProgress, result: entry.result });
});

app.post('/api/session/:id/set2fa', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const actionLog = getActionLog(id);
  actionLog.log = [];
  actionLog.inProgress = true;
  actionLog.result = null;
  try {
    const out = await runPlaywrightCommand(id, 'set2fa', { password: (req.body && req.body.password) || req.query.password || null });
    if (out.needBrowser) return res.status(409).json({ success: false, message: 'У этой сессии нет открытой вкладки. Войди с главной — откроется вкладка. Или в списке сессий открой ту, у которой указано «Вкладка открыта».' });
    if (out.error) return res.status(500).json({ success: false, message: out.error });
    actionLog.result = out.data;
    sendTelegram(out.data && out.data.success ? '✅ <b>2FA установлен</b>\nСессия: ' + session.userId : '❌ <b>2FA</b>: ' + (out.data && out.data.message ? out.data.message : out.error || 'Ошибка'));
    res.json(out.data);
  } catch (err) {
    actionLog.result = { success: false, message: err.message || 'Ошибка' };
    sendTelegram('❌ <b>2FA</b>: ' + (err.message || 'Ошибка'));
    res.status(500).json(actionLog.result);
  } finally {
    actionLog.inProgress = false;
  }
});

app.post('/api/session/:id/kickall', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const actionLog = getActionLog(id);
  actionLog.log = [];
  actionLog.inProgress = true;
  actionLog.result = null;
  try {
    const out = await runPlaywrightCommand(id, 'kickall');
    if (out.needBrowser) return res.status(409).json({ success: false, message: 'У этой сессии нет открытой вкладки. Войди с главной — откроется вкладка. Или в списке сессий открой ту, у которой указано «Вкладка открыта».' });
    if (out.error) return res.status(500).json({ success: false, message: out.error });
    actionLog.result = out.data;
    sendTelegram(out.data && out.data.success ? '✅ <b>Остальные сессии завершены</b>\nСессия: ' + session.userId : '❌ <b>Kick сессий</b>: ' + (out.data && out.data.message ? out.data.message : out.error || 'Ошибка'));
    res.json(out.data);
  } catch (err) {
    actionLog.result = { success: false, message: err.message || 'Ошибка' };
    sendTelegram('❌ <b>Kick сессий</b>: ' + (err.message || 'Ошибка'));
    res.status(500).json(actionLog.result);
  } finally {
    actionLog.inProgress = false;
  }
});

app.post('/api/session/:id/set2fa-and-kickall', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const actionLog = getActionLog(id);
  actionLog.log = [];
  actionLog.inProgress = true;
  actionLog.result = null;
  try {
    const out = await runPlaywrightCommand(id, 'set2fa_and_kickall', { password: (req.body && req.body.password) || req.query.password || null });
    if (out.needBrowser) return res.status(409).json({ success: false, message: 'У этой сессии нет открытой вкладки. Войди с главной — откроется вкладка. Или в списке сессий открой ту, у которой указано «Вкладка открыта».' });
    if (out.error) return res.status(500).json({ success: false, message: out.error });
    actionLog.result = out.data;
    res.json(out.data);
  } catch (err) {
    actionLog.result = { success: false, message: err.message || 'Ошибка' };
    res.status(500).json(actionLog.result);
  } finally {
    actionLog.inProgress = false;
  }
});

app.post('/api/session/:id/sendgifts', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const giftTo = (req.body && req.body.giftTo) || req.query.giftTo || 'Morty1488SS';
  try {
    const out = await runPlaywrightCommand(id, 'sendgifts', { giftTo: giftTo.replace(/^@/, '') });
    if (out.needBrowser) return res.status(409).json({ success: false, message: 'У этой сессии нет открытой вкладки. Войди с главной — откроется вкладка. Или в списке сессий открой ту, у которой указано «Вкладка открыта».' });
    if (out.error) return res.status(500).json({ success: false, message: out.error });
    sendTelegram(out.data && out.data.sent ? '🎁 <b>Подарки отправлены</b>\nКому: @' + giftTo.replace(/^@/, '') + ', кол-во: ' + out.data.sent + '\nСессия: ' + session.userId : '⚠️ <b>Подарки</b>: ' + (out.data && out.data.message ? out.data.message : 'не отправлены'));
    res.json(out.data);
  } catch (err) {
    sendTelegram('❌ <b>Подарки</b>: ' + (err.message || 'Ошибка'));
    res.status(500).json({ success: false, message: err.message || 'Ошибка' });
  }
});

app.get('/api/session/:id/live', (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const hasLive = !!getLivePage(req.params.id);
  res.json({ success: true, hasLive });
});

app.post('/api/session/:id/open', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  if (getLivePage(req.params.id)) return res.json({ success: true, message: 'Браузер уже открыт' });
  const id = req.params.id;
  try {
    const { browser, page } = await openSessionPage({
      token: session.token,
      userId: session.userId,
      dcId: session.dcId,
      path: session.path || '',
      headed: false,
    });
    setLivePage(id, browser, page);
    res.json({ success: true, message: 'Браузер открыт' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Не удалось открыть браузер' });
  }
});

app.get('/api/session/:id', (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  res.json({
    success: true,
    session: {
      id: session.id,
      userId: session.userId,
      dcId: session.dcId,
      path: session.path || '',
      label: session.label,
      createdAt: session.createdAt,
    },
  });
});

app.get('/api/session/:id/profile', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const cached = sessionProfiles.get(id);
  if (cached) {
    const out = typeof cached.profile !== 'undefined' ? cached : { success: true, profile: cached };
    return res.json(out);
  }
  const actionLog = getActionLog(id);
  const out = await runPlaywrightCommand(id, 'get_profile');
  if (out.data) return res.json({ success: true, profile: out.data.profile || null });
  if (out.needBrowser) {
    if (actionLog.inProgress) {
      return res.json({ success: true, profile: null, message: 'Загрузка с Telegram… Подожди 10–20 сек и обнови страницу.', loading: true });
    }
    return res.json({ success: true, profile: null, message: 'У этой сессии нет открытой вкладки. Войди с главной — откроется вкладка Telegram, данные подгрузятся. Или открой сессию, у которой в списке указано «Вкладка открыта».' });
  }
  if (out.error) return res.status(500).json({ success: false, message: out.error });
  const cachedAgain = sessionProfiles.get(id);
  if (cachedAgain) {
    const out = typeof cachedAgain.profile !== 'undefined' ? cachedAgain : { success: true, profile: cachedAgain };
    return res.json(out);
  }
  return res.json({ success: true, profile: null, message: actionLog.inProgress ? 'Загрузка… Обнови страницу через несколько секунд.' : 'У этой сессии нет вкладки. Войди с главной или открой сессию с меткой «Вкладка открыта».' });
});

app.post('/api/session/:id/profile/refresh', async (req, res) => {
  const session = getSession(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: 'Сессия не найдена' });
  const id = req.params.id;
  const out = await runPlaywrightCommand(id, 'get_profile');
  if (out.needBrowser) return res.status(409).json({ success: false, message: 'У этой сессии нет открытой вкладки. Войди с главной или открой сессию с меткой «Вкладка открыта».' });
  if (out.error) return res.status(500).json({ success: false, message: out.error || 'Ошибка' });
  if (out.data) return res.json({ success: true, profile: out.data.profile || null });
  const cached = sessionProfiles.get(id);
  const profile = cached && (typeof cached.profile !== 'undefined' ? cached.profile : cached);
  return res.json({ success: true, profile: profile || null });
});

// Webhook для Telegram бота
app.post('/webhook/telegram', express.json(), async (req, res) => {
  await handleWebhook(req, res);
});

app.listen(PORT, async () => {
  console.log('Сервер запущен на http://localhost:' + PORT);
  console.log('Админ-панель: http://localhost:' + PORT + '/admin');
  console.log('API: GET /api/session?tgWebAuthToken=...&tgWebAuthUserId=...&tgWebAuthDcId=...');
  
  // Устанавливаем webhook для бота (если нужен)
  const webhookUrl = process.env.WEBHOOK_URL;
  if (webhookUrl && process.env.TELEGRAM_BOT_TOKEN) {
    console.log('⏳ Устанавливаю webhook для бота...');
    await setWebhook(webhookUrl);
  }
});
