# AmneziaWG Manager

Нативный графический клиент для управления сервером
[amneziawg-installer](https://github.com/bivlked/amneziawg-installer) с macOS и Linux.

Приложение подключается к серверу по SSH и вызывает штатный
`manage_amneziawg.sh`. Оно не переносит VPN-логику в GUI, не устанавливает на
сервер веб-панель, Docker, базу данных или дополнительный демон.

> [!IMPORTANT]
> Это независимый неофициальный проект. Он не связан с Amnezia VPN и автором
> `amneziawg-installer`.

![Главный экран AmneziaWG Manager](docs/images/amneziawg-manager-overview.png)

## Установка

Пакеты публикуются на странице [GitHub Releases](https://github.com/dima-bzz/amneziawg-manager/releases).

| Платформа | Архитектура | Пакеты |
| --- | --- | --- |
| macOS | Intel и Apple Silicon | `.dmg` |
| Linux | x64 (`x86_64`, `amd64`) | `.deb`, `.rpm`, `.AppImage` |
| Linux | ARM64 (`aarch64`, `arm64`) | `.deb`, `.rpm`, `.AppImage` |

На Linux нужен OpenSSH-клиент (`/usr/bin/ssh`). Сборки macOS подписаны ad hoc,
без подписи Apple Developer ID и нотариализации.

## Возможности

- сохранение и удаление профилей серверов, автоподключение к единственному профилю или профилю по умолчанию;
- подключение по пути к SSH-ключу или ключу, вставленному в приложение;
- переиспользование SSH-сеанса для того же пользователя, адреса, порта и ключа;
- список клиентов, адреса, активность и срок действия;
- добавление одного или нескольких клиентов;
- временные клиенты: `1h`, `12h`, `1d`, `7d`, `30d`, `4w`;
- установка, продление и снятие срока действия существующих клиентов;
- опциональный PresharedKey;
- пакетное удаление и перегенерация выбранных клиентов;
- перегенерация `.conf`, QR и `vpn://` всех существующих клиентов;
- изменение `DNS`, `Endpoint`, `AllowedIPs`, `PersistentKeepalive`;
- таблица статистики трафика из `stats --json`;
- просмотр, копирование и сохранение `.conf`, QR и `vpn://`;
- создание, скачивание, восстановление и удаление бэкапов;
- настройка UDP-порта, отдельного IPv4-адреса выхода и запрета доступа к российским IPv4-сетям;
- проверка сервера, диагностика и вывод команд;
- перезапуск сервиса и восстановление модуля AmneziaWG.

## Архитектура

```text
AmneziaWG Manager на macOS или Linux
        │
        │ SSH по ключу
        ▼
     Сервер
        │
        └── /root/awg/manage_amneziawg.sh <команда>
```

VPN управляется через разрешённый список команд `manage_amneziawg.sh`. Для
чтения клиентских файлов, а также просмотра, скачивания и удаления бэкапов
приложение выполняет отдельные SSH-команды. Аргументы проверяются в Rust до запуска SSH.

## Требования

### Сервер

- сервер с установленным `amneziawg-installer`;
- доступ по SSH-ключу;
- по умолчанию скрипт ожидается в `/root/awg/manage_amneziawg.sh`;
- вход под `root` либо пользователь с passwordless `sudo` для нужных операций.

### Разработка

- Node.js 24 и pnpm 10;
- Rust stable;
- OpenSSH;
- на macOS — Xcode Command Line Tools или Xcode;
- на Linux — системные зависимости из шага `Install Linux dependencies` в
  [`.github/workflows/build.yml`](.github/workflows/build.yml) (CI использует Ubuntu 22.04).

## Запуск из исходников

```bash
git clone https://github.com/dima-bzz/amneziawg-manager.git
cd amneziawg-manager
pnpm install
pnpm tauri dev
```

Локальная сборка `.app` на macOS:

```bash
pnpm tauri build --bundles app
```

Локальная сборка пакетов на Linux для архитектуры текущей системы:

```bash
pnpm tauri build --bundles deb,rpm,appimage
```

Релиз собирается вручную через GitHub Actions → **Build Desktop** → **Run workflow**.
Версия приложения берётся из поля `version` в [`src-tauri/tauri.conf.json`](src-tauri/tauri.conf.json).
Заголовок релиза — версия без `v`, например `1.0.0`; тег — `v1.0.0`. Описание
начинается со строки `AmneziaWG Manager 1.0.0`. Установщик macOS называется
`AmneziaWG.Manager_1.0.0_universal.dmg`. В релиз также добавляется `SHA256SUMS.txt`.

## Подключение

1. Укажите IP/hostname, SSH-порт и пользователя.
2. Укажите абсолютный путь к приватному ключу либо вставьте ключ целиком.
3. При необходимости измените путь к `manage_amneziawg.sh`.
4. Нажмите **Подключиться**.
5. Профиль с путём к ключу сохраняется после успешного подключения. Его также
   можно сохранить заранее кнопкой **Сохранить профиль**.

Если сохранён один профиль с путём к SSH-ключу, приложение подключится к нему
при запуске даже без звезды. Если профилей несколько, автоподключение работает
только для профиля, отмеченного звездой рядом с заголовком окна подключения.
Если автоматически подключиться не удалось, откроется окно с причиной ошибки.
Изменения в форме вступают в силу после успешного подключения. Подтверждение
удаления клиентов показывает сервер и список клиентов, к которым будет применена команда.

Вставленный приватный ключ не сохраняется в профиле. Для запуска SSH он временно
записывается с правами `0600` и удаляется после команды. Первый host key
принимается по модели TOFU (`StrictHostKeyChecking=accept-new`), последующие
подключения проверяются через стандартный `known_hosts`.

## Если сервер не ответил

Для одной SSH-команды действует таймаут **120 секунд**; переключаться между
страницами можно и во время ожидания. Если результат изменяющей команды неизвестен,
приложение блокирует изменения на этом сервере. Перед повтором перечитайте
состояние сервера и убедитесь, что предыдущая команда завершилась.

Если обновить список клиентов или статистику не удалось, приложение отмечает их
как неактуальные. Действия со строками устаревшего списка клиентов недоступны.
После восстановления бэкапа приложение заново загружает список клиентов.

## Проверки

```bash
pnpm build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo check --manifest-path src-tauri/Cargo.toml
```

## Ограничения

- приложение ожидает совместимый `manage_amneziawg.sh` с JSON для `list` и `stats`;
- часть возможностей зависит от версии скрипта;
- Windows не поддерживается.

## Безопасность

Не публикуйте приватные ключи, клиентские конфиги, QR-коды и серверные бэкапы.
Инструкции по ответственному сообщению об уязвимостях находятся в
[SECURITY.md](SECURITY.md).

## Лицензия

[MIT](LICENSE)

---

## English

AmneziaWG Manager is an unofficial native macOS and Linux GUI for managing servers
installed with `amneziawg-installer`. It connects over SSH and delegates VPN
operations to the server's existing `manage_amneziawg.sh`; no web panel, agent,
database, Docker container, or additional open port is required.

The current workflow publishes a universal macOS DMG (Intel and Apple Silicon)
and DEB, RPM, and AppImage packages for both Linux x64 and Linux ARM64 to
[GitHub Releases](https://github.com/dima-bzz/amneziawg-manager/releases).
Linux requires OpenSSH (`/usr/bin/ssh`). macOS builds are
ad-hoc signed and are not notarized. Windows is not supported.

On launch, the app automatically connects to the only saved profile with an SSH
key file, even if it is not starred. If several profiles are saved, only the starred
default is used for automatic connection. If the connection fails, the connection
window shows the error. Pasted private keys are never saved in profiles. Changes to
connection settings take effect after a successful connection. Client deletion prompts
show the active server and the affected clients.

The app manages clients, traffic statistics, backups, and server diagnostics.
Some features depend on the management script version. A compatible script with
JSON output for `list` and `stats` is required.

Each SSH command has a 120-second timeout. If a change has an unknown outcome,
refresh the server state and verify that the previous command has finished before
retrying. Failed client or traffic refreshes mark the data as stale, and actions
on stale client rows are disabled. The client list is reloaded after a backup restore.

To build from source, use Node.js 24, pnpm 10, and stable Rust. See the
[build workflow](.github/workflows/build.yml) for Linux system dependencies.
Run the **Build Desktop** workflow manually to publish a release. The application
version comes from [`src-tauri/tauri.conf.json`](src-tauri/tauri.conf.json).
The release title uses the version without `v` (for example, `1.0.0`), and the tag
is `v1.0.0`. The release notes begin with `AmneziaWG Manager 1.0.0`.
The macOS installer is
`AmneziaWG.Manager_1.0.0_universal.dmg`.
