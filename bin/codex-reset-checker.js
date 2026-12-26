#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const readline = require('readline');

const RATE_LIMIT_API_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const RESET_CONSUME_API_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';
const USAGE_API_URL = 'https://chatgpt.com/backend-api/wham/usage';
const ACCOUNT_STATUS_API_URL = 'https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27';
const GPT_RESERVE_HELP_URL =
  'https://help.openai.com/zh-hant/articles/20001499-luna-reserve-in-codex-and-chatgpt-work';

const COLOR = process.stdout && process.stdout.isTTY && !process.env.NO_COLOR;
const CREDIT_WIDTH = 54;
const CREDIT_GAP = 2;
const MAX_LAYOUT_WIDTH = 100;
const WATCH_INTERVAL_MS = 60_000;
const RESIZE_DEBOUNCE_MS = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const APP_VERSION = (() => {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg && typeof pkg.version === 'string' ? pkg.version : 'N/A';
  } catch {
    return 'N/A';
  }
})();

const STYLE = COLOR
  ? {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      red: '\x1b[31m',
      blue: '\x1b[34m',
      magenta: '\x1b[35m',
      cyan: '\x1b[36m',
      gray: '\x1b[90m',
    }
  : {
      reset: '',
      bold: '',
      dim: '',
      green: '',
      yellow: '',
      red: '',
      blue: '',
      magenta: '',
      cyan: '',
      gray: '',
    };

function paint(style, text) {
  return `${STYLE[style] || ''}${text}${STYLE.reset}`;
}

function printUsage() {
  console.log(`用法：
  node ./bin/codex-reset-checker.js [auth.json 路徑 ...]

  可一次查詢多個檔案，結果依輸入順序顯示。未提供路徑時使用預設登入檔。

選項：
  --auth <path>     指定 auth.json 路徑，可重複指定或與位置參數混用
  --show-email      顯示完整電子郵件地址（預設隱藏部分字元）
  --json            輸出單行 JSON，單一路徑為物件，多路徑為陣列
  --reset           經確認後使用一筆手動重置額度，限單一路徑
  --reset=<uuid>    以相同冪等鍵重試結果不明的重置操作
  --force           與 --reset 搭配，略過互動確認直接重置
  --time-format     日期時間顯示格式：local、utc 或 iso（預設 local）
  -t, --exact-time  重設時間直接顯示確切時間，不顯示倒數
  -w, --watch       持續監看，Spacebar 刷新，q 結束
  -v, --version     顯示版本資訊
  -h, --help        顯示說明`);
}

function printVersion() {
  console.log(APP_VERSION);
}

function getCliOptions(cliArgs) {
  const authPaths = [];
  let showEmail = false;
  let json = false;
  let watch = false;
  let reset = false;
  let resetRequestId = null;
  let force = false;
  let timeFormat = 'local';
  let timeFormatSpecified = false;
  let exactTime = false;

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];

    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }

    if (arg === '--version' || arg === '-v') {
      printVersion();
      process.exit(0);
    }

    if (arg === '--show-email') {
      if (showEmail) throw new Error('--show-email 只能指定一次');
      showEmail = true;
      continue;
    }

    if (arg === '--json') {
      json = true;
      continue;
    }

    if (arg === '--watch' || arg === '-w') {
      watch = true;
      continue;
    }

    if (arg === '--reset') {
      if (reset) {
        throw new Error('--reset 只能指定一次');
      }

      reset = true;
      continue;
    }

    if (arg.startsWith('--reset=')) {
      const value = arg.slice('--reset='.length);
      if (!value) {
        throw new Error('--reset 的冪等鍵不可為空');
      }

      if (reset) {
        throw new Error('--reset 只能指定一次');
      }

      if (!isUuid(value)) {
        throw new Error('--reset 的冪等鍵必須是有效的 UUID');
      }

      reset = true;
      resetRequestId = value.toLowerCase();
      continue;
    }

    if (arg === '--force') {
      if (force) {
        throw new Error('--force 只能指定一次');
      }

      force = true;
      continue;
    }

    if (arg === '--exact-time' || arg === '-t') {
      if (exactTime) {
        throw new Error('--exact-time 只能指定一次');
      }

      exactTime = true;
      continue;
    }

    if (arg === '--time-format') {
      const value = cliArgs[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--time-format 需要指定 local、utc 或 iso');
      }

      if (timeFormatSpecified) {
        throw new Error('--time-format 只能指定一次');
      }

      if (!['local', 'utc', 'iso'].includes(value)) {
        throw new Error('--time-format 只支援 local、utc 或 iso');
      }

      timeFormat = value;
      timeFormatSpecified = true;
      i += 1;
      continue;
    }

    if (arg.startsWith('--time-format=')) {
      const value = arg.slice('--time-format='.length);
      if (!value) {
        throw new Error('--time-format 需要指定 local、utc 或 iso');
      }

      if (timeFormatSpecified) {
        throw new Error('--time-format 只能指定一次');
      }

      if (!['local', 'utc', 'iso'].includes(value)) {
        throw new Error('--time-format 只支援 local、utc 或 iso');
      }

      timeFormat = value;
      timeFormatSpecified = true;
      continue;
    }

    if (arg === '--auth') {
      const value = cliArgs[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--auth 需要指定 auth.json 路徑');
      }

      authPaths.push(value);
      i += 1;
      continue;
    }

    if (arg.startsWith('--auth=')) {
      const value = arg.slice('--auth='.length);
      if (!value) {
        throw new Error('--auth 需要指定 auth.json 路徑');
      }

      authPaths.push(value);
      continue;
    }

    if (!arg.startsWith('-')) {
      authPaths.push(arg);
      continue;
    }

    throw new Error(`未知選項：${arg}`);
  }

  if (reset && json) {
    throw new Error('--reset 不可與 --json 同時使用');
  }

  if (reset && watch) {
    throw new Error('--reset 不可與 --watch 同時使用');
  }

  if (force && !reset) {
    throw new Error('--force 只能與 --reset 一起使用');
  }

  if (reset && authPaths.length > 1) {
    throw new Error('--reset 只能指定一個 auth.json 路徑');
  }

  if (authPaths.length <= 1 && !authPaths[0]) {
    const home = process.platform === 'win32'
      ? process.env.USERPROFILE || os.homedir()
      : os.homedir();
    authPaths[0] = path.join(home, '.codex', 'auth.json');
  }

  return {
    ...(authPaths.length > 1 ? { authPaths } : { authPath: authPaths[0] }),
    ...(showEmail ? { showEmail } : {}),
    json,
    watch,
    reset,
    resetRequestId,
    force,
    timeFormat,
    exactTime,
  };
}

function isUuid(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function pad(number) {
  return String(number).padStart(2, '0');
}

function formatShortDate(value) {
  return formatDateTime(value, 'local', { withSeconds: false });
}

function formatDateTime(value, timeFormat = 'local', options = {}) {
  if (!value) {
    return 'N/A';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  const normalizedFormat = ['local', 'utc', 'iso'].includes(timeFormat) ? timeFormat : 'local';
  const withSeconds = options.withSeconds === true;

  if (normalizedFormat === 'iso') {
    return date.toISOString();
  }

  const isUtc = normalizedFormat === 'utc';
  const year = isUtc ? date.getUTCFullYear() : date.getFullYear();
  const month = isUtc ? date.getUTCMonth() + 1 : date.getMonth() + 1;
  const day = isUtc ? date.getUTCDate() : date.getDate();
  const hours = isUtc ? date.getUTCHours() : date.getHours();
  const minutes = isUtc ? date.getUTCMinutes() : date.getMinutes();
  const seconds = isUtc ? date.getUTCSeconds() : date.getSeconds();
  const offsetMinutes = isUtc ? 0 : -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const tzString = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;

  const datePart = `${year}-${pad(month)}-${pad(day)} ${pad(hours)}:${pad(minutes)}`;
  const timePart = withSeconds ? `:${pad(seconds)}` : '';
  return `${datePart}${timePart} ${tzString}`;
}

function compactRemaining(expireValue) {
  if (!expireValue) {
    return {
      text: 'N/A',
      color: 'yellow',
      icon: '[缺]',
      vibe: '時間缺漏',
    };
  }

  const expireDate = new Date(expireValue);
  if (Number.isNaN(expireDate.getTime())) {
    return {
      text: '時間異常',
      color: 'yellow',
      icon: '[異]',
      vibe: '欄位格式怪怪的',
    };
  }

  const now = new Date();
  let diff = expireDate.getTime() - now.getTime();
  const isExpired = diff < 0;
  diff = Math.abs(diff);

  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes}m`);
  }

  if (isExpired) {
    return {
      text: `到期已過 ${parts.join(' ')}`,
      color: 'red',
      icon: '[破]',
      vibe: '請稍後刷新',
    };
  }

  if (days === 0 && hours === 0) {
    return {
      text: `剩餘 ${parts.join(' ')}`,
      color: minutes <= 15 ? 'red' : 'yellow',
      icon: minutes <= 15 ? '[危]' : '[緊]',
      vibe: minutes <= 15 ? '先慢一點' : '準備補位',
    };
  }

  if (days === 0) {
    return {
      text: `剩餘 ${parts.join(' ')}`,
      color: 'yellow',
      icon: '[警]',
      vibe: '提醒自己排程',
    };
  }

  return {
    text: `剩餘 ${parts.join(' ')}`,
    color: 'green',
    icon: '[充足]',
    vibe: '時間充足',
  };
}

function formatLocalTime(value) {
  return formatDateTime(value, 'local', { withSeconds: true });
}

function humanizeRemaining(expireValue) {
  if (!expireValue) {
    return '剩餘時間：未提供';
  }

  const expireDate = new Date(expireValue);
  if (Number.isNaN(expireDate.getTime())) {
    return '剩餘時間：無法解析';
  }

  const now = new Date();
  let diff = expireDate.getTime() - now.getTime();

  const isExpired = diff < 0;
  diff = Math.abs(diff);

  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) {
    parts.push(`${days} 天`);
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours} 小時`);
  }
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes} 分鐘`);
  }

  const text = parts.join(' ');
  return isExpired ? `剩餘時間：已過期 ${text}` : `剩餘時間：剩餘 ${text}`;
}

function loadAuth(authPath) {
  if (typeof authPath !== 'string' || !authPath.trim()) {
    throw new Error('auth.json 路徑不可為空');
  }

  if (!fs.existsSync(authPath)) {
    throw new Error(`找不到 auth.json：${maskEmailAddresses(authPath)}`);
  }

  try {
    const raw = fs.readFileSync(authPath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    // JSON.parse 可能把信箱或權杖所在的檔案片段放進錯誤訊息。
    const detail = error instanceof SyntaxError ? 'JSON 格式錯誤' : maskEmailAddresses(error.message);
    throw new Error(`讀取或解析 auth.json 失敗：${detail}`);
  }
}

function loadCredentials(authPath) {
  const auth = loadAuth(authPath);
  const tokens = auth && typeof auth === 'object' && auth.tokens ? auth.tokens : {};
  const accessToken = tokens.access_token;
  const accountId = tokens.account_id;

  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    throw new Error('auth.json 內未找到 tokens.access_token');
  }

  return {
    accessToken,
    accountId,
    ...getIdTokenInfo(tokens.id_token),
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSensitiveText(value, sensitiveValues = []) {
  let text = String(value);

  for (const sensitiveValue of sensitiveValues) {
    if (sensitiveValue === null || sensitiveValue === undefined) {
      continue;
    }

    const secret = String(sensitiveValue);
    if (secret) {
      text = text.split(secret).join('[已隱藏]');
    }
  }

  return maskEmailAddresses(text.replace(/(Bearer\s+)[^\s"'`,}]+/gi, '$1[已隱藏]'));
}

function getErrorMessage(error) {
  if (error && typeof error.message === 'string' && error.message) {
    return maskEmailAddresses(error.message);
  }

  return maskEmailAddresses(String(error || '未知錯誤'));
}

function buildApiHeaders(accessToken, accountId) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'OpenAI-Beta': 'codex-1',
    originator: 'Codex Desktop',
  };

  if (accountId) {
    headers['ChatGPT-Account-ID'] = String(accountId);
  }

  return headers;
}

function formatResponseBody(body, sensitiveValues) {
  if (!body) {
    return '';
  }

  const sanitized = sanitizeSensitiveText(body, sensitiveValues);
  const maxLength = 1000;
  const shortened = sanitized.length > maxLength
    ? `${sanitized.slice(0, maxLength)}…`
    : sanitized;

  return ` 回應內容：${shortened}`;
}

function requestJsonRequest(
  apiUrl,
  accessToken,
  accountId,
  requestOptions = {},
  dependencies = {}
) {
  const method = typeof requestOptions.method === 'string'
    ? requestOptions.method.toUpperCase()
    : 'GET';
  const additionalHeaders = isObject(requestOptions.headers) ? requestOptions.headers : {};
  const requestBody = requestOptions.body === undefined
    ? null
    : JSON.stringify(requestOptions.body);
  const headers = {
    ...buildApiHeaders(accessToken, accountId),
    ...additionalHeaders,
  };
  if (requestBody !== null) {
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    headers['Content-Length'] = Buffer.byteLength(requestBody);
  }
  const sensitiveValues = [accessToken, accountId];
  const endpoint = new URL(apiUrl);
  const setTimeoutFunction = dependencies.setTimeoutFunction || setTimeout;
  const clearTimeoutFunction = dependencies.clearTimeoutFunction || clearTimeout;
  const outcomeCanBeUncertain = method !== 'GET' && method !== 'HEAD';

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutHandle = null;
    const clearDeadline = () => {
      if (timeoutHandle !== null) {
        clearTimeoutFunction(timeoutHandle);
        timeoutHandle = null;
      }
    };
    const fail = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      clearDeadline();
      reject(error);
    };

    const succeed = (value) => {
      if (settled) {
        return;
      }

      settled = true;
      clearDeadline();
      resolve(value);
    };

    const req = https.request(
      {
        method,
        hostname: endpoint.hostname,
        path: endpoint.pathname + endpoint.search,
        headers,
      },
      (res) => {
        let chunks = '';
        let responseBytes = 0;

        res.on('data', (chunk) => {
          if (settled) {
            return;
          }

          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          responseBytes += buffer.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            const error = new Error(`API 回應超過 ${MAX_RESPONSE_BYTES} bytes 上限`);
            error.outcomeUncertain = outcomeCanBeUncertain;
            fail(error);
            if (typeof req.destroy === 'function') {
              req.destroy();
            }
            return;
          }

          chunks += buffer.toString('utf8');
        });

        res.on('end', () => {
          if (settled) {
            return;
          }

          if (res.statusCode < 200 || res.statusCode >= 300) {
            const message = formatResponseBody(chunks, sensitiveValues);
            const error = new Error(
              `請求 API 失敗，HTTP ${res.statusCode} ${res.statusMessage}.${message}`
            );
            error.statusCode = res.statusCode;
            error.outcomeUncertain = outcomeCanBeUncertain && res.statusCode >= 500;
            fail(error);
            return;
          }

          try {
            succeed(JSON.parse(chunks));
          } catch (error) {
            const parseError = new Error(`回應 JSON 解析失敗：${error.message}`);
            parseError.outcomeUncertain = outcomeCanBeUncertain;
            fail(parseError);
          }
        });

        res.on('error', (error) => {
          const requestError = new Error(`請求 API 失敗：${error.message}`);
          requestError.outcomeUncertain = outcomeCanBeUncertain;
          fail(requestError);
        });
      }
    );

    timeoutHandle = setTimeoutFunction(() => {
      const error = new Error(`請求 API 逾時（超過 ${REQUEST_TIMEOUT_MS / 1000} 秒）`);
      error.outcomeUncertain = outcomeCanBeUncertain;
      fail(error);
      if (typeof req.destroy === 'function') {
        req.destroy();
      }
    }, REQUEST_TIMEOUT_MS);

    req.on('error', (error) => {
      const requestError = new Error(`請求 API 失敗：${error.message}`);
      requestError.outcomeUncertain = outcomeCanBeUncertain;
      fail(requestError);
    });

    if (requestBody !== null && typeof req.write === 'function') {
      req.write(requestBody);
    }
    req.end();
  });
}

function requestJson(apiUrl, accessToken, accountId, additionalHeaders = {}, dependencies = {}) {
  return requestJsonRequest(
    apiUrl,
    accessToken,
    accountId,
    {
      method: 'GET',
      headers: additionalHeaders,
    },
    dependencies
  );
}

function requestRateLimit(accessToken, accountId) {
  return requestJson(RATE_LIMIT_API_URL, accessToken, accountId);
}

function requestUsage(accessToken, accountId) {
  return requestJson(USAGE_API_URL, accessToken, accountId);
}

async function requestAccountStatus(accessToken, accountId) {
  const headers = { Accept: 'application/json' };
  try {
    return await requestJson(ACCOUNT_STATUS_API_URL, accessToken, accountId, headers);
  } catch (error) {
    if (error.statusCode !== 403) {
      throw error;
    }

    // Cloudflare 會挑戰首次完整 TLS 握手的連線；重試時沿用已快取的 TLS session 即可通過。
    return requestJson(ACCOUNT_STATUS_API_URL, accessToken, accountId, headers);
  }
}

function requestConsumeReset(accessToken, accountId, redeemRequestId, dependencies = {}) {
  return requestJsonRequest(
    RESET_CONSUME_API_URL,
    accessToken,
    accountId,
    {
      method: 'POST',
      body: {
        redeem_request_id: redeemRequestId,
      },
    },
    dependencies
  );
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }

  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }

  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundNumber(value, digits = 2) {
  return Number(value.toFixed(digits));
}

function normalizePercent(value) {
  const number = toFiniteNumber(value);
  if (number === null) {
    return null;
  }

  return roundNumber(Math.min(100, Math.max(0, number)));
}

function normalizeNonNegativeNumber(value) {
  const number = toFiniteNumber(value);
  if (number === null) {
    return null;
  }

  return Math.max(0, roundNumber(number));
}

function normalizeResetAt(value) {
  const number = toFiniteNumber(value);
  if (number !== null) {
    return Math.floor(Math.abs(number) > 100000000000 ? number / 1000 : number);
  }

  if (typeof value === 'string') {
    const timestamp = Date.parse(value);
    if (!Number.isNaN(timestamp)) {
      return Math.floor(timestamp / 1000);
    }
  }

  return null;
}

function inferUsageWindowName(window, fallbackName) {
  if (!isObject(window)) {
    return fallbackName;
  }

  const seconds = normalizeNonNegativeNumber(window.limit_window_seconds);
  if (seconds !== null) {
    if (seconds >= 6 * 24 * 60 * 60) {
      return '每週額度';
    }

    if (seconds <= 6 * 60 * 60) {
      return '目前工作階段';
    }
  }

  return fallbackName;
}

function normalizeUsageWindow(window, fallbackName) {
  const source = isObject(window) ? window : {};
  const usedPercent = normalizePercent(source.used_percent);

  return {
    name: inferUsageWindowName(source, fallbackName),
    used_percent: usedPercent,
    remaining_percent: usedPercent === null ? null : roundNumber(100 - usedPercent),
    limit_window_seconds: normalizeNonNegativeNumber(source.limit_window_seconds),
    reset_after_seconds: normalizeNonNegativeNumber(source.reset_after_seconds),
    reset_at: normalizeResetAt(source.reset_at),
  };
}

function getFirstValue(source, keys) {
  if (!isObject(source)) {
    return null;
  }

  for (const key of keys) {
    if (source[key] !== null && source[key] !== undefined) {
      return source[key];
    }
  }

  return null;
}

function getAdditionalRateLimitCollection(response) {
  const candidates = [
    response.additional_rate_limits,
    response.rate_limit && response.rate_limit.additional_rate_limits,
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }

    if (isObject(candidate)) {
      return Object.entries(candidate).map(([key, value]) => {
        if (!isObject(value)) {
          return value;
        }

        return {
          ...value,
          limit_name: getFirstValue(value, ['limit_name', 'name', 'id']) || key,
        };
      });
    }
  }

  return [];
}

function getAdditionalRateLimitWindow(limit, windowKey) {
  const candidates = [
    limit,
    isObject(limit) && isObject(limit.rate_limit) ? limit.rate_limit : null,
    isObject(limit) && isObject(limit.rateLimit) ? limit.rateLimit : null,
  ];
  const camelKey = windowKey === 'primary_window' ? 'primaryWindow' : 'secondaryWindow';

  for (const candidate of candidates) {
    const window = getFirstValue(candidate, [windowKey, camelKey]);
    if (isObject(window)) {
      return window;
    }
  }

  return null;
}

function getAdditionalRateLimitDirectWindow(limit) {
  if (!isObject(limit)) {
    return null;
  }

  if (Object.prototype.hasOwnProperty.call(limit, 'used_percent')) {
    return limit;
  }

  if (isObject(limit.window)) {
    return limit.window;
  }

  if (isObject(limit.rate_limit) && Object.prototype.hasOwnProperty.call(limit.rate_limit, 'used_percent')) {
    return limit.rate_limit;
  }

  return null;
}

function normalizeAdditionalRateLimitName(value, id) {
  const rawName = value === null || value === undefined ? '' : String(value);
  const identity = `${id} ${rawName}`.toLowerCase();

  if (identity.includes('spark')) {
    return 'GPT-5.3-Codex-Spark';
  }

  if (identity.includes('reserve')) {
    return 'gpt-reserve';
  }

  return rawName || id;
}

function normalizeAdditionalRateLimits(response) {
  return getAdditionalRateLimitCollection(response)
    .map((limit, index) => {
      if (!isObject(limit)) {
        return null;
      }

      const rawId = getFirstValue(limit, ['limit_name', 'metered_limit_name', 'name', 'id']);
      const id = rawId === null || rawId === undefined || rawId === ''
        ? `additional-${index + 1}`
        : String(rawId);
      const rawDisplayName = getFirstValue(limit, [
        'display_name',
        'title',
        'name',
        'limit_name',
        'metered_limit_name',
      ]);
      const name = normalizeAdditionalRateLimitName(rawDisplayName, id);
      const identity = `${id} ${rawDisplayName || ''} ${name}`.toLowerCase();
      const directWindow = getAdditionalRateLimitDirectWindow(limit);
      const directWindowSeconds = directWindow
        ? normalizeNonNegativeNumber(directWindow.limit_window_seconds)
        : null;
      const isWeekly = identity.includes('weekly')
        || identity.includes('secondary')
        || identity.includes('reserve')
        || (directWindowSeconds !== null && directWindowSeconds >= 6 * 24 * 60 * 60);
      let primarySource = getAdditionalRateLimitWindow(limit, 'primary_window');
      let secondarySource = getAdditionalRateLimitWindow(limit, 'secondary_window');

      if (!primarySource && !secondarySource && directWindow) {
        if (isWeekly) {
          secondarySource = directWindow;
        } else {
          primarySource = directWindow;
        }
      }

      const primaryFallback = isWeekly ? '每週額度' : '目前工作階段';

      return {
        id,
        name,
        primary_window: primarySource
          ? normalizeUsageWindow(primarySource, primaryFallback)
          : null,
        secondary_window: secondarySource
          ? normalizeUsageWindow(secondarySource, '每週額度')
          : null,
      };
    })
    .filter(Boolean);
}

function normalizeUsageResponse(response) {
  if (!isObject(response) || !isObject(response.rate_limit)) {
    throw new Error('使用額度 API 回傳格式非預期：缺少 rate_limit');
  }

  return {
    primary_window: isObject(response.rate_limit.primary_window)
      ? normalizeUsageWindow(response.rate_limit.primary_window, '目前工作階段')
      : null,
    secondary_window: isObject(response.rate_limit.secondary_window)
      ? normalizeUsageWindow(response.rate_limit.secondary_window, '每週額度')
      : null,
    additional_rate_limits: normalizeAdditionalRateLimits(response),
  };
}

function formatPercent(value) {
  return value === null || value === undefined ? 'N/A' : `${value}%`;
}

function formatCompactDurationFromSeconds(seconds) {
  let totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  if (totalMinutes === 0 && seconds > 0) {
    totalMinutes = 1;
  }

  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes}m`);
  }

  return parts.join(' ');
}

function getUsageResetSeconds(window) {
  if (!isObject(window)) {
    return null;
  }

  if (window.reset_at !== null && window.reset_at !== undefined) {
    return window.reset_at - Math.floor(Date.now() / 1000);
  }

  if (window.reset_after_seconds !== null && window.reset_after_seconds !== undefined) {
    return window.reset_after_seconds;
  }

  return null;
}

function getUsageResetTimestamp(window) {
  if (!isObject(window)) {
    return null;
  }

  if (window.reset_at !== null && window.reset_at !== undefined) {
    const numericResetAt = Number(window.reset_at);
    if (Number.isFinite(numericResetAt)) {
      return numericResetAt * 1000;
    }
    const parsed = new Date(window.reset_at);
    return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
  }

  if (window.reset_after_seconds !== null && window.reset_after_seconds !== undefined) {
    const numericSeconds = Number(window.reset_after_seconds);
    if (Number.isFinite(numericSeconds)) {
      return Date.now() + numericSeconds * 1000;
    }
  }

  return null;
}

function formatUsageReset(window, options = {}) {
  const seconds = getUsageResetSeconds(window);
  if (seconds === null) {
    return '重置時間：未提供';
  }

  if (seconds <= 0) {
    return '已到重置時間';
  }

  if (options.exactTime) {
    const timestamp = getUsageResetTimestamp(window);
    if (timestamp !== null) {
      return `於 ${formatDateTime(timestamp, options.timeFormat || 'local', { withSeconds: false })} 重置`;
    }
  }

  return `約 ${formatCompactDurationFromSeconds(seconds)} 後重置`;
}

function getUsageColor(usedPercent) {
  if (usedPercent === null || usedPercent === undefined) {
    return 'yellow';
  }

  if (usedPercent >= 90) {
    return 'red';
  }

  if (usedPercent >= 75) {
    return 'yellow';
  }

  return 'green';
}

const USAGE_CARD_WIDTH = 42;
const USAGE_BAR_WIDTH = 28;
const USAGE_CARD_GAP = 2;
const USAGE_CARD_RESET_LINE_INDEX = 3;
const MOUSE_INPUT_BUFFER_LIMIT = 128;

function extractMouseEvents(input) {
  const events = [];
  let rest = input;
  const sgrPattern = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
  const x10Pattern = /^\x1b\[M([\s\S])([\s\S])([\s\S])/;
  let matched = true;

  while (matched) {
    matched = false;

    const sgr = rest.match(sgrPattern);
    if (sgr) {
      events.push({
        button: Number(sgr[1]),
        col: Number(sgr[2]),
        row: Number(sgr[3]),
        press: sgr[4] === 'M',
      });
      rest = rest.slice(sgr[0].length);
      matched = true;
      continue;
    }

    const x10 = rest.match(x10Pattern);
    if (x10) {
      events.push({
        button: x10[1].charCodeAt(0) - 32,
        col: x10[2].charCodeAt(0) - 32,
        row: x10[3].charCodeAt(0) - 32,
        press: true,
      });
      rest = rest.slice(x10[0].length);
      matched = true;
    }
  }

  return {
    events,
    rest,
  };
}

function getCurrentTerminalWidth() {
  if (!process.stdout) {
    return 0;
  }

  const columns = Number(process.stdout.columns);
  return Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 0;
}

function getTerminalSize(output = process.stdout) {
  const normalizeDimension = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  };

  return {
    columns: output ? normalizeDimension(output.columns) : 0,
    rows: output ? normalizeDimension(output.rows) : 0,
  };
}

function terminalSizeChanged(previous, current) {
  return previous.columns !== current.columns || previous.rows !== current.rows;
}

function clearTerminal(output = process.stdout) {
  if (output && typeof output.write === 'function') {
    output.write('\x1b[2J\x1b[H');
  }
}

function trackPrintedLine(renderState, line) {
  if (!renderState) return;
  const columns = getCurrentTerminalWidth();
  for (const part of line.split('\n')) {
    renderState.row += columns ? Math.max(1, Math.ceil(textDisplayWidth(part) / columns)) : 1;
  }
}

function buildUsageProgressBar(remainingPercent, width = USAGE_BAR_WIDTH, color = 'green') {
  if (remainingPercent === null || remainingPercent === undefined) {
    return paint('gray', '─'.repeat(width));
  }

  const filledWidth = Math.round((width * remainingPercent) / 100);
  return `${paint(color, '█'.repeat(filledWidth))}${paint(
    'gray',
    '░'.repeat(Math.max(0, width - filledWidth))
  )}`;
}

function getUsageCardTitle(label, windowType) {
  const suffix = windowType === 'primary' ? '5 小時使用情況限制' : '每週用量上限';

  if (label === '目前工作階段' || label === '每週額度') {
    return suffix;
  }

  return `${maskEmailAddresses(String(label))} ${suffix}`;
}

function supportsTerminalHyperlinks(output = process.stdout, environment = process.env) {
  return Boolean(output && output.isTTY && environment.TERM !== 'dumb');
}

function formatUsageCardTitle(
  title,
  hyperlinksEnabled = supportsTerminalHyperlinks(),
  colorsEnabled = COLOR
) {
  const text = String(title);
  const match = /\bgpt-reserve\b/.exec(text);
  const dim = (value) => colorsEnabled && value
    ? `\x1b[2m${value}\x1b[0m`
    : value;

  if (!hyperlinksEnabled || !match) {
    return dim(text);
  }

  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  const hyperlink = `\x1b]8;;${GPT_RESERVE_HELP_URL}\x1b\\gpt-reserve\x1b]8;;\x1b\\`;
  // 使用可由終端機主題重新映射的 ANSI 色盤，避免固定 RGB 在深色或淺色主題失去對比。
  const linkedLabel = colorsEnabled
    ? `\x1b[36;4m${hyperlink}\x1b[0m`
    : hyperlink;

  return `${dim(before)}${linkedLabel}${dim(after)}`;
}

function centerText(value, width) {
  const text = String(value);
  const padding = Math.max(0, width - textDisplayWidth(text));
  const leftPadding = Math.floor(padding / 2);
  const rightPadding = padding - leftPadding;
  return `${' '.repeat(leftPadding)}${text}${' '.repeat(rightPadding)}`;
}

function buildRoundedBoxLines(contentLines, contentWidth) {
  const safeWidth = Math.max(
    contentWidth,
    ...contentLines.map((line) => textDisplayWidth(line))
  );
  const top = `╭${'─'.repeat(safeWidth + 2)}╮`;
  const bottom = `╰${'─'.repeat(safeWidth + 2)}╯`;
  const body = contentLines.map((line) => {
    const text = String(line);
    const padding = Math.max(0, safeWidth - textDisplayWidth(text));
    return `│ ${text}${' '.repeat(padding)} │`;
  });

  return [paint('bold', top), ...body, paint('bold', bottom)];
}

function buildUsageCardLines(title, window, contentWidth = USAGE_CARD_WIDTH, displayOptions = {}) {
  const color = getUsageColor(window.used_percent);
  const remaining = formatPercent(window.remaining_percent);
  const used = formatPercent(window.used_percent);
  const reset = formatUsageReset(window, displayOptions)
    .replace(/^重置時間：/, '')
    .replace(/重置$/, '重設');
  const contentLines = [
    formatUsageCardTitle(title, displayOptions.hyperlinks, displayOptions.colors),
    `${paint(color, remaining)} ${paint('dim', '剩餘')} ${paint('gray', `・已使用 ${used}`)}`,
    buildUsageProgressBar(
      window.remaining_percent,
      Math.max(USAGE_BAR_WIDTH, contentWidth),
      color
    ),
    `${paint('dim', '重設時間')} ${paint('gray', reset)}`,
  ];
  return buildRoundedBoxLines(contentLines, contentWidth);
}

function getUsageLayout(cards, maxTotalWidth = 0) {
  const terminalWidth = getCurrentTerminalWidth();
  const naturalCardWidth = Math.max(
    USAGE_CARD_WIDTH,
    ...cards.map((card) => textDisplayWidth(card.title))
  );
  const availableWidth = maxTotalWidth > 0
    ? terminalWidth > 0
      ? Math.min(terminalWidth, maxTotalWidth)
      : maxTotalWidth
    : terminalWidth;

  if (!availableWidth) {
    return {
      cardContentWidth: naturalCardWidth,
      boxContentWidth: naturalCardWidth,
      terminalWidth: 0,
      twoColumns: false,
    };
  }

  const twoColumnContentWidth = Math.floor(
    (availableWidth - USAGE_CARD_GAP - 8) / 2
  );
  if (cards.length >= 2 && twoColumnContentWidth >= naturalCardWidth) {
    return {
      cardContentWidth: twoColumnContentWidth,
      boxContentWidth: availableWidth - 4,
      terminalWidth: availableWidth,
      twoColumns: true,
    };
  }

  return {
    cardContentWidth: Math.max(1, availableWidth - 4),
    boxContentWidth: availableWidth - 4,
    terminalWidth: availableWidth,
    twoColumns: false,
  };
}

function printUsageCards(cards, layout = getUsageLayout(cards), displayOptions = {}) {
  const renderState = displayOptions.renderState || null;
  const normalizedCards = cards.map((card) => ({
    lines: buildUsageCardLines(card.title, card.window, layout.cardContentWidth, displayOptions),
  }));

  const cardOuterWidth = layout.cardContentWidth + 4;
  let printedLines = 0;

  if (layout.twoColumns) {
    printedLines = printCreditCardsInTwoColumns(
      normalizedCards,
      layout.terminalWidth,
      layout.cardContentWidth,
      USAGE_CARD_GAP
    );
    if (renderState) {
      const rowHeight = Math.max(...normalizedCards.map((card) => card.lines.length));
      const gap = USAGE_CARD_GAP;
      let pairIndex = 0;
      for (let i = 0; i < normalizedCards.length; i += 2) {
        const pairBaseRow = renderState.row + pairIndex * rowHeight;
        pairIndex += 1;
        const zoneRow = pairBaseRow + USAGE_CARD_RESET_LINE_INDEX + 2;
        renderState.zones.push({
          row: zoneRow,
          colStart: 1,
          colEnd: cardOuterWidth - 1,
        });
        if (normalizedCards[i + 1]) {
          const rightEdge = cardOuterWidth + gap + 1;
          renderState.zones.push({
            row: zoneRow,
            colStart: rightEdge,
            colEnd: rightEdge + cardOuterWidth - 2,
          });
        }
      }
    }
  } else {
    printedLines = printCreditCardsInSingleColumn(normalizedCards);
    if (renderState) {
      let baseRow = renderState.row;
      normalizedCards.forEach((card) => {
        renderState.zones.push({
          row: baseRow + USAGE_CARD_RESET_LINE_INDEX + 2,
          colStart: 1,
          colEnd: cardOuterWidth - 1,
        });
        baseRow += card.lines.length;
      });
    }
  }

  if (renderState) {
    renderState.row += printedLines;
  }
  return printedLines;
}

// 卡片顯示順序：gpt-reserve 緊接在主要額度之後，其餘（例如 Spark）依原始順序排在最後。
const ADDITIONAL_RATE_LIMIT_DISPLAY_ORDER = ['gpt-reserve', 'GPT-5.3-Codex-Spark'];

function getAdditionalRateLimitDisplayRank(limit) {
  const index = ADDITIONAL_RATE_LIMIT_DISPLAY_ORDER.indexOf(limit && limit.name);
  return index === -1 ? ADDITIONAL_RATE_LIMIT_DISPLAY_ORDER.length : index;
}

function sortAdditionalRateLimitsForDisplay(limits) {
  return limits
    .map((limit, index) => ({ limit, index }))
    .sort((a, b) => {
      const rankDiff = getAdditionalRateLimitDisplayRank(a.limit)
        - getAdditionalRateLimitDisplayRank(b.limit);
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map((entry) => entry.limit);
}

function getUsageCards(usage) {
  if (!usage) {
    return [];
  }

  const cards = [];
  if (usage.primary_window) {
    cards.push({
      title: getUsageCardTitle(
        usage.primary_window.name,
        usage.primary_window.name === '每週額度' ? 'secondary' : 'primary'
      ),
      window: usage.primary_window,
    });
  }
  if (usage.secondary_window) {
    cards.push({
      title: getUsageCardTitle(usage.secondary_window.name, 'secondary'),
      window: usage.secondary_window,
    });
  }

  const additionalRateLimits = Array.isArray(usage.additional_rate_limits)
    ? sortAdditionalRateLimitsForDisplay(usage.additional_rate_limits)
    : [];
  additionalRateLimits.forEach((limit) => {
    if (limit.primary_window) {
      cards.push({
        title: getUsageCardTitle(
          limit.name,
          limit.primary_window.name === '每週額度' ? 'secondary' : 'primary'
        ),
        window: limit.primary_window,
      });
    }
    if (limit.secondary_window) {
      cards.push({
        title: getUsageCardTitle(limit.name, 'secondary'),
        window: limit.secondary_window,
      });
    }
  });

  return cards;
}

function printUsageSection(usage, layout, displayOptions = {}) {
  console.log(paint('bold', '使用額度'));

  const renderState = displayOptions.renderState || null;
  const cards = getUsageCards(usage);
  if (!cards.length) {
    console.log('- 使用額度資料不可用');
    if (renderState) renderState.row += 2;
    return;
  }

  if (renderState) {
    renderState.row += 1;
  }
  printUsageCards(cards, layout || getUsageLayout(cards), displayOptions);
}

function parseStatusMood(status) {
  const normalized = (status || '').toString().toLowerCase();

  if (!normalized) {
    return {
      icon: '[-]',
      tone: '資料不完整',
      color: 'yellow',
    };
  }

  if (normalized === 'available') {
    return {
      icon: '[可用]',
      tone: '',
      color: 'green',
    };
  }

  if (normalized.includes('active')) {
    return {
      icon: '[可用]',
      tone: '仍在有效',
      color: 'green',
    };
  }

  if (normalized.includes('used') || normalized.includes('consumed')) {
    return {
      icon: '[已用]',
      tone: '已用盡',
      color: 'gray',
    };
  }

  if (normalized.includes('expired')) {
    return {
      icon: '[過期]',
      tone: '已過期',
      color: 'red',
    };
  }

  if (normalized.includes('pending')) {
    return {
      icon: '[待審核]',
      tone: '狀態待確',
      color: 'blue',
    };
  }

  return {
    icon: '[未知]',
    tone: '未知狀態',
    color: 'magenta',
  };
}

function buildCreditLine(prefix, content, width = CREDIT_WIDTH) {
  if (width === undefined && typeof content === 'number') {
    width = content;
    content = prefix;
    prefix = '';
  }
  const text = `${prefix || ''}${String(content || '')}`;
  const visibleLen = textDisplayWidth(text);
  const padding = Math.max(0, width - visibleLen);
  return `│ ${text}${' '.repeat(padding)} │`;
}

function stripAnsi(value) {
  return String(value)
    .replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;]*m/g, '');
}

function textDisplayWidth(value) {
  const text = stripAnsi(String(value));
  let width = 0;

  for (const char of text) {
    const codePoint = char.codePointAt(0);
    const isWideChar =
      (codePoint >= 0x1100 && codePoint <= 0x115f) ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x20000 && codePoint <= 0x2fffd) ||
      (codePoint >= 0x30000 && codePoint <= 0x3fffd);
    width += isWideChar ? 2 : 1;
  }

  return width;
}

function getCreditCardLines(index, credit, displayOptions = {}) {
  const mood = parseStatusMood(credit.status);
  const timeFormat = displayOptions.timeFormat || 'local';
  const grantedAt = formatDateTime(credit.granted_at, timeFormat, { withSeconds: false });
  const expiresAt = formatDateTime(credit.expires_at, timeFormat, { withSeconds: false });
  const remaining = compactRemaining(credit.expires_at);
  const idx = String(index + 1).padStart(3, '0');
  const status = credit.status != null ? maskEmailAddresses(String(credit.status)) : 'N/A';
  const statusLine = `${paint(mood.color, mood.icon)} ${paint('dim', `status=${status}`)}${
    mood.tone ? ` ${paint(mood.color, mood.tone)}` : ''
  }`;
  const lines = [
    paint('cyan', `#${idx}`),
    statusLine,
    `${paint(remaining.color, remaining.icon)} ${paint(remaining.color, remaining.text)}`,
    `${paint('dim', '[期限]')} ${paint('dim', '獲得')} ${paint('blue', grantedAt)}  ${paint('dim', '到期')} ${paint(
      'blue',
      expiresAt
    )}`,
  ];

  return lines;
}

function buildCreditCardLines(lines, contentWidth = CREDIT_WIDTH) {
  const safeWidth = Math.max(contentWidth, CREDIT_WIDTH, ...lines.map((item) => textDisplayWidth(item)));
  const top = `┌${'─'.repeat(safeWidth + 2)}┐`;
  const bottom = `└${'─'.repeat(safeWidth + 2)}┘`;

  return [
    paint('bold', top),
    ...lines.map((line) => buildCreditLine('', line, safeWidth)),
    paint('bold', bottom),
  ];
}

function printCreditCardsInSingleColumn(cards) {
  let printedLines = 0;
  cards.forEach((card) => {
    card.lines.forEach((line) => {
      console.log(line);
      printedLines += 1;
    });
  });
  return printedLines;
}

function printCreditCardsInTwoColumns(cards, terminalWidth, cardWidth, gap = CREDIT_GAP) {
  const cardOuterWidth = cardWidth + 4;
  const canTwoColumns = cards.length >= 2 && terminalWidth >= cardOuterWidth * 2 + gap;

  if (!canTwoColumns) {
    return 0;
  }

  const cardLines = cards.map((card) => card.lines);
  const rowHeight = Math.max(...cardLines.map((item) => item.length));
  let printedLines = 0;

  for (let i = 0; i < cardLines.length; i += 2) {
    const left = cardLines[i];
    const right = cardLines[i + 1] || null;

    for (let row = 0; row < rowHeight; row += 1) {
      const leftLine = left[row] || '';
      const rightLine = right ? right[row] : '';
      const columnGap = right ? ' '.repeat(gap) : '';
      console.log(`${leftLine}${columnGap}${rightLine}`);
      printedLines += 1;
    }
  }

  return printedLines;
}

function getWatchCountdownSeconds(nextRefreshAt, now = Date.now()) {
  return Math.max(0, Math.ceil((nextRefreshAt - now) / 1000));
}

function formatPlanName(planType) {
  if (typeof planType !== 'string' || !planType.trim()) {
    return 'N/A';
  }

  const normalized = maskEmailAddresses(planType.trim().toLowerCase());
  const knownPlans = {
    free: 'Free',
    plus: 'Plus',
    pro: 'Pro 20x',
    prolite: 'Pro 5x',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    edu: 'Edu',
  };

  return knownPlans[normalized] || normalized
    .split(/[-_]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function formatRenewalTime(expiresAt, timeFormat = 'local') {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') {
    return 'N/A';
  }

  const numericValue = Number(expiresAt);
  const date = Number.isFinite(numericValue)
    ? new Date(numericValue > 1_000_000_000_000 ? numericValue : numericValue * 1000)
    : new Date(expiresAt);
  if (Number.isNaN(date.getTime())) {
    return 'N/A';
  }

  return formatDateTime(date, timeFormat, { withSeconds: false });
}

function getSubscriptionExpiresAt(accountStatus, accountId) {
  if (!isObject(accountStatus)) {
    return null;
  }

  if (isObject(accountStatus.account_plan)) {
    return accountStatus.account_plan.subscription_expires_at_timestamp ?? null;
  }

  if (!isObject(accountStatus.accounts)) {
    return null;
  }

  const accountEntries = Object.values(accountStatus.accounts).filter(isObject);
  const matchingAccount = accountEntries.find((entry) =>
    isObject(entry.account) && entry.account.account_id === accountId
  );
  const defaultAccount = isObject(accountStatus.accounts.default)
    ? accountStatus.accounts.default
    : null;
  const selectedAccount = matchingAccount || defaultAccount || accountEntries[0];

  return isObject(selectedAccount) && isObject(selectedAccount.entitlement)
    ? selectedAccount.entitlement.expires_at ?? null
    : null;
}

const EMAIL_LOCAL_PART = /[\p{L}\p{M}\p{N}._%+!#$&'*=?^\x60{|}~-]+/gu;
const EMAIL_PATTERN = new RegExp(
  String.raw`^${EMAIL_LOCAL_PART.source}@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*$`,
  'u'
);

function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  return EMAIL_PATTERN.test(email) ? email : null;
}

function maskEmailAddresses(text) {
  if (!text.includes('@')) return text;
  // 按連續字元掃描，避免在很長的 API 訊息裡對每個字元重複搜尋 @。
  return text.replace(EMAIL_LOCAL_PART, (local, offset) => {
    if (text[offset + local.length] !== '@' || /^.{0,2}\*{3}.?$/u.test(local)) return local;
    const chars = Array.from(local);
    const prefix = chars.length >= 5 ? chars.slice(0, 2).join('') : chars.length > 1 ? chars[0] : '';
    const suffix = chars.length >= 3 ? chars[chars.length - 1] : '';
    return `${prefix}***${suffix}`;
  });
}

function getDisplayEmail(idEmail, usageRaw, showEmail) {
  const email = idEmail || normalizeEmail(usageRaw?.email);
  return email && !showEmail ? maskEmailAddresses(email) : email;
}

function getIdTokenInfo(idToken) {
  const payloadSegment = typeof idToken === 'string' ? idToken.split('.')[1] : null;
  let payload = null;
  try {
    if (payloadSegment) {
      payload = JSON.parse(Buffer.from(payloadSegment, 'base64').toString('utf8'));
    }
  } catch {
    // id_token 只提供顯示資訊，無法解讀時仍可使用 access_token 查詢。
  }
  return {
    email: normalizeEmail(payload?.email) ||
      normalizeEmail(payload?.['https://api.openai.com/profile']?.email),
    renewalAtFallback: payload?.['https://api.openai.com/auth']?.chatgpt_subscription_active_until ?? null,
  };
}

function buildHeaderField(label, value, contentWidth, style = 'cyan') {
  const prefix = `${paint('dim', label)}：`;
  const indent = textDisplayWidth(prefix);
  const available = Math.max(2, contentWidth - indent);
  if (textDisplayWidth(value) <= available) return [prefix + paint(style, value)];

  // 優先保留整段網域、日期、時間與時區，單段過長時才按字元換行。
  const lines = [];
  let line = '';
  let width = 0;
  for (const part of value.split(/(?=[ @])/)) {
    if (line && width + textDisplayWidth(part) > available) {
      lines.push(line);
      line = '';
      width = 0;
    }
    for (const char of part) {
      if (!line && char === ' ') continue;
      const charWidth = textDisplayWidth(char);
      if (width + charWidth > available) {
        lines.push(line);
        line = '';
        width = 0;
      }
      line += char;
      width += charWidth;
    }
  }
  lines.push(line);
  return lines.map((part, index) =>
    (index === 0 ? prefix : ' '.repeat(indent)) + paint(style, part)
  );
}

function buildHeaderDetailLines(nowText, contentWidth, accountInfo = {}) {
  const renewal = formatRenewalTime(accountInfo.renewalAt, accountInfo.timeFormat);
  const rows = [
    [
      buildHeaderField('電子郵件', accountInfo.email || 'N/A', contentWidth, 'bold'),
      buildHeaderField('使用方案', formatPlanName(accountInfo.planType), contentWidth),
    ],
    [
      buildHeaderField('查詢時間', nowText, contentWidth),
      buildHeaderField('續約時間', renewal, contentWidth),
    ],
  ];
  const rightWidth = Math.max(...rows.map(([, right]) => textDisplayWidth(right[0])));
  return rows.flatMap(([left, right]) => {
    if (left.length > 1 || right.length > 1) return [...left, ...right];
    const space = contentWidth - textDisplayWidth(left[0]);
    const gap = space - (space >= rightWidth + 2 ? rightWidth : textDisplayWidth(right[0]));
    return gap >= 2 ? [left[0] + ' '.repeat(gap) + right[0]] : [...left, ...right];
  });
}

function buildWatchControlsLine(countdownSeconds, lineWidth, showToggleHint = false) {
  const controls = paint(
    'dim',
    showToggleHint
      ? 'Spacebar 立即刷新，q 結束監視；點擊「重設時間」切換顯示。'
      : 'Spacebar 立即刷新，q 結束監視。'
  );
  if (countdownSeconds === null || countdownSeconds === undefined) {
    return controls;
  }

  const countdown = `${paint('dim', '下次刷新')}：${paint('cyan', `${countdownSeconds} 秒`)}`;
  const padding = Math.max(2, lineWidth - textDisplayWidth(controls) - textDisplayWidth(countdown));
  return `${controls}${' '.repeat(padding)}${countdown}`;
}

function printHeader(contentWidth = null, watchOptions = {}) {
  const now = new Date();
  const nowText = formatDateTime(now, watchOptions.timeFormat || 'local', { withSeconds: true });
  const terminalWidth = getCurrentTerminalWidth();
  const resolvedContentWidth = contentWidth ||
    (terminalWidth ? Math.max(1, terminalWidth - 4) : USAGE_CARD_WIDTH);
  const detailLines = buildHeaderDetailLines(nowText, resolvedContentWidth, watchOptions);
  const headerContentWidth = Math.max(
    resolvedContentWidth,
    ...detailLines.map((line) => textDisplayWidth(line))
  );
  const lines = buildRoundedBoxLines(
    [
      centerText(paint('bold', `Codex 額度查詢 (v${APP_VERSION})`), headerContentWidth),
      ...detailLines,
    ],
    headerContentWidth
  );

  lines.forEach((line) => console.log(line));
  if (watchOptions.renderState) {
    watchOptions.renderState.row += lines.length;
  }
}

function printManualResetSection(credits, layout, displayOptions = {}) {
  console.log(paint('bold', '手動重置額度'));
  const printedLines = printCredits(credits, layout, displayOptions);
  if (displayOptions.renderState) {
    displayOptions.renderState.row += 1 + printedLines;
  }
}

function prepareCreditCards(credits, minimumContentWidth = CREDIT_WIDTH, displayOptions = {}) {
  const prepared = (Array.isArray(credits) ? credits : [])
    .map((credit, index) => {
      if (!credit || typeof credit !== 'object') {
        return null;
      }

      const lines = getCreditCardLines(index, credit, displayOptions);
      const contentWidth = Math.max(
        minimumContentWidth,
        CREDIT_WIDTH,
        ...lines.map((item) => textDisplayWidth(item))
      );
      return {
        lines,
        width: contentWidth,
      };
    })
    .filter(Boolean);

  if (!prepared.length) {
    return {
      cards: [],
      contentWidth: CREDIT_WIDTH,
    };
  }

  const maxContentWidth = Math.max(...prepared.map((item) => item.width));
  return {
    cards: prepared.map((item) => ({
      lines: buildCreditCardLines(item.lines, maxContentWidth),
    })),
    contentWidth: maxContentWidth,
  };
}

function getManualResetLayout(credits, displayOptions = {}) {
  const terminalWidth = getCurrentTerminalWidth();
  const cappedTerminalWidth = terminalWidth > 0
    ? Math.min(terminalWidth, MAX_LAYOUT_WIDTH)
    : 0;
  let prepared = prepareCreditCards(credits, CREDIT_WIDTH, displayOptions);
  let cardOuterWidth = prepared.contentWidth + 4;
  const twoColumns =
    prepared.cards.length >= 2 && cappedTerminalWidth >= cardOuterWidth * 2 + CREDIT_GAP;
  // Stacked credits still share the available page width with the usage section.
  if (!twoColumns && prepared.cards.length > 0 && cappedTerminalWidth > cardOuterWidth) {
    prepared = prepareCreditCards(credits, cappedTerminalWidth - 4, displayOptions);
    cardOuterWidth = prepared.contentWidth + 4;
  }
  const totalWidth = twoColumns
    ? cardOuterWidth * 2 + CREDIT_GAP
    : prepared.cards.length === 0 && cappedTerminalWidth > 0
      ? cappedTerminalWidth
      : cardOuterWidth;

  return {
    ...prepared,
    terminalWidth,
    twoColumns,
    totalWidth,
    boxContentWidth: totalWidth - 4,
  };
}

function printCredits(credits, layout = getManualResetLayout(credits), displayOptions = {}) {
  if (!layout.cards.length) {
    printNoCreditsBox(layout);
    return 3;
  }

  if (layout.twoColumns) {
    return printCreditCardsInTwoColumns(layout.cards, layout.terminalWidth, layout.contentWidth);
  }

  return printCreditCardsInSingleColumn(layout.cards);
}

function printNoCreditsBox(layout) {
  const contentWidth = Math.max(
    CREDIT_WIDTH,
    Math.min(layout.totalWidth, MAX_LAYOUT_WIDTH) - 4
  );
  const message = paint('dim', '目前沒有可用的手動重置額度');
  const padding = Math.max(0, contentWidth - textDisplayWidth(message));
  const leftPad = Math.floor(padding / 2);
  const rightPad = padding - leftPad;
  const top = `┌${'─'.repeat(contentWidth + 2)}┐`;
  const bottom = `└${'─'.repeat(contentWidth + 2)}┘`;

  console.log(paint('bold', top));
  console.log(`│ ${' '.repeat(leftPad)}${message}${' '.repeat(rightPad)} │`);
  console.log(paint('bold', bottom));
}

function createRedeemRequestId(randomUUIDFunction = crypto.randomUUID) {
  if (typeof randomUUIDFunction === 'function') {
    return randomUUIDFunction();
  }

  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function getAvailableResetCount(rateLimitResponse) {
  if (!isObject(rateLimitResponse)) {
    return null;
  }

  const value = toFiniteNumber(rateLimitResponse.available_count);
  if (value === null || value < 0 || !Number.isInteger(value)) {
    return null;
  }

  return value;
}

function getUsageWindowEntries(usage) {
  if (!isObject(usage)) {
    return [];
  }

  const entries = [
    ['primary', usage.primary_window],
    ['secondary', usage.secondary_window],
  ];
  const additionalLimits = Array.isArray(usage.additional_rate_limits)
    ? usage.additional_rate_limits
    : [];

  for (const limit of additionalLimits) {
    if (!isObject(limit)) {
      continue;
    }

    entries.push(
      [`additional:${limit.id}:primary`, limit.primary_window],
      [`additional:${limit.id}:secondary`, limit.secondary_window]
    );
  }

  return entries.filter(([, window]) => isObject(window));
}

function compareUsageDecrease(beforeUsage, afterUsage) {
  const beforeWindows = new Map(
    getUsageWindowEntries(beforeUsage).map(([key, window]) => [key, window.used_percent])
  );
  let comparable = false;

  for (const [key, window] of getUsageWindowEntries(afterUsage)) {
    const before = beforeWindows.get(key);
    const after = window.used_percent;
    if (typeof before !== 'number' || typeof after !== 'number') {
      continue;
    }

    comparable = true;
    if (after < before) {
      return {
        comparable: true,
        decreased: true,
      };
    }
  }

  return {
    comparable,
    decreased: false,
  };
}

function printResetPreview(availableCount, usage, email) {
  console.log(paint('bold', '準備重置 Codex 用量'));
  if (email) console.log(`${paint('dim', '電子郵件')}：${paint('bold', email)}`);
  console.log(`可用手動重置額度：${availableCount}`);

  const windows = getUsageWindowEntries(usage)
    .filter(([key]) => key === 'primary' || key === 'secondary');
  for (const [, window] of windows) {
    console.log(`${window.name}：已使用 ${formatPercent(window.used_percent)}`);
  }

  console.log('此操作可能消耗一筆不可復原的手動重置額度。');
}

function confirmResetUsage(
  availableCount,
  input = process.stdin,
  output = process.stdout
) {
  if (!input || !input.isTTY || !output || !output.isTTY) {
    throw new Error('--reset 只能在互動式終端機執行');
  }

  const prompt = `輸入「確認重置用量」以使用 1 筆額度（目前可用 ${availableCount} 筆）：`;
  const interface = readline.createInterface({
    input,
    output,
  });

  return new Promise((resolve) => {
    interface.question(prompt, (answer) => {
      interface.close();
      resolve(answer.trim() === '確認重置用量');
    });
  });
}

function normalizeResetOutcome(response) {
  if (!isObject(response)) {
    return null;
  }

  const rawOutcome = response.code ?? response.outcome;
  const outcomes = {
    reset: 'reset',
    already_redeemed: 'already_redeemed',
    alreadyRedeemed: 'already_redeemed',
    nothing_to_reset: 'nothing_to_reset',
    nothingToReset: 'nothing_to_reset',
    no_credit: 'no_credit',
    noCredit: 'no_credit',
  };

  return outcomes[rawOutcome] || null;
}

function printResetVerificationWarnings(beforeState, afterState) {
  const comparison = compareUsageDecrease(beforeState.usage, afterState.usage);
  if (!comparison.comparable) {
    console.error(
      paint('yellow', '警告：重置已獲後端接受，但查無足夠的前後用量資料可驗證是否恢復。')
    );
  } else if (!comparison.decreased) {
    console.error(
      paint(
        'yellow',
        '警告：重置已獲後端接受，但重新查詢後未觀察到用量下降；請勿使用新的 UUID 立即重試。'
      )
    );
  }

  const beforeCount = getAvailableResetCount(beforeState.rateLimit);
  const afterCount = getAvailableResetCount(afterState.rateLimit);
  if (beforeCount !== null && afterCount !== null && afterCount >= beforeCount) {
    console.error(
      paint('yellow', '警告：重新查詢後尚未觀察到可用手動重置額度減少。')
    );
  }
}

async function runReset(options, dependencies = {}) {
  const { accessToken, accountId, email } = loadCredentials(options.authPath);
  const requestRateLimitFunction = dependencies.requestRateLimitFunction || requestRateLimit;
  const requestUsageFunction = dependencies.requestUsageFunction || requestUsage;
  const requestConsumeResetFunction =
    dependencies.requestConsumeResetFunction || requestConsumeReset;
  const confirmationFunction = dependencies.confirmationFunction || confirmResetUsage;
  const renderAfterFunction = dependencies.renderAfterFunction || runOnce;
  const createRequestIdFunction =
    dependencies.createRequestIdFunction || createRedeemRequestId;

  const [rateLimitRequest, usageRequest] = await Promise.allSettled([
    requestRateLimitFunction(accessToken, accountId),
    requestUsageFunction(accessToken, accountId),
  ]);

  if (rateLimitRequest.status === 'rejected') {
    throw rateLimitRequest.reason;
  }

  const rateLimit = rateLimitRequest.value;
  const availableCount = getAvailableResetCount(rateLimit);
  if (availableCount === null) {
    throw new Error('手動重置額度 API 回傳格式非預期：缺少有效的 available_count');
  }
  if (availableCount === 0) {
    throw new Error('目前沒有可用的手動重置額度');
  }

  let usage = null;
  if (usageRequest.status === 'fulfilled') {
    try {
      usage = normalizeUsageResponse(usageRequest.value);
    } catch (error) {
      console.error(
        paint('yellow', `警告：重置前無法解析使用額度。${getErrorMessage(error)}`)
      );
    }
  } else {
    console.error(
      paint('yellow', `警告：重置前無法查詢使用額度。${getErrorMessage(usageRequest.reason)}`)
    );
  }

  printResetPreview(availableCount, usage, getDisplayEmail(email, usageRequest.value, options.showEmail));
  if (options.force) {
    console.log('已指定 --force，略過互動確認並直接執行重置。');
  } else {
    const confirmed = await confirmationFunction(availableCount);
    if (!confirmed) {
      console.log('已取消，未使用手動重置額度。');
      return {
        outcome: 'cancelled',
      };
    }
  }

  const redeemRequestId = options.resetRequestId || createRequestIdFunction();
  if (!isUuid(redeemRequestId)) {
    throw new Error('產生的重置冪等鍵不是有效的 UUID');
  }

  let consumeResponse;
  try {
    consumeResponse = await requestConsumeResetFunction(
      accessToken,
      accountId,
      redeemRequestId
    );
  } catch (error) {
    if (error && error.outcomeUncertain) {
      throw new Error(
        `${getErrorMessage(error)} 重置結果不明，請勿產生新的 UUID；確認後請使用 --reset=${redeemRequestId} 重試同一次操作。`
      );
    }

    throw error;
  }

  const outcome = normalizeResetOutcome(consumeResponse);
  if (outcome === 'nothing_to_reset') {
    throw new Error('後端回報目前沒有符合重置資格的用量視窗；未使用手動重置額度');
  }
  if (outcome === 'no_credit') {
    throw new Error('後端回報沒有可用的手動重置額度');
  }
  if (!outcome) {
    const responseText = sanitizeSensitiveText(JSON.stringify(consumeResponse), [
      accessToken,
      accountId,
    ]);
    throw new Error(`重置 API 回傳未知結果：${responseText}`);
  }

  if (outcome === 'already_redeemed') {
    console.log('相同冪等鍵的重置操作先前已完成；不會再次消耗額度。');
  } else {
    const windowsReset = toFiniteNumber(consumeResponse.windows_reset);
    const suffix = windowsReset === null ? '' : `，後端回報重置 ${windowsReset} 個用量視窗`;
    console.log(`後端已接受重置並使用 1 筆額度${suffix}。`);
  }

  console.log('重新查詢目前用量與手動重置額度：');
  let afterState;
  try {
    afterState = await renderAfterFunction({
      ...options,
      reset: false,
      resetRequestId: null,
      force: false,
    });
  } catch (error) {
    console.error(
      paint(
        'yellow',
        `警告：後端已接受重置，但重新查詢驗證失敗。請勿使用新的 UUID 立即重試。${getErrorMessage(error)}`
      )
    );
    return {
      outcome,
      redeemRequestId,
      consumeResponse,
      verification: null,
    };
  }

  if (outcome === 'reset') {
    printResetVerificationWarnings(
      {
        rateLimit,
        usage,
      },
      afterState
    );
  }

  return {
    outcome,
    redeemRequestId,
    consumeResponse,
    verification: afterState,
  };
}

async function queryAccount({ accessToken, accountId, email, renewalAtFallback }) {
  const [rateLimitRequest, usageRequest, accountRequest] = await Promise.allSettled([
    requestRateLimit(accessToken, accountId),
    requestUsage(accessToken, accountId),
    requestAccountStatus(accessToken, accountId),
  ]);

  if (rateLimitRequest.status === 'rejected') {
    const message = sanitizeSensitiveText(getErrorMessage(rateLimitRequest.reason), [
      accessToken,
      accountId,
    ]);
    throw new Error(message);
  }

  const result = rateLimitRequest.value;
  if (!result || typeof result !== 'object') {
    throw new Error('API 回傳格式非預期');
  }

  let usage = null;
  let usageRaw = null;
  let usageError = null;

  if (usageRequest.status === 'fulfilled') {
    usageRaw = usageRequest.value;
    try {
      usage = normalizeUsageResponse(usageRequest.value);
    } catch (error) {
      usageError = error;
    }
  } else {
    usageError = usageRequest.reason;
  }
  const accountStatus = accountRequest.status === 'fulfilled' ? accountRequest.value : null;

  return {
    rateLimit: result,
    usage,
    usageRaw,
    usageError,
    accountStatus,
    accountId,
    email,
    renewalAtFallback,
  };
}

async function queryResults(options) {
  const paths = options.authPaths || [options.authPath];
  const sensitiveValues = [];
  const requests = await Promise.allSettled(paths.map(async (authPath) => {
    const credentials = loadCredentials(authPath);
    // 帳戶狀態回應可能同時包含本次查詢的其他帳號。
    sensitiveValues.push(credentials.accessToken, credentials.accountId);
    return queryAccount(credentials);
  }));

  return requests.map((request, index) => {
    const authPath = options.authPaths ? maskEmailAddresses(paths[index]) : undefined;
    if (request.status === 'rejected') {
      if (!options.authPaths) throw request.reason;
      const error = sanitizeSensitiveText(getErrorMessage(request.reason), sensitiveValues);
      return { authPath, data: { error } };
    }
    return prepareResult(request.value, options, sensitiveValues, authPath);
  });
}

function sanitizeJson(value, sensitiveValues) {
  if (typeof value === 'string') return sanitizeSensitiveText(value, sensitiveValues);
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item, sensitiveValues));
  if (!isObject(value)) return value;

  const sanitized = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    // accounts 以帳號識別值為鍵，遮罩後仍要保留每一筆資料。
    const label = sensitiveValues.includes(key) ? '[已隱藏]' : maskEmailAddresses(key);
    let name = label;
    let suffix = 2;
    while (name in sanitized) name = `${label} ${suffix++}`;
    sanitized[name] = sanitizeJson(item, sensitiveValues);
  }
  return sanitized;
}

// 先選好續約時間並遮罩訊息，監看重繪時就不必保留登入憑證。
function prepareResult({ accountId, email, ...data }, options, sensitiveValues, authPath) {
  data.email = getDisplayEmail(email, data.usageRaw, options.showEmail);
  const message = data.usageError
    ? sanitizeSensitiveText(getErrorMessage(data.usageError), sensitiveValues)
    : null;
  const source = authPath ? `${authPath}：` : '';
  const warning = message
    ? `警告：${source}使用額度查詢失敗，仍顯示手動重置額度。${message}`
    : null;

  if (!options.json) {
    const renewalAt = getSubscriptionExpiresAt(data.accountStatus, accountId) ?? data.renewalAtFallback;
    return { authPath, data, warning, renewalAt };
  }

  const output = {
    ...data.rateLimit,
    usage: data.usage,
    usage_raw: data.usageRaw,
    account_status: data.accountStatus,
  };
  if (message) output.usage_error = message;
  const sanitized = sanitizeJson(output, sensitiveValues);
  sanitized.email = data.email;
  if (authPath) sanitized.auth_path = authPath;
  return { authPath, data, warning, json: sanitized };
}

async function runOnce(options) {
  const results = await queryResults(options);
  renderResults(results, options);
  return options.authPaths ? results.map((result) => result.data) : results[0].data;
}

function renderResults(results, options) {
  if (typeof options.beforeWatchRender === 'function') {
    options.beforeWatchRender();
  }

  const json = [];
  let lineWidth = 0;
  for (const { authPath, data, warning, renewalAt, json: row } of results) {
    if (data.error) {
      const message = data.error.endsWith(`：${authPath}`) ? data.error : `${authPath}：${data.error}`;
      const line = paint('red', `錯誤：${message}`);
      console.error(line);
      if (process.stderr.isTTY) trackPrintedLine(options.renderState, line);
      if (options.json) json.push({ auth_path: authPath, error: data.error });
      continue;
    }

    if (options.json) {
      if (warning) console.error(paint('yellow', warning));
      json.push(row);
      continue;
    }

    if (authPath) {
      const label = paint(data.email ? 'dim' : 'bold', `auth.json：${authPath}`);
      if (lineWidth) {
        console.log('');
        if (options.renderState) options.renderState.row += 1;
      }
      console.log(label);
      trackPrintedLine(options.renderState, label);
    }
    lineWidth = Math.max(lineWidth, printAccount(data, renewalAt, warning, options));
  }

  if (options.json) {
    console.log(JSON.stringify(options.authPaths ? json : json[0]));
  } else if (options.watch) {
    printWatchFooter(lineWidth, options);
  }
}

function renderOutput(result, usage, usageRaw, usageError, accountStatus, options) {
  const report = prepareResult({
    rateLimit: result,
    usage,
    usageRaw,
    usageError,
    accountStatus,
    accountId: options.accountId,
    email: normalizeEmail(options.email),
    renewalAtFallback: options.renewalAtFallback ?? null,
  }, options, [options.accessToken, options.accountId]);
  renderResults([report], options);
  return report.data;
}

function printAccount({ rateLimit: result, usage, usageRaw, email }, renewalAt, warning, options) {
  const credits = Array.isArray(result.credits)
    ? result.credits
    : Array.isArray(result.items)
      ? result.items
      : Array.isArray(result.data)
        ? result.data
        : [];

  const displayOptions = {
    timeFormat: options.timeFormat || 'local',
    exactTime: Boolean(options.exactTime),
    renderState: options.renderState || null,
    hyperlinks: options.hyperlinks === undefined
      ? supportsTerminalHyperlinks()
      : Boolean(options.hyperlinks),
    colors: options.colors === undefined ? COLOR : Boolean(options.colors),
  };
  const manualResetLayout = getManualResetLayout(credits, displayOptions);
  const usageCards = getUsageCards(usage);
  const usageLayout = getUsageLayout(usageCards, manualResetLayout.totalWidth);

  printHeader(usageLayout.boxContentWidth, {
    email,
    planType: usageRaw && typeof usageRaw === 'object' ? usageRaw.plan_type : null,
    renewalAt,
    timeFormat: displayOptions.timeFormat,
    renderState: displayOptions.renderState,
  });
  if (warning) {
    console.error(paint('yellow', warning));
    if (process.stderr.isTTY) trackPrintedLine(options.renderState, warning);
  }
  printUsageSection(usage, usageLayout, displayOptions);
  console.log('');
  if (displayOptions.renderState) displayOptions.renderState.row += 1;
  printManualResetSection(credits, manualResetLayout, displayOptions);
  return usageLayout.boxContentWidth + 4;
}

function printWatchFooter(lineWidth, options) {
  console.log('');
  const countdownSeconds = typeof options.getWatchCountdownSeconds === 'function'
    ? options.getWatchCountdownSeconds()
    : null;
  const controlsLine = buildWatchControlsLine(countdownSeconds, lineWidth, true);
  console.log(controlsLine);
  if (options.renderState) options.renderState.row += 1;
  trackPrintedLine(options.renderState, controlsLine);
  if (typeof options.onWatchFooterRendered === 'function') {
    options.onWatchFooterRendered({
      lineWidth: Math.max(lineWidth, textDisplayWidth(controlsLine)),
    });
  }
}

function startWatch(options, dependencies = {}) {
  const output = dependencies.output || process.stdout;
  const input = dependencies.input || process.stdin;
  const signalEmitter = dependencies.signalEmitter || process;
  let lastRenderData = null;
  const refreshFunction = dependencies.refreshFunction || (async (watchOptions) => {
    const results = await queryResults(options);
    renderResults(results, { ...options, ...watchOptions });
    if (!options.json) lastRenderData = results;
  });
  const setIntervalFunction = dependencies.setIntervalFunction || setInterval;
  const clearIntervalFunction = dependencies.clearIntervalFunction || clearInterval;
  const setTimeoutFunction = dependencies.setTimeoutFunction || setTimeout;
  const clearTimeoutFunction = dependencies.clearTimeoutFunction || clearTimeout;
  const nowFunction = dependencies.nowFunction || Date.now;
  const intervalMs = dependencies.intervalMs || WATCH_INTERVAL_MS;
  const resizeDebounceMs = dependencies.resizeDebounceMs === undefined
    ? RESIZE_DEBOUNCE_MS
    : dependencies.resizeDebounceMs;
  let previousSize = getTerminalSize(output);
  let intervalHandle = null;
  let resizeTimeoutHandle = null;
  let activeRefresh = null;
  let refreshPending = false;
  let stopped = false;
  let nextRefreshAt = nowFunction() + intervalMs;
  let footerState = null;
  let countdownIntervalHandle = null;
  let inputWasRaw = false;
  let inputWasFlowing = false;
  let rawModeChanged = false;
  let inputFlowingChanged = false;
  let mouseTrackingEnabled = false;
  let mouseInputBuffer = '';
  let exactTimeMode = Boolean(options.exactTime);
  const renderState = {
    row: 0,
    zones: [],
  };

  const getCountdownSeconds = () => getWatchCountdownSeconds(nextRefreshAt, nowFunction());

  const createPrepareScreen = () => {
    let screenPrepared = false;
    return () => {
      if (!screenPrepared) {
        if (!options.json) clearTerminal(output);
        renderState.row = 0;
        renderState.zones.length = 0;
        screenPrepared = true;
      }
    };
  };

  const renderCountdown = () => {
    if (stopped || activeRefresh || !footerState || !output || typeof output.write !== 'function') {
      return;
    }

    const line = buildWatchControlsLine(getCountdownSeconds(), footerState.lineWidth, true);
    output.write(`\x1b7\x1b[1A\x1b[2K${line}\x1b8`);
  };

  const refresh = () => {
    if (stopped) {
      return Promise.resolve();
    }

    if (activeRefresh) {
      refreshPending = true;
      return activeRefresh;
    }

    activeRefresh = (async () => {
      do {
        refreshPending = false;
        headerState = null;
        const prepareScreen = createPrepareScreen();

        try {
          await refreshFunction({
            beforeWatchRender: prepareScreen,
            getWatchCountdownSeconds: getCountdownSeconds,
            onWatchFooterRendered: (state) => {
              footerState = state;
            },
            exactTime: exactTimeMode,
            renderState,
          });
        } catch (error) {
          prepareScreen();
          console.error(paint('red', `錯誤：刷新失敗：${getErrorMessage(error)}`));
        }
      } while (refreshPending && !stopped);
    })().finally(() => {
      activeRefresh = null;
    });

    return activeRefresh;
  };

  const rerenderFromCache = () => {
    if (stopped || !lastRenderData) {
      return Promise.resolve();
    }

    if (activeRefresh) {
      refreshPending = true;
      return activeRefresh;
    }

    activeRefresh = (async () => {
      do {
        refreshPending = false;
        const prepareScreen = createPrepareScreen();

        try {
          renderResults(lastRenderData, {
            ...options,
            beforeWatchRender: prepareScreen,
            getWatchCountdownSeconds: getCountdownSeconds,
            onWatchFooterRendered: (state) => {
              footerState = state;
            },
            exactTime: exactTimeMode,
            renderState,
          });
        } catch (error) {
          prepareScreen();
          console.error(paint('red', `錯誤：重新繪製失敗：${getErrorMessage(error)}`));
        }
      } while (refreshPending && !stopped);
    })().finally(() => {
      activeRefresh = null;
    });

    return activeRefresh;
  };

  const handleMouseEvent = (event) => {
    if (!event.press || event.button !== 0) {
      return;
    }

    // 多個帳號可能超過視窗高度，最後一行換行後游標也會占一列。
    const { rows } = getTerminalSize(output);
    const scrolled = rows ? Math.max(0, renderState.row + 1 - rows) : 0;
    const hit = renderState.zones.some((zone) =>
      zone.row === event.row + scrolled && event.col >= zone.colStart && event.col <= zone.colEnd
    );
    if (!hit) {
      return;
    }

    exactTimeMode = !exactTimeMode;
    if (lastRenderData) {
      void rerenderFromCache();
    } else {
      void refresh();
    }
  };

  const handleResize = () => {
    const currentSize = getTerminalSize(output);
    if (!terminalSizeChanged(previousSize, currentSize)) {
      return;
    }

    previousSize = currentSize;
    headerState = null;
    if (resizeTimeoutHandle !== null) {
      clearTimeoutFunction(resizeTimeoutHandle);
    }
    resizeTimeoutHandle = setTimeoutFunction(() => {
      resizeTimeoutHandle = null;
      void refresh();
    }, resizeDebounceMs);
  };

  const startAutoRefreshTimer = () => {
    intervalHandle = setIntervalFunction(() => {
      nextRefreshAt = nowFunction() + intervalMs;
      void refresh();
    }, intervalMs);
  };

  const resetAutoRefreshTimer = () => {
    nextRefreshAt = nowFunction() + intervalMs;
    if (intervalHandle !== null) {
      clearIntervalFunction(intervalHandle);
    }
    startAutoRefreshTimer();
  };

  const stop = () => {
    if (stopped) {
      return;
    }

    stopped = true;
    if (intervalHandle !== null) {
      clearIntervalFunction(intervalHandle);
    }
    if (countdownIntervalHandle !== null) {
      clearIntervalFunction(countdownIntervalHandle);
    }
    if (resizeTimeoutHandle !== null) {
      clearTimeoutFunction(resizeTimeoutHandle);
    }
    if (mouseTrackingEnabled && output && typeof output.write === 'function') {
      output.write('\x1b[?1000l');
    }
    if (output && typeof output.removeListener === 'function') {
      output.removeListener('resize', handleResize);
    }
    if (signalEmitter && typeof signalEmitter.removeListener === 'function') {
      signalEmitter.removeListener('SIGINT', handleSignal);
      signalEmitter.removeListener('SIGTERM', handleSignal);
    }
    if (input && typeof input.removeListener === 'function') {
      input.removeListener('data', handleInput);
    }
    if (rawModeChanged && input && typeof input.setRawMode === 'function') {
      input.setRawMode(inputWasRaw);
    }
    if (inputFlowingChanged && input && typeof input.pause === 'function') {
      input.pause();
    }
  };

  const handleSignal = () => {
    stop();
    if (!options.json && output && typeof output.write === 'function') {
      output.write('\n');
    }
  };

  const handleInput = (chunk) => {
    mouseInputBuffer += String(chunk);
    if (mouseInputBuffer.length > MOUSE_INPUT_BUFFER_LIMIT) {
      mouseInputBuffer = mouseInputBuffer.slice(-MOUSE_INPUT_BUFFER_LIMIT);
    }

    const { events, rest } = extractMouseEvents(mouseInputBuffer);
    mouseInputBuffer = rest;
    events.forEach(handleMouseEvent);

    if (rest.includes('\u0003') || rest.includes('q')) {
      handleSignal();
      return;
    }

    if (rest.includes(' ')) {
      resetAutoRefreshTimer();
      void refresh();
    }
  };

  if (output && typeof output.on === 'function') {
    output.on('resize', handleResize);
  }
  if (signalEmitter && typeof signalEmitter.once === 'function') {
    signalEmitter.once('SIGINT', handleSignal);
    signalEmitter.once('SIGTERM', handleSignal);
  }
  if (input && input.isTTY && typeof input.on === 'function') {
    inputWasRaw = Boolean(input.isRaw);
    inputWasFlowing = input.readableFlowing === true;
    if (typeof input.setRawMode === 'function' && !inputWasRaw) {
      input.setRawMode(true);
      rawModeChanged = true;
    }
    if (!options.json && output && typeof output.write === 'function') {
      output.write('\x1b[?1000h');
      mouseTrackingEnabled = true;
    }
    input.on('data', handleInput);
    if (!inputWasFlowing && typeof input.resume === 'function') {
      input.resume();
      inputFlowingChanged = true;
    }
  }

  startAutoRefreshTimer();
  if (!options.json && output && output.isTTY) {
    countdownIntervalHandle = setIntervalFunction(renderCountdown, 1_000);
  }

  return {
    ready: refresh(),
    refresh,
    stop,
  };
}

async function main() {
  const options = getCliOptions(process.argv.slice(2));
  if (options.reset) {
    await runReset(options);
    return;
  }

  if (options.watch) {
    const watcher = startWatch(options);
    await watcher.ready;
    return;
  }

  const results = await runOnce(options);
  if (options.authPaths && results.some((result) => result.error)) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(paint('red', `錯誤：${getErrorMessage(error)}`));
    process.exitCode = 1;
  });
}

module.exports = {
  APP_VERSION,
  GPT_RESERVE_HELP_URL,
  buildApiHeaders,
  buildRoundedBoxLines,
  compareUsageDecrease,
  confirmResetUsage,
  createRedeemRequestId,
  extractMouseEvents,
  formatCompactDurationFromSeconds,
  formatDateTime,
  formatUsageCardTitle,
  formatUsageReset,
  getAvailableResetCount,
  getCliOptions,
  getWatchCountdownSeconds,
  getCurrentTerminalWidth,
  getManualResetLayout,
  getTerminalSize,
  getUsageCards,
  getUsageLayout,
  main,
  normalizeAdditionalRateLimitName,
  normalizeAdditionalRateLimits,
  normalizeUsageResponse,
  normalizeUsageWindow,
  normalizeResetOutcome,
  printUsage,
  printVersion,
  renderOutput,
  requestJson,
  requestJsonRequest,
  requestAccountStatus,
  requestConsumeReset,
  requestRateLimit,
  requestUsage,
  runOnce,
  runReset,
  sanitizeSensitiveText,
  startWatch,
  supportsTerminalHyperlinks,
  terminalSizeChanged,
  textDisplayWidth,
};
