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

На странице [GitHub Releases](https://github.com/dima-bzz/amneziawg-manager/releases)
доступны универсальный DMG для macOS (Intel и Apple Silicon) и пакеты DEB, RPM
и AppImage для Linux x64 и ARM64.

| Платформа | Минимальная версия | Архитектура | Пакеты |
| --- | --- | --- | --- |
| macOS | 11 Big Sur с системным WebKit уровня Safari 16 или новее | Intel и Apple Silicon | `.dmg` |
| Ubuntu | 22.04 LTS | x64 (`x86_64`, `amd64`) и ARM64 (`aarch64`, `arm64`) | `.deb`, `.AppImage` |
| Другие дистрибутивы Linux | Зависит от системных библиотек | x64 и ARM64 | `.deb`, `.rpm` или `.AppImage` в зависимости от дистрибутива |

- **macOS:** установите обновления системы, включая Safari, через «Обновление ПО».
  Минимальная версия указана по требованиям WebKit; запуск на ней не проверялся.
  Сборки подписаны ad hoc, без подписи Apple Developer ID и нотариализации.
- **Linux:** пакеты собираются на Ubuntu 22.04 LTS. Нужен OpenSSH-клиент
  (`/usr/bin/ssh`), для DEB и RPM — системный WebKitGTK 4.1. Для запуска AppImage
  может понадобиться FUSE 2 (`libfuse2` на Ubuntu 22.04).

## Возможности

- сохранение и удаление профилей серверов, автоподключение к единственному профилю или профилю по умолчанию;
- подключение по пути к SSH-ключу или ключу, вставленному в приложение;
- переиспользование SSH-сеанса для того же пользователя, адреса, порта и ключа;
- список клиентов, адреса, активность и срок действия;
- добавление одного или нескольких клиентов;
- переименование клиента без смены ключей, IP-адреса и срока действия;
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
- отображение адресов входа и выхода VPN из проверки сервера;
- перезапуск сервиса и восстановление модуля AmneziaWG.

## Архитектура

```text
AmneziaWG Manager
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
- рабочая папка по умолчанию — `/root/awg`; для установки с `--conf-dir` укажите её в поле «Рабочая папка» профиля;
- если поле «Путь к скрипту» пустое, менеджер запускает `manage_amneziawg.sh` из рабочей папки;
- вход под `root` либо пользователь с passwordless `sudo` для нужных операций.

### Разработка

- Node.js 24 и pnpm 10;
- Rust stable;
- OpenSSH;
- на macOS — Xcode Command Line Tools или Xcode;
- для сборки на Ubuntu 22.04 — `build-essential`, `libwebkit2gtk-4.1-dev`,
  `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`,
  `libfuse2`, `patchelf`, `xdg-utils` и `file`.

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

## Подключение

1. Укажите IP/hostname, SSH-порт и пользователя.
2. Укажите абсолютный путь к приватному ключу либо вставьте ключ целиком.
3. При необходимости измените путь к `manage_amneziawg.sh`.
4. Нажмите **Подключиться**.
5. Профиль с путём к ключу сохраняется после успешного подключения. Его также
   можно сохранить заранее кнопкой **Сохранить профиль**.

Если сохранён один профиль с путём к SSH-ключу, приложение подключится к нему
при запуске, даже если он не выбран по умолчанию. Если профилей несколько,
автоподключение работает только для профиля по умолчанию.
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
- часть возможностей зависит от версии скрипта; см. [релизы `amneziawg-installer`](https://github.com/bivlked/amneziawg-installer/releases);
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

[GitHub Releases](https://github.com/dima-bzz/amneziawg-manager/releases) provides
a universal macOS DMG (Intel and Apple Silicon) and DEB, RPM, and AppImage packages
for both Linux x64 and Linux ARM64.

| Platform | Minimum version | Architecture | Packages |
| --- | --- | --- | --- |
| macOS | 11 Big Sur with Safari 16-era system WebKit or newer | Intel and Apple Silicon | `.dmg` |
| Ubuntu | 22.04 LTS | x64 (`x86_64`, `amd64`) and ARM64 (`aarch64`, `arm64`) | `.deb`, `.AppImage` |
| Other Linux distributions | Depends on system libraries | x64 and ARM64 | `.deb`, `.rpm`, or `.AppImage`, depending on the distribution |

- **macOS:** install system updates, including Safari, through Software Update.
  The minimum version is based on WebKit requirements; running the app on that
  version has not been tested. Builds are ad-hoc signed and are not notarized.
- **Linux:** packages are built on Ubuntu 22.04 LTS. OpenSSH (`/usr/bin/ssh`) is
  required, and DEB and RPM packages require system WebKitGTK 4.1. Running the
  AppImage may require FUSE 2 (`libfuse2` on Ubuntu 22.04).

Windows is not supported.

On launch, the app automatically connects to the only saved profile with an SSH
key file, even if it is not set as the default. If several profiles are saved, only
the default profile is used for automatic connection. If the connection fails, the connection
window shows the error. Pasted private keys are never saved in profiles. Changes to
connection settings take effect after a successful connection. Client deletion prompts
show the active server and the affected clients.

The app manages clients, traffic statistics, backups, and server diagnostics.
It can rename clients without changing their keys, IP address, or expiry, and
display VPN entry and exit addresses from the server check. Some features depend
on the management script version; see the
[`amneziawg-installer` releases](https://github.com/bivlked/amneziawg-installer/releases).
A compatible script with JSON output for `list` and `stats` is required.
The default work directory is `/root/awg`. For an installation using `--conf-dir`,
set the work directory in its connection profile. Leave the script path empty to
run `manage_amneziawg.sh` from that directory.

Each SSH command has a 120-second timeout. If a change has an unknown outcome,
refresh the server state and verify that the previous command has finished before
retrying. Failed client or traffic refreshes mark the data as stale, and actions
on stale client rows are disabled. The client list is reloaded after a backup restore.

To build from source, use Node.js 24, pnpm 10, and stable Rust. See
[the requirements above](#требования) for platform-specific dependencies.
