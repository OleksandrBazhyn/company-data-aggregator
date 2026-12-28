# Публічне демо: Render і Neon

Два безкоштовні сервіси Render з `render.yaml` і окрема база Neon. Дані — лише моки (D-51). Потрібен злитий AUTH-3b.

## Кроки

1. **Neon** (<https://neon.com>): новий проєкт, регіон Frankfurt. Скопіювати рядок підключення **прямий**, без `-pooler` в адресі: ним ідуть і міграції. Окрема база лише для демо.
2. **Render** (<https://render.com>): New → Blueprint → цей репозиторій. На запит `DATABASE_URL` вставити рядок із кроку 1. `JWT_SECRET` і `METRICS_TOKEN` Render створює сам.
3. Якщо Render дав api іншу адресу, ніж `https://company-aggregator-demo-api.onrender.com` (назва зайнята), виправити `destination` у `render.yaml`.

## Перевірка

Замінити адреси, якщо інші:

```sh
curl -i https://company-aggregator-demo-api.onrender.com/health/ready
curl -i https://company-aggregator-demo.onrender.com/api/auth/methods
curl -i -X POST -H 'X-Requested-With: web' https://company-aggregator-demo.onrender.com/api/auth/demo
```

Остання команда має дати 200 і `Set-Cookie`.

Далі з телефону через мобільний інтернет:

- `…-demo-api.onrender.com/docs` відкривається (документацію відкривати лише на адресі api: «Try it out» на `/api/docs` сайту не працює);
- `…-demo.onrender.com` → «Увійти в демо без реєстрації» → пошук `00000000`;
- перезавантажити сторінку: сесія лишається (cookie проходить через rewrite);
- «Масовий пошук» з кількома кодами.

Якщо вхід чи cookie не працюють через статичний сайт, це переспрямування `/api/*`: документація Render не каже, що саме воно пересилає.

## Обмеження

- Без запитів 15 хв api засинає, перший запит після цього чекає близько хвилини (<https://render.com/docs/free>).
- Ліміти запитів рахуються за адресою, яку бачить api (`TRUST_PROXY=1`). Якщо «Забагато спроб» з'являється у різних відвідувачів одразу, перед api більше одного проксі: `TRUST_PROXY` збільшити на 1 у `render.yaml`. Завелике значення гірше за мале: відвідувач зможе підставити собі будь-яку адресу.
- Базу можна заповнити демо-пошуками (D-51); тоді її очищають або створюють заново.
