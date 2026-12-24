# Контракт вебхука сповіщень

Сервіс робить `POST` на `ALERT_WEBHOOK_URL`. Отримувач (бот, n8n) — поза цим репозиторієм.

## Запит

```
POST <ALERT_WEBHOOK_URL>
Content-Type: application/json
X-Event-Id: 6f0c…            # однаковий при повторах — відсіюй дублі за ним
X-Timestamp: 1797840000      # секунди
X-Signature: sha256=<hex>    # HMAC-SHA256("<timestamp>.<тіло>", ALERT_WEBHOOK_SECRET)
```

```json
{
  "id": "6f0c…",
  "type": "source.down",
  "severity": "critical",
  "source": "certificates",
  "occurredAt": "2026-12-21T10:15:00Z",
  "message": "certificates: 5 failures in a row (timeout)",
  "details": { "reason": "timeout", "failures": 5, "lastSuccessAt": "2026-12-21T09:58:11Z" }
}
```

## Події

| `type` | `severity` | Коли |
|---|---|---|
| `source.down` | critical | breaker відкрився |
| `source.degraded` | warning | неповні чи підозрілі відповіді, провалена перевірка вмісту |
| `source.auth_failed` | critical | джерело відхилило ключ, вхід чи доступ з нашої адреси — потрібна людина |
| `source.recovered` | info | повернення в `healthy`; у `details.downtimeSec` |
| `service.started` | info | сервіс запустився (несподіваний рестарт помітно) |

## Гарантії

- Доставка «щонайменше раз»: будь-яка відповідь не 2xx чи тайм-аут 5 с → повтор із паузою, що росте; подію, старшу за добу, сервіс відкидає. У `service.started` поле `source` — `null`.
- Одна подія на перехід стану; повторне нагадування про `down` — не частіше ніж раз на `ALERT_REMINDER_MIN` (60). Пороги переходів — D-13.
- У тілі немає кодів компаній, персональних даних і секретів.

## Що отримувач має перевірити

Підпис (порівняння за сталий час), вік `X-Timestamp` (≤ 5 хв), повтор `X-Event-Id`.

## Heartbeat

Сервіс, що впав, нічого не надішле. Тому раз на хвилину він робить `GET` на `HEARTBEAT_URL`, але **лише коли остання операція з БД вдала й відправник outbox живий**; тривогу піднімає зовнішній монітор, коли виклики припинилися.
