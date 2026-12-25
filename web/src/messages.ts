import { ApiError } from './api.js';

export const SESSION_ENDED = 'Сесію завершено. Увійдіть знову.';

export const ACCESS_DENIED =
  'Цей акаунт не має доступу. Увійдіть з акаунтом своєї організації або зверніться до адміністратора.';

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
