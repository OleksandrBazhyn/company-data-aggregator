import { ApiError } from './api.js';

export const SESSION_ENDED = 'Сесію завершено. Увійдіть знову.';

export const ACCESS_DENIED =
  'Цей акаунт не має доступу. Увійдіть з акаунтом своєї організації або зверніться до адміністратора.';

export const SIGN_OUT_FAILED =
  'Не вдалося вийти: сесія ще відкрита. Спробуйте ще раз.';

function tooMany({ retryAfterSec }: ApiError): string {
  const when = retryAfterSec ? `через ${retryAfterSec} с` : 'трохи пізніше';
  return `Забагато спроб. Повторіть ${when}.`;
}

const TIMED_OUT = 'Сервер не відповів вчасно. Спробуйте ще раз.';

export function signInFailure(error: Error): string {
  if (error.name === 'TimeoutError') return TIMED_OUT;
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return 'Google не підтвердив вхід. Спробуйте ще раз.';
    }
    if (error.status === 403) return ACCESS_DENIED;
    if (error.status === 429) return tooMany(error);
    if (error.status === 503) {
      return 'Вхід тимчасово недоступний. Спробуйте пізніше.';
    }
  }
  return 'Не вдалося увійти. Перевірте з’єднання й спробуйте ще раз.';
}

export const INVALID_CODE = 'Код компанії — це 8 або 10 цифр.';

export function searchFailure(error: Error): string {
  if (error instanceof ApiError) {
    if (error.status === 400) return INVALID_CODE;
    if (error.status === 404) return 'Компанію з таким кодом не знайдено.';
    if (error.status === 502) {
      return 'Жодне джерело не змогло відповісти. Це не означає, що компанії немає. Спробуйте пізніше.';
    }
    if (error.status === 429 || error.status === 503) {
      return requestFailure(error);
    }
  }
  if (error.name === 'TimeoutError') return TIMED_OUT;
  return 'Не вдалося отримати дані. Перевірте з’єднання й спробуйте ще раз.';
}

const SOURCE_FAILURE: Record<string, string> = {
  timeout: 'джерело не відповіло вчасно',
  network: 'немає зв’язку з джерелом',
  http: 'джерело повернуло помилку',
  parse: 'відповідь джерела не вдалося прочитати',
  auth: 'джерело не пустило сервіс',
};

/** Why a source gave nothing, or nothing new. */
export function sourceReason(error?: string, errorClass?: string): string {
  const reason = (error && SOURCE_FAILURE[error]) || 'джерело не відповіло';
  const sentence = reason[0]!.toUpperCase() + reason.slice(1);
  return errorClass === 'our_fault'
    ? `${sentence}; потрібна увага адміністратора`
    : sentence;
}

export function requestFailure(error: Error): string {
  if (error.name === 'TimeoutError') return TIMED_OUT;
  if (error instanceof ApiError) {
    if (error.status === 429) return tooMany(error);
    if (error.status === 503) {
      return 'Сервіс тимчасово недоступний. Спробуйте пізніше.';
    }
  }
  return 'Не вдалося отримати дані. Перевірте з’єднання й оновіть сторінку.';
}

export function restoreFailure(error: Error): string {
  return `Не вдалося відновити сесію. ${requestFailure(error)}`;
}
