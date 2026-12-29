<p align="center">
  <img src="assets/nitinol.svg" alt="" width="68">
</p>
<h1 align="center">Nitinol</h1>
<p align="center">Заметки, задачи и календарь. Локально.</p>
<p align="center">
  <a href="https://nitinol.app/#download"><strong>Скачать с сайта</strong></a> ·
  <a href="https://github.com/vladisaykin/nitinol-releases/releases/latest">GitHub Releases</a> ·
  <a href="https://nitinol.app/changelog.html">Что нового</a> ·
  <a href="https://nitinol.app/faq.html">Вопросы и ответы</a> ·
  <a href="docs/VAULT-FORMAT.md">Формат экспорта</a>
</p>

**Исходный код приложения закрыт.** Здесь публикуются установщики Nitinol, документация и исходный код [отдельной утилиты для проверки экспорта](scripts/validate-vault.mjs).

![В заметке можно сравнить варианты в таблице и перейти к связанным задачам](assets/note.webp)

<!-- nitinol:download -->

## Скачать Nitinol

Выберите свою систему на [nitinol.app](https://nitinol.app/#download) или откройте раздел **Assets** в [последнем выпуске на GitHub](https://github.com/vladisaykin/nitinol-releases/releases/latest).

| Система | Какой файл выбрать |
| --- | --- |
| Windows 10 или 11, x64 | `Nitinol-Setup-….exe` |
| macOS 12 и новее, Apple Silicon | `Nitinol-…-arm64.dmg` |
| Debian 12+ и Ubuntu 23.04+, x64 с glibc 2.36 и новее | `nitinol_…_amd64.deb` |
| Другие дистрибутивы Linux, x64 с glibc 2.36 и новее | `Nitinol-….AppImage` |

<!-- /nitinol:download -->

Архивы **Source code** на GitHub содержат только файлы этого репозитория. Чтобы установить приложение, выберите один из четырёх файлов выше.

<details>
<summary>Как проверить скачанный файл</summary>

Сравните SHA-256 с суммой для той же версии и системы на [странице загрузки](https://nitinol.app/#download) или в [истории версий](https://nitinol.app/changelog.html). Установщик Windows не подписан сертификатом издателя. Если суммы различаются, не запускайте файл.

Выполните команду в папке загрузки, подставив имя своего файла.

| Система | Команда |
| --- | --- |
| PowerShell | `Get-FileHash -Algorithm SHA256 "имя-файла.exe"` |
| macOS | `shasum -a 256 "имя-файла.dmg"` |
| Linux | `sha256sum "имя-файла.deb"` |

</details>

<!-- nitinol:features -->

<!-- /nitinol:features -->

## От заметки к задаче

Откройте заметку, добавьте срок и вынесите её на доску. Чтобы увидеть задачи по датам, переключитесь на календарь.

![Доска с задачами из нескольких проектов, сроками и чек-листами](assets/board.webp)

## Как забрать свои записи

- Для чтения в другом редакторе выберите «Экспортировать всё в Markdown» в палитре команд. Заблокированные страницы при таком экспорте пропускаются.
- Для переноса в Nitinol откройте «Настройки → Данные → Все данные → Экспортировать». Внутри ZIP можно прочитать записи в JSON и открыть файлы вложений.

**Храните ZIP в защищённом месте.** В ручном экспорте есть открытый текст заблокированных страниц и их вложения. Не прикладывайте архив к публичному обращению.

[Устройство ZIP и проверка без Nitinol](docs/VAULT-FORMAT.md) · [Что попадает в экспорт](https://nitinol.app/faq.html#export) · [Приватность](https://nitinol.app/privacy.html)

## Обратная связь

Загляните в [известные проблемы](https://nitinol.app/known-issues.html). Если вашей ошибки там нет или вы хотите предложить улучшение, [создайте обращение](https://github.com/vladisaykin/nitinol-releases/issues/new/choose). Укажите версию Nitinol, систему и шаги на вымышленных данных.

Если сообщение содержит личные сведения или касается безопасности, напишите на [hi@nitinol.app](mailto:hi@nitinol.app). Не отправляйте пароли, ключи и фразы восстановления.

## Лицензия

[Лицензия MIT](LICENSE-VALIDATOR.md) распространяется только на [исходный код валидатора](scripts/validate-vault.mjs), [схему JSON](docs/manifest.schema.json) и [описание формата](docs/VAULT-FORMAT.md). Она не распространяется на приложение Nitinol, установщики, логотип, снимки экрана и остальные материалы репозитория.

[Условия использования приложения](https://nitinol.app/terms.html) · [Статус проекта](https://nitinol.app/status.html)
