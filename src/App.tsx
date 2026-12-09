import { type ButtonHTMLAttributes, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type SubmitEvent, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import "./App.css";

type Profile = { host: string; port: number; user: string; identityFile: string; privateKey: string; useSudo: boolean; scriptPath: string; workDir?: string };
type ClientStatus = { status?: string; status_code?: string };
type ClientExpiry = { expires_at?: number | null; expires_at_error?: string | null; expiry_display?: string };
type Client = ClientStatus & ClientExpiry & { name: string; ip?: string; client_ipv6?: string; clientIpv6?: string; dir?: string | null };
type ExpiryAction = "set" | "extend" | "clear";
type ExpiryEditor = { client: string; current: ClientExpiry; action: ExpiryAction; duration: string };
type ClientOperationResult = { name: string; status: string };
type BlockRuHealth = { enabled: boolean; in_force: boolean | null; networks: number | null; leftover?: boolean | null; unverified?: string | null };
type BlockRuReport = BlockRuHealth & { command: "block-ru"; active: boolean | null; rule: boolean | null; rule_first: boolean | null; changed: boolean };
type NetworkReport = BlockRuReport
  | { command: "port"; old: number; new: number; changed: boolean; init_synced: boolean | null; regenerated: number | null; failed: number | null }
  | { command: "exit-ip"; exit_ip: string; changed: boolean };
type NetworkChange = { action: "port"; listenPort: number } | { action: "exit-ip"; exitIp: string } | { action: "block-ru"; blockRuAction: "on" | "off" };
type NetworkStatus = { port: number | null; portError: string | null; endpoint?: string | null; exitIp: string | null; exitIpOnInterface: boolean | null; block: BlockRuReport | null; blockError: string | null; output: string };
type ManageReport = {
  ok: boolean;
  error: string | null;
  results: ClientOperationResult[];
  applied: boolean | null;
  rolled_back: boolean | null;
  rollback_complete: boolean | null;
  expires_at: number | null;
  expires_at_error: string | null;
  network: NetworkReport | null;
  rename?: { old: string; new: string };
};
type Result = { success: boolean; exitCode: number; stdout: string; stderr: string; displayCommand: string; report: ManageReport | null; health: ServerHealth | null };
type ServerVersions = { script_version: string; common_version: string | null };
type LibraryRelease = { version: string; url: string };
type ServerHealth = {
  service: { unit: string; active: boolean };
  interface: { name: string; present: boolean; mtu: number | null; addresses: string[] };
  port: { number: number; listening: boolean; source: string | null; init_mismatch: boolean | null };
  module: { loaded: boolean; version: string | null };
  clients: { total: number };
  firewall: { ufw_active: boolean; port_allowed: boolean };
  block_ru?: BlockRuHealth;
  protocol: string | null;
  protocol_error: string | null;
  versions: ServerVersions | null;
  endpoint?: string | null;
  exit_ip?: string | null;
  exit_ip_on_interface: boolean | null;
};
type Page = "overview" | "clients" | "stats" | "backups" | "check" | "diagnose" | "module" | "restart" | "network";
type ConfirmationCopy = { title: string; message: string };
type RemoteConfirmation = ConfirmationCopy & (
  | { action: "restart" | "repair-module" }
  | { action: "restore" | "delete-backup"; path: string }
  | { action: "remove" | "regen-all" | "reset-routes"; clientNames: string[] }
  | NetworkChange
);
type Confirmation = (RemoteConfirmation & { profile: Profile })
  | (ConfirmationCopy & { action: "delete-profile"; id: string });
type Recovery = { scope: "clients" | "backups" | "restore" | "network" | "check"; message: string; checked: boolean };
type PendingAction = Page | Confirmation["action"] | "connect" | "refresh" | "recover" | "add" | "modify" | "rename" | "expiry-read" | "expiry" | "regen-selected" | "backup" | "client-files" | "download-backup" | "copy-file" | "save-file" | "block-ru-update";
type StatRow = ClientStatus & { name: string; ip?: string; rx: number; tx: number; last_handshake?: number };
type TableSort<Column> = { column: Column; direction: "ascending" | "descending" };

const tableCollator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

function ipv6SortValue(address?: string): bigint | undefined {
  if (!address) return undefined;
  const [head, tail, extra] = address.toLowerCase().split("::");
  if (extra !== undefined) return undefined;
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const suffix = tail ? tail.split(":") : [];
    const omitted = 8 - groups.length - suffix.length;
    if (omitted < 1) return undefined;
    groups.push(...Array<string>(omitted).fill("0"), ...suffix);
  }
  if (groups.length !== 8 || !groups.every(group => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  return BigInt(`0x${groups.map(group => group.padStart(4, "0")).join("")}`);
}

const clientColumns = {
  "Имя": (row: Client) => row.name,
  IPv4: (row: Client) => row.ip || undefined,
  IPv6: (row: Client) => ipv6SortValue(row.client_ipv6 ?? row.clientIpv6),
  "Статус": (row: Client) => row.status,
};

const statsColumns = {
  "Клиент": (row: StatRow) => row.name,
  IP: (row: StatRow) => row.ip || undefined,
  "Получено": (row: StatRow) => row.rx,
  "Отправлено": (row: StatRow) => row.tx,
  "Последний handshake": (row: StatRow) => row.last_handshake ?? 0,
  "Статус": (row: StatRow) => row.status,
};

function matchesClientSearch(row: Pick<Client, "name" | "ip" | "client_ipv6" | "clientIpv6">, query: string): boolean {
  return [row.name, row.ip, row.client_ipv6, row.clientIpv6].some(value => value?.toLowerCase().includes(query));
}

function findTableRows<Row extends Pick<Client, "name" | "ip" | "client_ipv6" | "clientIpv6">, Column extends string>(
  rows: Row[], query: string, sort: TableSort<Column>,
  columns: Record<Column, (row: Row) => string | number | bigint | undefined>,
): Row[] {
  const search = query.trim().toLowerCase();
  const filtered = search ? rows.filter(row => matchesClientSearch(row, search)) : rows;
  const getValue = columns[sort.column];
  const direction = sort.direction === "ascending" ? 1 : -1;
  return filtered.map(row => ({ row, value: getValue(row) })).sort((left, right) => {
    const a = left.value;
    const b = right.value;
    if (a === undefined) return b === undefined ? 0 : 1;
    if (b === undefined) return -1;
    if (typeof a === "string" && typeof b === "string") return direction * tableCollator.compare(a, b);
    return a === b ? 0 : a < b ? -direction : direction;
  }).map(({ row }) => row);
}

function nextTableSort<Column>(current: TableSort<Column>, column: Column): TableSort<Column> {
  return { column, direction: current.column === column && current.direction === "ascending" ? "descending" : "ascending" };
}

function useProfileTableSort<Column extends string>(
  profileId: string | undefined, table: string, columns: Record<Column, unknown>, defaultColumn: NoInfer<Column>,
) {
  const [sorts, setSorts] = useState<Record<string, TableSort<Column>>>({});
  const key = `amneziawg.sort.${table}.${profileId ?? ""}`;
  const savedSort = useMemo((): TableSort<Column> => {
    try {
      const saved = profileId ? JSON.parse(localStorage.getItem(key) ?? "null") as Partial<TableSort<Column>> | null : null;
      if (saved && typeof saved.column === "string" && Object.prototype.hasOwnProperty.call(columns, saved.column) &&
        (saved.direction === "ascending" || saved.direction === "descending")) {
        return { column: saved.column, direction: saved.direction };
      }
    } catch { /* Invalid or unavailable settings use the default. */ }
    return { column: defaultColumn, direction: "ascending" };
  }, [columns, defaultColumn, key, profileId]);
  const sort = sorts[key] ?? savedSort;

  function changeSort(column: Column) {
    const next = nextTableSort(sort, column);
    setSorts(current => ({ ...current, [key]: next }));
    if (profileId) {
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch { /* Sorting remains available for the current session. */ }
    }
  }

  return { sort, changeSort };
}

function SortableHeading<Column extends string>({ column, sort, onSort }: Readonly<{
  column: Column; sort: TableSort<Column>; onSort: (column: Column) => void;
}>) {
  const direction = sort.column === column ? sort.direction : undefined;
  return <th scope="col" aria-sort={direction}>
    <button className="table-sort" type="button" onClick={() => onSort(column)}>
      {column}<svg viewBox="1 3 14 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {direction !== "descending" && <path d="M5 12V4M2 7l3-3 3 3" />}
        {direction !== "ascending" && <path d="M11 4v8m-3-3 3 3 3-3" />}
      </svg>
    </button>
  </th>;
}
type Backup = { name: string; path: string; size: number; modifiedAt: number };
type RemoteFile = { name: string; mimeType: string; base64: string };
type ClientArtifact = {
  kind: "conf" | "qr" | "vpnuri" | "vpnqr";
  label: string;
  image: boolean;
  result: PromiseSettledResult<{ file: RemoteFile; text: string }>;
};
type SavedProfile = Omit<Profile, "privateKey"> & { id: string; name: string };

const defaultWorkDir = "/root/awg";
const defaultScriptPath = `${defaultWorkDir}/manage_amneziawg.sh`;
const initialProfile: Profile = { host: "", port: 22, user: "root", identityFile: "", privateKey: "", useSudo: false, scriptPath: "", workDir: "" };
const defaultProfileStorageKey = "amneziawg.defaultProfile";
const clientArtifactTypes = [
  { kind: "conf", label: "Конфигурация (.conf)", image: false },
  { kind: "qr", label: "QR для AmneziaWG", image: true },
  { kind: "vpnuri", label: "Ссылка vpn://", image: false },
  { kind: "vpnqr", label: "QR для Amnezia VPN (vpn://)", image: true },
] as const;
const emptyNetworkStatus: NetworkStatus = { port: null, portError: null, exitIp: null, exitIpOnInterface: null, block: null, blockError: null, output: "" };
const automaticEndpointText = "Определяется автоматически при создании клиента";
const unconfiguredExitIpText = "Отдельный адрес выхода не настроен";
const clientNameHint = "До 63 символов: латинские буквы, цифры, дефис и подчёркивание.";
const androidClientNameWarning = "AmneziaWG для Android не импортирует файл с именем туннеля длиннее 15 символов.";
const clientDurationPattern = /^[1-9]\d{0,5}[hdw]$/;
const editValuePlaceholders = new Map([["DNS", "1.1.1.1,1.0.0.1"], ["PersistentKeepalive", "25"]]);
const clientDurationHint = "h — часы, d — дни, w — недели.";
const networkActions = new Set(["port", "exit-ip", "block-ru"]);
const clientChangeActions = new Set(["add", "remove", "regen", "modify", "rename", "expiry"]);
const jsonResultActions = new Set([...clientChangeActions, "backup", "restore", "check", "restart", "repair-module", ...networkActions]);
const pageMeta: Record<Page, { eyebrow: string; title: string; description: string }> = {
  overview: { eyebrow: "СЕРВЕР AMNEZIAWG", title: "Управление VPN", description: "Состояние сервера и клиенты" },
  clients: { eyebrow: "УПРАВЛЕНИЕ ДОСТУПОМ", title: "Клиенты", description: "Устройства с доступом к VPN" },
  stats: { eyebrow: "ТРАФИК", title: "Статистика", description: "Ответ команды stats" },
  backups: { eyebrow: "ЗАЩИТА ДАННЫХ", title: "Резервные копии", description: "Создание резервной копии конфигурации" },
  check: { eyebrow: "СОСТОЯНИЕ", title: "Проверка сервера", description: "Сервис, интерфейс, порт и настройки" },
  diagnose: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Диагностика", description: "Расширенная проверка VPN-сервера" },
  module: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Модуль AmneziaWG", description: "Результат восстановления модуля ядра" },
  restart: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Перезапуск", description: "Результат перезапуска сервиса" },
  network: { eyebrow: "СЕТЬ", title: "Настройки сети", description: "UDP-порт VPN, адрес выхода и правила доступа" },
};

function isValidClientName(name: string): boolean {
  return /^[A-Za-z\d_-]{1,63}$/.test(name) && !name.startsWith("--") && name !== "-h" && name !== "-v";
}

function expiryText(client: ClientExpiry): string {
  if (client.expires_at_error) return "Срок не читается";
  if (client.expires_at === undefined) return client.expiry_display ?? "Срок неизвестен";
  if (client.expires_at === null) return "Без срока";
  if (!Number.isSafeInteger(client.expires_at)) return "Срок не читается";
  const expiry = new Date(client.expires_at * 1000);
  if (!Number.isFinite(expiry.getTime())) return "Срок не читается";
  const formatted = expiry.toLocaleString("ru-RU");
  return expiry.getTime() <= Date.now() ? `Истёк: ${formatted}` : formatted;
}

function clientStatus(client: ClientStatus): string {
  switch (client.status_code) {
    case "active": return "Активен";
    case "recent": return "Недавно";
    case "inactive": return "Неактивен";
    case "no_handshake": return "Нет недавнего handshake";
    case "key_error": return "Ошибка ключа";
    case "no_data": return "Нет данных";
    default: return client.status || "Нет данных";
  }
}

function supportsVersion(versions: ServerVersions | null, major: number, minor: number, patch = 0): boolean {
  return versions !== null && versionAtLeast(versions.script_version, major, minor, patch);
}

function versionAtLeast(version: string, major: number, minor: number, patch: number): boolean {
  const [installedMajor, installedMinor, installedPatch] = version.split(".").map(Number);
  if (installedMajor !== major) return installedMajor > major;
  if (installedMinor !== minor) return installedMinor > minor;
  return installedPatch >= patch;
}

async function fetchLibraryRelease(signal: AbortSignal): Promise<LibraryRelease | null> {
  const repository = "bivlked/amneziawg-installer";
  const release = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, { signal });
  if (!release.ok) return null;
  const data = await release.json();
  const tag = data?.tag_name;
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag)) return null;

  const library = await fetch(`https://raw.githubusercontent.com/${repository}/${tag}/awg_common.sh`, { signal });
  if (!library.ok) return null;
  const source = await library.text();
  const version = /^AWG_COMMON_VERSION="(\d+\.\d+\.\d+)"\r?$/m.exec(source)?.[1];
  return version ? { version, url: `https://github.com/${repository}/releases/tag/${tag}` } : null;
}

function isSavedProfile(value: unknown): value is SavedProfile {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<SavedProfile>;
  return typeof item.id === "string" && typeof item.name === "string" &&
    typeof item.host === "string" && !!item.host.trim() && typeof item.user === "string" && !!item.user.trim() &&
    typeof item.port === "number" && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535 &&
    typeof item.identityFile === "string" && typeof item.scriptPath === "string" && typeof item.useSudo === "boolean" &&
    (item.workDir === undefined || typeof item.workDir === "string");
}

function profileWorkDir(profile: Pick<Profile, "workDir">): string {
  return (profile.workDir?.trim() || defaultWorkDir).replace(/\/+$/, "");
}

function serverAddress(profile: Profile): string {
  return `${profile.host.trim().toLowerCase()}:${profile.port}`;
}

function connectionProfileId(profile: Profile): string {
  return `${profile.user}@${profile.host}:${profile.port}`;
}

function sshErrorText(error: unknown): string {
  return String(error).replace(/^(?:Error: )?(?:SSH_TIMEOUT|SSH_CONNECTION_LOST|MANAGE_REPORT_UNKNOWN):\s*/, "");
}

function isUncertainResult(error: unknown): boolean {
  return /^(?:SSH_TIMEOUT|SSH_CONNECTION_LOST|MANAGE_REPORT_UNKNOWN):/.test(error instanceof Error ? error.message : String(error));
}

function formatOutput(result: Result): string {
  let stdout = result.stdout.trim();
  try { stdout = JSON.stringify(JSON.parse(stdout), null, 2) } catch { /* текстовый вывод */ }
  return [stdout, result.stderr.trim()].filter(Boolean).join("\n\n") ||
    (result.success ? "Команда выполнена без текстового вывода." : "Команда завершилась с ошибкой.");
}

const operationStatuses = new Map([
  ["created", "Создан"], ["exists", "Уже существует"], ["removed", "Удалён"], ["not_found", "Не найден"],
  ["regenerated", "Файлы перевыпущены"], ["invalid_name", "Недопустимое имя"], ["error", "Ошибка"],
]);

function describeNetworkOperation(result: Result): string | undefined {
  const network = result.report?.network;
  if (network?.command === "port") {
    return describePortOperation(network, result.success);
  }
  if (network?.command === "exit-ip" && result.success) {
    return network.exit_ip ? `Адрес выхода: ${network.exit_ip}.` : "Отдельный адрес выхода выключен.";
  }
}

function describePortOperation(port: Extract<NetworkReport, { command: "port" }>, success: boolean): string | undefined {
  if (!success) {
    if (!port.changed) return undefined;
    return `UDP-порт уже изменён на ${port.new}, но не все конфиги перевыпущены. С ошибкой: ${port.failed ?? "неизвестно"}.`;
  }
  if (port.changed) return `UDP-порт изменён на ${port.new}. Перевыпущено конфигов: ${port.regenerated ?? "—"}.`;
  return port.init_synced ? `Порт ${port.new} записан в awgsetup_cfg.init.` : `UDP-порт остался прежним: ${port.new}.`;
}

type ManageRequest = { action: string } & Record<string, unknown>;

function recoveryScope(request: ManageRequest) {
  if (request.action === "restore") return "restore";
  if (request.action === "backup") return "backups";
  if (networkActions.has(request.action)) return "network";
  if (request.action === "restart" || request.action === "repair-module") return "check";
  if (clientChangeActions.has(request.action) && (request.action !== "expiry" || request.expiryAction)) return "clients";
  return null;
}

function manageOutputPage(action: string) {
  if (action === "repair-module") return "module";
  return action === "check" || action === "diagnose" || action === "restart" ? action : null;
}

function hasIncompleteReport(result: Result, request: ManageRequest): boolean {
  const report = result.report;
  if (!report) return true;
  if (!report.ok) return false;
  if (networkActions.has(request.action)) return !report.network;
  if (request.action !== "rename") return false;
  const rename = report.rename;
  return !result.success || !rename || rename.old !== request.client || rename.new !== request.newName;
}

function describeRollback(report: Result["report"]): string | undefined {
  if (report?.rolled_back === false) return "Откат не выполнялся";
  if (!report?.rolled_back) return undefined;
  if (report.rollback_complete === false) return "Откат неполный";
  if (report.rollback_complete === true) return "Откат выполнен полностью";
  return "Откат выполнен, его полнота неизвестна";
}

function describeOperation(result: Result, expectsJson: boolean): string {
  if (result.health) return result.success ? "Проверка завершена: проблем не обнаружено" : "Проверка завершена: обнаружены проблемы";
  const networkMessage = describeNetworkOperation(result);
  if (networkMessage) return networkMessage;
  const rename = result.report?.rename;
  if (result.success && rename) return `Клиент переименован: ${rename.old} → ${rename.new}`;
  if (result.success) return "Операция успешно выполнена";
  const report = result.report;
  const messages = [report?.error || (expectsJson && !report
    ? `Нет JSON-отчёта от сервера (код ${result.exitCode})`
    : `Ошибка выполнения, код ${result.exitCode}`)];
  const rollbackMessage = describeRollback(report);
  if (rollbackMessage) messages.push(rollbackMessage);
  if (report?.applied === false && report.results.some(row => row.status === "created" || row.status === "removed")) {
    messages.push("Изменения не применены к работающему интерфейсу");
  }
  return messages.join(". ");
}

function bytes(value = 0): string {
  if (value >= 1073741824) return `${(value / 1073741824).toFixed(2)} GiB`;
  if (value >= 1048576) return `${(value / 1048576).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function decodeText(base64: string): string {
  return new TextDecoder().decode(decodeBytes(base64));
}

function decodeBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), character => character.codePointAt(0)!);
}

function explainConnectionError(message: string): string {
  if (message.includes("Connection refused")) return `${message}\n\nПорт SSH отклонил соединение. Проверьте sshd, UFW/Fail2Ban и доступность порта 22 у провайдера.`;
  if (message.includes("Permission denied")) return `${message}\n\nСервер доступен, но ключ или пользователь не прошли авторизацию.`;
  if (message.includes("timed out")) return `${message}\n\nСервер или firewall не отвечает на SSH-подключение.`;
  return message;
}

function ActionButton({ pending, during, disabled, children, ...props }: Readonly<ButtonHTMLAttributes<HTMLButtonElement> & { pending: boolean; during: string }>) {
  return <button {...props} disabled={disabled || pending} aria-busy={pending || undefined}>
    {pending ? <><i className="button-spinner" aria-hidden="true" />{during}</> : children}
  </button>;
}

function blockStatusText(block: BlockRuHealth | null): string {
  if (!block) return "Состояние неизвестно";
  if (block.in_force === null) return "Не удалось проверить";
  if (block.in_force) return "Действует";
  return block.enabled ? "Включён, но не действует" : "Выключен";
}

function firewallStatusText(firewall: ServerHealth["firewall"], port: number): string {
  if (!firewall.ufw_active) return "Выключен";
  if (!port) return "Включён";
  return firewall.port_allowed ? "Порт разрешён" : "Порт не разрешён";
}

const portSourceLabels = new Map([["listen_port", "ListenPort"], ["init", "awgsetup_cfg.init"]]);

function ServerHealthDetails({ health, versions }: Readonly<{ health: ServerHealth; versions: ServerVersions | null }>) {
  const { service, port, module, firewall, block_ru: block } = health;
  const { mtu, name, present, addresses } = health.interface;
  const interfaceLabel = mtu ? `${name} · MTU ${mtu}` : name;
  const portState = port.listening ? "прослушивается" : "не прослушивается";
  const moduleLabel = module.version ? `Загружен · ${module.version}` : "Загружен";
  const info = [
    ["SSH", "Доступен"],
    ["Сервис", `${service.active ? "Активен" : "Неактивен"} · ${service.unit}`],
    ["Интерфейс", present ? interfaceLabel : "Отсутствует"],
    ["Адреса интерфейса", addresses.join(", ") || "—"],
    ["UDP-порт", port.number ? `${port.number} · ${portState}` : "Не определён"],
    ["Источник порта", portSourceLabels.get(port.source ?? "") ?? "—"],
    ["Модуль ядра", module.loaded ? moduleLabel : "Не загружен"],
    ["UFW", firewallStatusText(firewall, port.number)],
    ["Клиенты", health.clients.total],
    ["Поколение протокола", health.protocol_error ? "Не удалось прочитать" : health.protocol ?? "—"],
    ["Версия скрипта", versions?.script_version ?? "—"],
    ["Версия библиотеки", versions?.common_version ?? "—"],
  ];
  if (health.endpoint !== undefined) info.push(["Адрес входа", health.endpoint ?? automaticEndpointText]);
  if (health.exit_ip !== undefined) info.push(["Адрес выхода", health.exit_ip ?? unconfiguredExitIpText]);
  return <>
    <dl className="health-grid">
      {info.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      {block && <div>
        <dt>Запрет российских сетей</dt>
        <dd>
          {blockStatusText(block)}{block.networks !== null && ` · Сетей в наборе: ${block.networks}`}
          {block.unverified && <details className="health-block-reason">
            <summary>Причина</summary>
            <p>{block.unverified}</p>
          </details>}
        </dd>
      </div>}
    </dl>
    {port.init_mismatch && <p className="health-warning">Настройка порта в awgsetup_cfg.init отсутствует или не совпадает с ListenPort.</p>}
    {health.exit_ip_on_interface === false && <p className="health-warning">Настроенный адрес выхода отсутствует на сетевых интерфейсах сервера.</p>}
    {block?.leftover && <p className="health-warning">Запрет настроен как выключенный, но на сервере осталось правило или набор сетей.</p>}
  </>;
}

function parseClientList(stdout: string): Client[] {
  const parsed = JSON.parse(stdout);
  const clients: Client[] = Array.isArray(parsed) ? parsed : parsed?.clients;
  if (!Array.isArray(clients) || clients.some(client => typeof client?.name !== "string")) {
    throw new Error("Сервер вернул некорректный список клиентов");
  }
  return clients;
}

function focusDialogInput(input: HTMLInputElement | null) {
  input?.focus({ preventScroll: true });
}

function parseLegacyExpiry(stdout: string): Map<string, string> {
  const expiryByName = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const client = /^\s*([A-Za-z\d_-]+)\s*\|/.exec(line);
    if (!client) continue;
    const details = line.slice(client[0].length).trimEnd();
    const end = details.length - 1;
    const previousBracket = details.lastIndexOf("]", end - 1);
    const start = details.indexOf("[", previousBracket + 1);
    const expiry = details.endsWith("]") && start >= 0 && start + 1 < end
      ? details.slice(start + 1, end)
      : "Без срока";
    expiryByName.set(client[1], expiry);
  }
  return expiryByName;
}

function ClientFileError({ label, reason }: Readonly<{ label: string; reason: unknown }>) {
  return <details className="inline-error">
    <summary>{label} — не удалось получить</summary>
    <pre>{String(reason)}</pre>
  </details>;
}

function NetworkSettings({ status, busy, supportsBlockRu, updatingBlock, onChange, onUpdateBlock }: Readonly<{
  status: NetworkStatus;
  busy: boolean;
  supportsBlockRu: boolean;
  updatingBlock: boolean;
  onChange: (change: NetworkChange) => void;
  onUpdateBlock: () => void;
}>) {
  const [port, setPort] = useState("");
  const [exitIp, setExitIp] = useState("");
  const block = status.block;
  const unavailableExitIp = busy ? "—" : "Не удалось определить";
  const exitIpLabel = status.exitIp === null ? unavailableExitIp : status.exitIp || unconfiguredExitIpText;
  const presentRuleLabel = block?.rule_first === null ? "присутствует" : block?.rule_first ? "в приоритете" : "может быть обойдено предыдущими правилами";
  const blockDetails: string[] = [];
  if (block) {
    if (block.networks !== null) blockDetails.push(`Сетей в списке: ${block.networks}`);
    if (block.active !== null) blockDetails.push(`Служба: ${block.active ? "активна" : "неактивна"}`);
    if (block.rule !== null) blockDetails.push(`Правило: ${block.rule ? presentRuleLabel : "отсутствует"}`);
  }
  return <>
    <section className="panel network-panel">
      <div className="panel-title"><div><h2>UDP-порт VPN</h2><p>Порт, указанный в конфигурации сервера</p></div></div>
      <div className="network-panel-body">
        {status.endpoint !== undefined && <p>Адрес входа: <strong>{status.endpoint ?? automaticEndpointText}</strong></p>}
        <p>Текущий порт: <strong>{status.port === 0 ? "Не определён" : status.port ?? "—"}</strong></p>
        {status.portError && <p className="inline-error">{status.portError}</p>}
        <form className="network-form" onSubmit={event => { event.preventDefault(); onChange({ action: "port", listenPort: Number(port) }); }}>
          <label>Новый порт<input disabled={busy} type="number" min="1" max="65535" required value={port} onChange={event => setPort(event.target.value)} /></label>
          <button type="submit" className="secondary" disabled={busy}>Изменить порт</button>
        </form>
      </div>
    </section>
    <section className="panel network-panel">
      <div className="panel-title"><div><h2>Адрес выхода</h2><p>Отдельный IPv4, с которого трафик клиентов выходит в интернет</p></div></div>
      <div className="network-panel-body">
        <p>Текущий адрес: <strong>{exitIpLabel}</strong></p>
        {status.exitIpOnInterface === false && <p className="inline-error">Настроенный адрес отсутствует на сетевых интерфейсах сервера.</p>}
        <p>Адрес должен быть назначен внешнему интерфейсу сервера.</p>
        <form className="network-form" onSubmit={event => { event.preventDefault(); onChange({ action: "exit-ip", exitIp: exitIp.trim() }); }}>
          <label>IPv4-адрес<input disabled={busy} required placeholder="203.0.113.7" value={exitIp} onChange={event => setExitIp(event.target.value)} /></label>
          <button type="submit" className="secondary" disabled={busy || !exitIp.trim()}>Задать адрес</button>
          {status.exitIp && <button className="secondary" type="button" disabled={busy} onClick={() => onChange({ action: "exit-ip", exitIp: "off" })}>Выключить</button>}
        </form>
      </div>
    </section>
    {supportsBlockRu && <section className="panel network-panel">
      <div className="panel-title"><div><h2>Доступ к российским IPv4-адресам</h2><p>Запрет исходящего трафика клиентов VPN в российские IPv4-сети</p></div></div>
      <div className="network-panel-body">
        <p>Запрет: <strong>{blockStatusText(block)}</strong></p>
        {blockDetails.length > 0 && <p>{blockDetails.join(" · ")}</p>}
        {block?.leftover && <p className="health-warning">Запрет выключен, но на сервере осталось правило или набор сетей.</p>}
        {block?.unverified && <p className="health-warning">Причина: {block.unverified}.</p>}
        {status.blockError && <p className="inline-error">{status.blockError}</p>}
        <div className="selection-actions">
          <button className="secondary" disabled={busy || !block} onClick={() => onChange({ action: "block-ru", blockRuAction: block?.enabled ? "off" : "on" })}>{block?.enabled ? "Снять запрет" : "Включить запрет"}</button>
          <ActionButton className="secondary" disabled={busy || !block?.active} pending={updatingBlock} during="Обновляем список…" onClick={onUpdateBlock}>Обновить список сетей</ActionButton>
        </div>
      </div>
    </section>}
    {status.output && <section className="panel result-panel"><details className="health-details"><summary>Вывод сетевой команды</summary><pre>{status.output}</pre></details></section>}
  </>;
}

function App() {
  const [appVersion, setAppVersion] = useState("");
  const [draftProfile, setDraftProfile] = useState(initialProfile);
  const [clients, setClients] = useState<Client[]>([]);
  const [clientSearchOpen, setClientSearchOpen] = useState(false);
  const [clientSearch, setClientSearch] = useState("");
  const [clientsStale, setClientsStale] = useState(true);
  const [statsStale, setStatsStale] = useState(true);
  const [recoveries, setRecoveries] = useState<Record<string, Recovery>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState<Page>("overview");
  const [pending, setPending] = useState<{ action: PendingAction; item?: string } | null>(null);
  const operationRunning = useRef(false);
  const queuedPage = useRef<Page | null>(null);
  const startupProfile = useRef<Profile | null>(null);
  const [server, setServer] = useState<{ profile: Profile; versions: ServerVersions | null } | null>(null);
  const [output, setOutput] = useState("Выберите операцию в меню слева.");
  const [outputPage, setOutputPage] = useState<Page | null>(null);
  const [lastCommand, setLastCommand] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error" | "warning"; text: string } | null>(null);
  const [operationResults, setOperationResults] = useState<(ClientOperationResult & { id: number })[]>([]);
  const nextOperationResultId = useRef(0);
  const [showSettings, setShowSettings] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [failedConnection, setFailedConnection] = useState("");
  const [profileError, setProfileError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [newNames, setNewNames] = useState("");
  const [expires, setExpires] = useState("");
  const [allowedIps, setAllowedIps] = useState("");
  const [expiryEditor, setExpiryEditor] = useState<ExpiryEditor | null>(null);
  const [serverHealth, setServerHealth] = useState<ServerHealth | null>(null);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus>(emptyNetworkStatus);
  const [psk, setPsk] = useState<boolean | null>(null);
  const [editClient, setEditClient] = useState<string | null>(null);
  const [renameEditor, setRenameEditor] = useState<{ profile: Profile; client: string; name: string } | null>(null);
  const [editParameter, setEditParameter] = useState("DNS");
  const [editValue, setEditValue] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [stats, setStats] = useState<StatRow[]>([]);
  const [statsSearch, setStatsSearch] = useState("");
  const activeProfileId = server ? connectionProfileId(server.profile) : undefined;
  const { sort: clientSort, changeSort: changeClientSort } = useProfileTableSort(activeProfileId, "clients", clientColumns, "Имя");
  const { sort: statsSort, changeSort: changeStatsSort } = useProfileTableSort(activeProfileId, "stats", statsColumns, "Клиент");
  const visibleClients = useMemo(() => findTableRows(clients, clientSearch, clientSort, clientColumns), [clients, clientSearch, clientSort]);
  const visibleStats = useMemo(() => findTableRows(stats, statsSearch, statsSort, statsColumns), [stats, statsSearch, statsSort]);
  const [backups, setBackups] = useState<Backup[]>([]);
  const [backupError, setBackupError] = useState("");
  const [savedProfiles, setSavedProfiles] = useState<SavedProfile[]>([]);
  const [defaultProfileId, setDefaultProfileId] = useState<string | null>(null);
  const [profileName, setProfileName] = useState("Мой сервер");
  const [clientFiles, setClientFiles] = useState<{ client: string; artifacts: ClientArtifact[] } | null>(null);
  const [qrPreview, setQrPreview] = useState<{ label: string; file: RemoteFile } | null>(null);
  const [copiedFile, setCopiedFile] = useState<{ name: string } | null>(null);
  const [savedFile, setSavedFile] = useState<{ name: string; path: string } | null>(null);
  const [writingFile, setWritingFile] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [tooltip, setTooltip] = useState<{ anchor: HTMLElement; text: string } | null>(null);
  const [clientEditMenu, setClientEditMenu] = useState<{ client: string; anchor: HTMLButtonElement } | null>(null);

  useEffect(() => {
    function dismissOverlays() { setTooltip(null); setClientEditMenu(null); }
    function dismissTooltip(event: KeyboardEvent) { if (event.key === "Escape") setTooltip(null); }
    window.addEventListener("scroll", dismissOverlays, true);
    window.addEventListener("resize", dismissOverlays);
    window.addEventListener("blur", dismissOverlays);
    window.addEventListener("keydown", dismissTooltip);
    return () => {
      window.removeEventListener("scroll", dismissOverlays, true);
      window.removeEventListener("resize", dismissOverlays);
      window.removeEventListener("blur", dismissOverlays);
      window.removeEventListener("keydown", dismissTooltip);
    };
  }, []);

  useEffect(() => {
    if (isTauri()) {
      void import("@tauri-apps/api/app")
        .then(({ getVersion }) => getVersion())
        .then(setAppVersion)
        .catch(error => console.error("Failed to read the application version", error));
      void invoke("show_main_window").catch(error => console.error("Failed to show the main window", error));
    }
  }, []);

  useEffect(() => {
    if (!copiedFile) return;
    const timeout = window.setTimeout(() => {
      setCopiedFile(current => current === copiedFile ? null : current);
    }, 1500);
    return () => window.clearTimeout(timeout);
  }, [copiedFile]);

  useEffect(() => {
    if (!savingProfile) return;
    const timeout = window.setTimeout(() => setSavingProfile(false), 1500);
    return () => window.clearTimeout(timeout);
  }, [savingProfile]);

  useEffect(() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem("amneziawg.profiles") ?? "[]");
      const stored = Array.isArray(parsed) ? parsed.filter(isSavedProfile).map(item => (
        item.workDir === undefined && item.scriptPath === defaultScriptPath ? { ...item, scriptPath: "" } : item
      )) : [];
      setSavedProfiles(stored);
      const preferredId = localStorage.getItem(defaultProfileStorageKey);
      const preferred = stored.find(item => item.id === preferredId && item.identityFile.trim());
      setDefaultProfileId(preferred?.id ?? null);
      const lastId = localStorage.getItem("amneziawg.lastProfile");
      const initial = preferred ?? stored.find(item => item.id === lastId) ?? stored[0];
      if (initial) {
        const { id: _id, name, ...rest } = initial;
        const initialSelection = { ...rest, privateKey: "" };
        setDraftProfile(initialSelection);
        setProfileName(name);
        if ((preferred || stored.length === 1) && initial.identityFile.trim() && isTauri()) {
          startupProfile.current = initialSelection;
          return;
        }
      }
    } catch { /* повреждённые локальные настройки игнорируются */ }
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (startupProfile.current !== draftProfile) return;
    startupProfile.current = null;
    if (isTauri()) void connect();
  });

  useEffect(() => {
    if (pending || showSettings || !queuedPage.current) return;
    const target = queuedPage.current;
    queuedPage.current = null;
    if (target === page) void navigate(target);
  });

  const activeCount = useMemo(() => clients.filter(client => client.status_code === "active" ||
    (!client.status_code && ["Активен", "Active", "active"].includes(client.status ?? ""))).length, [clients]);
  const profile = server?.profile ?? initialProfile;
  const connected = server !== null;
  const connecting = pending?.action === "connect";
  const connectionOnline = connected && !failedConnection;
  const idleConnectionStatus = connected ? "Подключён" : "Нет связи";
  const connectionResult = failedConnection ? "Не удалось подключиться" : idleConnectionStatus;
  const connectionStatus = connecting ? "Подключение…" : connectionResult;
  const idleDotClass = connected ? "online" : "";
  const connectionResultClass = failedConnection ? "failed" : idleDotClass;
  const connectionDotClass = connecting ? "connecting" : connectionResultClass;
  const serverLabel = connected ? profile.host : "Не подключено";
  const sidebarConnectionLabel = connecting || failedConnection ? connectionStatus : serverLabel;
  const idleMetricColor = connectionOnline ? "green" : "red";
  const idleMetricIcon = connectionOnline ? "✓" : "✕";
  const serverVersions = server?.versions ?? null;
  const libraryVersion = serverVersions?.common_version;
  const serverVersionsDiffer = libraryVersion && serverVersions.script_version !== libraryVersion;
  const serverVersionSeriesDiffer = libraryVersion &&
    serverVersions.script_version.split(".", 2).join(".") !== libraryVersion.split(".", 2).join(".");
  const hasLibraryVersion = Boolean(libraryVersion);
  const [libraryRelease, setLibraryRelease] = useState<LibraryRelease | null>(null);
  useEffect(() => {
    if (!hasLibraryVersion) return;
    const request = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), 8000);
    void fetchLibraryRelease(request.signal).then(release => {
      if (!request.signal.aborted) setLibraryRelease(release);
    }).catch(() => {
      // The installed version remains available without access to GitHub.
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      request.abort();
    };
  }, [hasLibraryVersion]);
  const libraryUpdate = libraryVersion && libraryRelease &&
    !versionAtLeast(libraryVersion, ...libraryRelease.version.split(".").map(Number) as [number, number, number])
    ? libraryRelease : null;
  const hasDefaultPresharedKey = supportsVersion(serverVersions, 6, 3);
  const usePresharedKey = psk ?? hasDefaultPresharedKey;
  const supportsExpiry = supportsVersion(serverVersions, 6, 4);
  const supportsRename = supportsVersion(serverVersions, 6, 5);
  const supportsAddRoutes = supportsVersion(serverVersions, 5, 32);
  const supportsRouteReset = supportsVersion(serverVersions, 5, 19, 1);
  const supportsNetwork = supportsVersion(serverVersions, 6, 3);
  const supportsBlockRu = supportsVersion(serverVersions, 6, 3, 10);
  const canExtendExpiry = typeof expiryEditor?.current.expires_at === "number" && !expiryEditor.current.expires_at_error;
  const busy = pending !== null;
  const recovery = connected ? recoveries[serverAddress(profile)] : undefined;
  const mutationDisabled = busy || !connected || !!recovery;
  const clientActionsDisabled = mutationDisabled || clientsStale;
  const newClientNames = newNames.split(/[\s,]+/).filter(Boolean);
  const validAddDuration = expires === "" || clientDurationPattern.test(expires);
  const canAddClients = !mutationDisabled && validAddDuration && newClientNames.length > 0 && newClientNames.every(isValidClientName);
  const newClientName = renameEditor?.name.trim() ?? "";
  const validRename = isValidClientName(newClientName) && newClientName !== renameEditor?.client;
  const canSubmitRename = renameEditor !== null && renameEditor.profile === profile &&
    supportsRename && !clientActionsDisabled && validRename && clients.some(client => client.name === renameEditor.client);
  const modalOpen = showSettings || showAdd || [confirmation, expiryEditor, editClient, renameEditor, clientFiles].some(Boolean);
  const filesBusy = pending?.action === "client-files";
  const saveProgress = writingFile ? "Сохраняем…" : "Выбираем место…";
  const profileId = connectionProfileId(draftProfile);
  const selectedSavedProfile = savedProfiles.find(item => item.id === profileId);
  const preferredProfile = savedProfiles.find(item => item.id === defaultProfileId);
  const isDefaultProfile = preferredProfile?.id === profileId;
  const defaultProfileAction = isDefaultProfile ? "Снять отметку по умолчанию" : "Сделать профилем по умолчанию";
  const connectionIsSaved = !!selectedSavedProfile && !!draftProfile.identityFile && !draftProfile.privateKey &&
    selectedSavedProfile.identityFile === draftProfile.identityFile &&
    selectedSavedProfile.useSudo === draftProfile.useSudo && selectedSavedProfile.scriptPath.trim() === draftProfile.scriptPath.trim() &&
    profileWorkDir(selectedSavedProfile) === profileWorkDir(draftProfile);
  function isPending(action: PendingAction, item?: string): boolean {
    return pending?.action === action && (item === undefined || pending.item === item);
  }

  async function perform(action: PendingAction, task: () => Promise<void>, item?: string) {
    if (operationRunning.current) return;
    operationRunning.current = true;
    setPending({ action, item });
    setNotice(null);
    try {
      await task();
    } catch (error) {
      setOutput(sshErrorText(error));
      setNotice({ kind: "error", text: `Не удалось выполнить операцию: ${sshErrorText(error)}` });
    } finally {
      if (queuedPage.current === "overview") {
        queuedPage.current = null;
        clearCommandNotice();
      }
      operationRunning.current = false;
      setPending(null);
    }
  }

  function clearCommandNotice() {
    setNotice(null);
    setLastCommand("");
  }

  function recordUnknownOutcome(scope: Recovery["scope"], error: unknown, targetProfile: Profile) {
    const message = sshErrorText(error);
    setRecoveries(current => ({ ...current, [serverAddress(targetProfile)]: { scope, message, checked: false } }));
    if (scope === "clients" || scope === "restore") {
      setClientsStale(true);
      setSelected(new Set());
      setStatsStale(true);
    }
    if (scope === "backups" || scope === "restore") {
      setBackups([]);
      setBackupError("Список резервных копий устарел");
    }
    if (scope === "network" || scope === "restore") setNetworkStatus(emptyNetworkStatus);
    if (scope === "check" || scope === "restore") setServerHealth(null);
    setShowAdd(false);
    setEditClient(null);
    setRenameEditor(null);
    setExpiryEditor(null);
  }

  async function run(request: ManageRequest, options: { profile?: Profile; json?: boolean } = {}): Promise<Result> {
    const targetProfile = options.profile ?? profile;
    const json = options.json ?? (supportsVersion(serverVersions, 5, 21) && jsonResultActions.has(request.action));
    const scope = recoveryScope(request);
    if (scope && recoveries[serverAddress(targetProfile)]) throw new Error("Сначала перечитайте состояние сервера");
    setOutputPage(manageOutputPage(request.action));
    setOperationResults([]);
    try {
      const received = await invoke<Result>("run_manage", { profile: targetProfile, request: { ...request, json } });
      if (scope && (received.exitCode === 255 || received.exitCode === -1)) {
        throw new Error(`SSH_CONNECTION_LOST: ${received.stderr.trim() || "Не получен статус команды на сервере"}`);
      }
      if (scope && json && hasIncompleteReport(received, request)) {
        setLastCommand(received.displayCommand);
        throw new Error("MANAGE_REPORT_UNKNOWN: сервер не вернул полный отчёт об операции");
      }
      const result = { ...received, success: received.success && (!json || received.report?.ok === true) };
      if (targetProfile === profile && (result.success || result.health)) setFailedConnection("");
      setLastCommand(result.displayCommand); setOutput(formatOutput(result));
      setNotice({ kind: result.success ? "success" : "error", text: describeOperation(result, json) });
      setOperationResults((result.report?.results ?? []).map(row => ({ ...row, id: nextOperationResultId.current++ })));
      return result;
    } catch (error) {
      if (scope && isUncertainResult(error)) recordUnknownOutcome(scope, error, targetProfile);
      setOutput(sshErrorText(error)); setNotice({ kind: "error", text: `Не удалось выполнить операцию: ${sshErrorText(error)}` });
      throw error;
    }
  }

  async function detectVersion(targetProfile: Profile, previous: ServerVersions | null) {
    return await invoke<ServerVersions | null>("detect_server_version", { profile: targetProfile }).catch(() => null) ?? previous;
  }

  async function refresh({ quiet = false, connectTo }: { quiet?: boolean; connectTo?: Profile } = {}) {
    const targetProfile = connectTo ?? profile;
    try {
      const request = { action: "list", verbose: false };
      const result = await invoke<Result>("run_manage", { profile: targetProfile, request });
      if (!result.success) throw new Error(result.stderr || "Команда завершилась с ошибкой");
      const jsonClients = parseClientList(result.stdout);
      let expiryByName = new Map<string, string>();
      if (jsonClients.some(client => client.expires_at === undefined)) {
        const textResult = await invoke<Result>("run_manage", { profile: targetProfile, request: { action: "list-text" } }).catch(() => null);
        if (textResult?.success) expiryByName = parseLegacyExpiry(textResult.stdout);
      }
      const switching = !!connectTo && targetProfile !== profile;
      const previousVersions = switching ? null : serverVersions;
      const versions = !quiet && (switching || !previousVersions || page === "overview")
        ? await detectVersion(targetProfile, previousVersions) : previousVersions;
      if (switching) {
        setStats([]);
        setStatsStale(true);
        setBackups([]);
        setBackupError("");
        setNetworkStatus(emptyNetworkStatus);
        setServerHealth(null);
        setOperationResults([]);
        setOutputPage(null);
      }
      setClients(jsonClients.map(client => ({ ...client, status: clientStatus(client), expiry_display: expiryByName.get(client.name) })));
      setClientsStale(false);
      setSelected(new Set());
      setFailedConnection("");
      if (!quiet) {
        setServer({ profile: targetProfile, versions });
        setLastCommand(result.displayCommand);
        setOutput(formatOutput(result));
        setNotice({ kind: "success", text: `Загружено клиентов: ${jsonClients.length}` });
      }
      return true;
    } catch (error) {
      reportRefreshFailure(error, connectTo, quiet);
      return false;
    }
  }

  function reportRefreshFailure(error: unknown, connectTo: Profile | undefined, quiet: boolean) {
    const message = explainConnectionError(sshErrorText(error).replace(/^Error:\s*/, ""));
    if (!connectTo || connectTo === profile) {
      setClientsStale(true);
      setSelected(new Set());
    }
    if (connectTo) {
      const target = `${connectTo.user}@${serverAddress(connectTo)}`;
      const activeServer = connected ? ` Активный сервер: ${profile.user}@${serverAddress(profile)}.` : "";
      const summary = `Не удалось подключиться к ${target}.${activeServer}`;
      setFailedConnection(summary);
      setConnectionError(`${summary}\n\n${message}`);
      setNotice({ kind: "error", text: summary });
      setShowSettings(true);
      return;
    }
    setNotice(previous => {
      const previousMessage = quiet && previous ? previous.text + "\n" : "";
      return { kind: "error", text: `${previousMessage}Не удалось загрузить список клиентов: ${message}` };
    });
  }

  function connect() {
    return perform("connect", async () => {
      setConnectionError("");
      setFailedConnection("");
      setPage("overview");
      if (!await refresh({ connectTo: draftProfile })) return;
      setShowSettings(false);
      if (draftProfile.identityFile) saveProfile(false);
    });
  }

  async function checkServer() {
    const versions = serverVersions ?? await detectVersion(profile, null);
    const json = versions === null || supportsVersion(versions, 5, 21);
    setServerHealth(null);
    let result = await run({ action: "check" }, { json });
    if (versions === null && !result.report && result.exitCode !== 255) {
      result = await run({ action: "check" }, { json: false });
    }
    setServerHealth(result.health);
    setServer({ profile, versions: result.health?.versions ?? versions });
    return result.success || result.health !== null;
  }

  function navigate(target: Page) {
    setPage(target);
    if (operationRunning.current) {
      queuedPage.current = target;
      return;
    }
    queuedPage.current = null;
    if (target === "overview") {
      clearCommandNotice();
      return;
    }
    if (!connected) return;
    return perform(target, async () => {
      if (target === "clients") { await refresh(); return }
      if (target === "backups") { await loadBackups(); return }
      if (target === "network") { await loadNetworkSettings(); return }
      if (target === "check") { await checkServer(); return }
      if (target === "stats") { await loadStats(); return }
      await run({ action: target });
    });
  }

  async function loadNetworkSettings() {
    const [health, block] = await Promise.all([readNetworkHealth(), supportsBlockRu ? readBlockRu() : null]);
    setLastCommand([health.command, block?.command].filter(Boolean).join(" · "));
    if (health.ok && block?.ok !== false) {
      setNotice({ kind: "success", text: "Настройки сети загружены" });
    } else if (health.ok || block?.ok) {
      setNotice({ kind: "warning", text: "Настройки сети загружены частично" });
    } else {
      setNotice({ kind: "error", text: "Не удалось загрузить настройки сети" });
    }
  }

  async function loadStats() {
    setStatsStale(true);
    const result = await run({ action: "stats" });
    if (!result.success) return;
    const rows: StatRow[] = JSON.parse(result.stdout);
    if (!Array.isArray(rows) || rows.some(row => typeof row?.name !== "string")) throw new Error("Сервер вернул некорректную статистику");
    setStats(rows.map(row => ({ ...row, status: clientStatus(row) })));
    setStatsStale(false);
  }

  async function readNetworkHealth() {
    let command = "";
    try {
      const result = await invoke<Result>("run_manage", { profile, request: { action: "check", json: true } });
      command = result.displayCommand;
      if (!result.health) throw new Error(result.report?.error || `Проверка сервера: код ${result.exitCode}`);
      const { port, endpoint, exit_ip: exitIp, exit_ip_on_interface: exitIpOnInterface } = result.health;
      setNetworkStatus(current => ({
        ...current, port: port.number, portError: null, endpoint,
        exitIp: exitIp === undefined && !result.success ? null : exitIp ?? "",
        exitIpOnInterface,
      }));
      setFailedConnection("");
      return { ok: true, command };
    } catch (error) {
      setNetworkStatus(current => ({ ...current, port: null, endpoint: undefined, exitIp: null, exitIpOnInterface: null, portError: `Не удалось проверить настройки VPN: ${sshErrorText(error)}` }));
      return { ok: false, command };
    }
  }

  async function readBlockRu() {
    let command = "";
    try {
      const result = await invoke<Result>("run_manage", { profile, request: { action: "block-ru", blockRuAction: "status", json: true } });
      command = result.displayCommand;
      const block = result.report?.network;
      if (!result.success || !result.report?.ok || block?.command !== "block-ru") {
        throw new Error(result.report?.error || `Проверка запрета: код ${result.exitCode}`);
      }
      setNetworkStatus(current => ({ ...current, block, blockError: null }));
      setFailedConnection("");
      return { ok: true, command };
    } catch (error) {
      setNetworkStatus(current => ({ ...current, block: null, blockError: `Не удалось проверить запрет: ${sshErrorText(error)}` }));
      return { ok: false, command };
    }
  }

  function confirmRemote(change: RemoteConfirmation) {
    if (mutationDisabled) return;
    setConfirmation({ ...change, profile });
  }

  function confirmNetworkChange(change: NetworkChange) {
    if (change.action === "port") {
      confirmRemote({ ...change, title: `Установить UDP-порт ${change.listenPort}?`, message: "При смене порта VPN перезапустится, конфиги всех клиентов будут перевыпущены. Обновите внешний фаервол или проброс порта, если они используются." });
    } else if (change.action === "exit-ip") {
      const title = change.exitIp === "off" ? "Выключить отдельный адрес выхода?" : `Задать адрес выхода ${change.exitIp}?`;
      confirmRemote({ ...change, title, message: "VPN перезапустится. Конфиги клиентов менять не потребуется." });
    } else {
      const enabling = change.blockRuAction === "on";
      confirmRemote({ ...change, title: enabling ? "Запретить выход на российские IPv4-адреса?" : "Снять запрет на российские IPv4-адреса?", message: enabling ? "Клиенты VPN потеряют доступ к российским IPv4-сетям, в том числе к DNS-серверам в этих сетях." : "Правило запрета для клиентов VPN будет снято." });
    }
  }

  async function applyNetworkChange(change: NetworkChange | { action: "block-ru"; blockRuAction: "update" }, targetProfile = profile) {
    const result = await run(change, { profile: targetProfile });
    const report = result.report?.network;
    setNetworkStatus(current => ({ ...current, output: formatOutput(result) }));

    if (change.action === "port") {
      if (report?.command === "port") setNetworkStatus(current => ({ ...current, port: report.new }));
      await readNetworkHealth();
      return;
    }
    if (change.action === "exit-ip") {
      if (result.success && report?.command === "exit-ip") {
        setNetworkStatus(current => ({ ...current, exitIp: report.exit_ip, exitIpOnInterface: report.exit_ip ? true : null }));
      } else {
        await readNetworkHealth();
      }
      return;
    }
    if (!result.success || report?.command !== "block-ru") {
      await readBlockRu();
      return;
    }
    setNetworkStatus(current => ({ ...current, block: report, blockError: null }));
    if (change.blockRuAction === "update") {
      setNotice(report.changed ? { kind: "success", text: "Список сетей обновлён" } : { kind: "warning", text: "Свежий список не получен. Фактическое состояние запрета показано ниже." });
    } else if (report.in_force === null) {
      setNotice({ kind: "warning", text: "Не удалось проверить состояние запрета." });
    } else if (report.enabled && !report.in_force) {
      setNotice({ kind: "warning", text: "Запрет включён, но сейчас не действует" });
    }
  }

  function saveProfile(showFeedback: boolean) {
    if (showFeedback) setSavingProfile(false);
    setProfileError("");
    const { privateKey: _privateKey, ...persistable } = draftProfile;
    const saved: SavedProfile = { ...persistable, id: profileId, name: profileName.trim() || draftProfile.host };
    if (!isSavedProfile(saved) || !saved.identityFile.trim()) {
      const message = "Для сохранения профиля укажите сервер, пользователя, SSH-порт и путь к ключу";
      if (showFeedback) setProfileError(message);
      else setNotice({ kind: "warning", text: `Подключение установлено. ${message}.` });
      return;
    }
    const next = [...savedProfiles.filter(item => item.id !== profileId), saved];
    try {
      localStorage.setItem("amneziawg.profiles", JSON.stringify(next));
      setSavedProfiles(next);
      localStorage.setItem("amneziawg.lastProfile", profileId);
    } catch {
      const message = "Не удалось сохранить профиль";
      if (showFeedback) setProfileError(message);
      else setNotice({ kind: "warning", text: `Подключение установлено. ${message}.` });
      return;
    }
    if (showFeedback) setSavingProfile(true);
  }

  function toggleDefaultProfile() {
    if (busy) return;
    if (isDefaultProfile) {
      try {
        localStorage.removeItem(defaultProfileStorageKey);
        setDefaultProfileId(null);
      } catch {
        setConnectionError("Не удалось изменить профиль по умолчанию");
      }
      return;
    }
    if (!connectionIsSaved) return;
    try {
      localStorage.setItem(defaultProfileStorageKey, profileId);
      setDefaultProfileId(profileId);
    } catch {
      setConnectionError("Не удалось изменить профиль по умолчанию");
    }
  }

  function doDeleteProfile(id: string) {
    setProfileError("");
    try {
      const next = savedProfiles.filter(item => item.id !== id);
      localStorage.setItem("amneziawg.profiles", JSON.stringify(next));
      setSavedProfiles(next);
      const initial = next[0];
      if (initial) {
        const { id: _id, name, ...rest } = initial;
        setDraftProfile({ ...rest, privateKey: "" });
        setProfileName(name);
      } else {
        setDraftProfile(initialProfile);
        setProfileName("");
      }
      setConnectionError("");
      if (defaultProfileId === id) {
        setDefaultProfileId(null);
        localStorage.removeItem(defaultProfileStorageKey);
      }
      if (localStorage.getItem("amneziawg.lastProfile") === id) {
        localStorage.setItem("amneziawg.lastProfile", initial?.id ?? "");
      }
    } catch {
      setProfileError("Не удалось обновить сохранённые настройки профиля");
    }
  }

  function loadProfile(id: string) {
    const saved = savedProfiles.find(item => item.id === id); if (!saved) return;
    const { id: _id, name, ...rest } = saved;
    setDraftProfile({ ...rest, privateKey: "" }); setProfileName(name); setConnectionError(""); setProfileError("");
  }

  async function loadBackups(showCount = true) {
    setBackupError("");
    try {
      const items = await invoke<Backup[]>("list_backups", { profile });
      setBackups(items);
      setFailedConnection("");
      if (showCount) setNotice({ kind: "success", text: `Найдено резервных копий: ${items.length}` });
      return true;
    } catch (error) {
      setBackups([]);
      setBackupError(sshErrorText(error));
      if (showCount) setNotice({ kind: "error", text: "Не удалось получить резервные копии" });
      return false;
    }
  }

  function createBackup() {
    return perform("backup", async () => {
      const result = await run({ action: "backup" });
      if (result.success) await loadBackups(false);
    });
  }

  function openClientFiles({ name: client, dir }: Client) {
    return perform("client-files", async () => {
      setQrPreview(null);
      setCopiedFile(null);
      setSavedFile(null);
      setClientFiles({ client, artifacts: [] });
      const results = await Promise.allSettled(clientArtifactTypes.map(async ({ kind, image }) => {
        const file = await invoke<RemoteFile>("read_client_file", { profile, client, fileType: kind, dir });
        return { file, text: image ? "" : decodeText(file.base64) };
      }));
      const artifacts = clientArtifactTypes.map((file, index) => ({ ...file, result: results[index] }));
      setClientFiles(current => current?.client === client ? { client, artifacts } : current);
    });
  }

  async function saveRemoteFile(file: RemoteFile) {
    const extension = file.name.split(".").pop() ?? "bin";
    const path = await save({ defaultPath: file.name, filters: [{ name: extension.toUpperCase(), extensions: [extension] }] });
    if (!path) return;
    setWritingFile(true);
    try {
      await writeFile(path, decodeBytes(file.base64));
      setSavedFile({ name: file.name, path });
      setNotice({ kind: "success", text: `Файл сохранён: ${file.name}` });
      await revealItemInDir(path).catch(error => {
        setNotice({ kind: "error", text: `Файл сохранён, но не удалось показать его в Finder: ${String(error)}` });
      });
    } catch (error) { setNotice({ kind: "error", text: `Не удалось сохранить файл: ${String(error)}` }) }
    finally { setWritingFile(false) }
  }

  function copyClientFile(file: RemoteFile, text: string) {
    return perform("copy-file", async () => {
      setCopiedFile(null);
      await navigator.clipboard.writeText(text);
      setCopiedFile({ name: file.name });
    }, file.name);
  }

  function saveClientFile(file: RemoteFile) {
    return perform("save-file", () => saveRemoteFile(file), file.name);
  }

  function downloadBackup(item: Backup) {
    return perform("download-backup", async () => {
      setSavedFile(null);
      try {
        const file = await invoke<RemoteFile>("read_backup", { profile, path: item.path });
        await saveRemoteFile(file);
      } catch (error) { setNotice({ kind: "error", text: `Не удалось скачать бэкап: ${String(error)}` }) }
    }, item.path);
  }

  function addClients(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canAddClients) return;
    const pskMode = usePresharedKey ? "enabled" : "disabled";
    const pskOverride = serverVersions && usePresharedKey !== hasDefaultPresharedKey
      ? pskMode
      : null;
    return perform("add", async () => {
      const result = await runClientOperation({
        action: "add", clientNames: newClientNames, expires: expires || null, psk: pskOverride,
        allowedIps: supportsAddRoutes ? allowedIps.trim() || null : null,
      });
      if (result?.success || result?.report?.results.length) {
        const created = new Set(result.report?.results.filter(row => row.status === "created").map(row => row.name));
        setShowAdd(false);
        setNewNames(result.success ? "" : newClientNames.filter(name => !created.has(name)).join(" "));
        if (result.success) {
          setExpires("");
          setAllowedIps("");
        }
      }
    });
  }

  function openExpiry(client: Client) {
    return perform("expiry-read", async () => {
      const editor: ExpiryEditor = { client: client.name, current: client, action: "set", duration: "" };
      setExpiryEditor(editor);
      const result = await run({ action: "expiry", client: client.name });
      if (result.success && result.report) {
        const current = result.report;
        setExpiryEditor(open => open === editor ? { ...editor, current } : open);
      }
    });
  }

  function saveExpiry(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!expiryEditor) return;
    const { client, action, duration } = expiryEditor;
    return perform("expiry", async () => {
      const result = await runClientOperation({ action: "expiry", client, expiryAction: action, expires: action === "clear" ? null : duration.trim() });
      if (result?.success) setExpiryEditor(null);
    });
  }

  function confirmRouteReset() {
    const clientNames = selected.size ? [...selected] : clients.map(client => client.name);
    confirmRemote({
      action: "reset-routes", title: "Сбросить маршруты?", clientNames,
      message: "Индивидуальные AllowedIPs будут заменены глобальными маршрутами сервера. Обновлённые конфиги потребуется импортировать заново.",
    });
  }

  async function runClientOperation(request: { action: string } & Record<string, unknown>, targetProfile = profile): Promise<Result | null> {
    try {
      const result = await run(request, { profile: targetProfile });
      setStatsStale(true);
      await refresh({ quiet: true });
      return result;
    } catch (error) {
      if (!isUncertainResult(error)) await refresh({ quiet: true });
      return null;
    }
  }

  function recoverServerState() {
    if (!recovery) return;
    return perform("recover", async () => {
      const address = serverAddress(profile);
      setRecoveries(current => ({ ...current, [address]: { ...recovery, checked: false } }));
      let verified: boolean;
      if (recovery.scope === "network") {
        const [health, block] = await Promise.all([readNetworkHealth(), supportsBlockRu ? readBlockRu() : null]);
        verified = health.ok && block?.ok !== false;
      } else if (recovery.scope === "check") {
        verified = await checkServer();
      } else if (recovery.scope === "restore") {
        const checks = await Promise.all([refresh({ quiet: true }), loadBackups(false)]);
        verified = checks.every(Boolean);
      } else {
        verified = recovery.scope === "clients" ? await refresh({ quiet: true }) : await loadBackups(false);
      }
      if (!verified) {
        setNotice({ kind: "error", text: "Не удалось перечитать состояние сервера. Изменения пока недоступны." });
        return;
      }
      setRecoveries(current => ({ ...current, [address]: { ...recovery, checked: true } }));
    });
  }

  function acknowledgeRecovery() {
    if (!recovery?.checked || busy) return;
    setRecoveries(current => {
      const next = { ...current };
      delete next[serverAddress(profile)];
      return next;
    });
    setNotice({ kind: "warning", text: "Изменения снова доступны. Ни одна команда не была запущена повторно." });
  }

  function executeConfirmation() {
    if (!confirmation || busy) return;
    const confirmed = confirmation;
    setConfirmation(null);
    if (confirmed.action === "delete-profile") {
      doDeleteProfile(confirmed.id);
      return;
    }
    const { action, profile: targetProfile } = confirmed;
    if (mutationDisabled || targetProfile !== profile || ("clientNames" in confirmed && clientActionsDisabled)) {
      setNotice({ kind: "error", text: "Подтверждение устарело. Откройте его заново." });
      return;
    }
    return perform(action, async () => {
      if ("clientNames" in confirmed) {
        if (confirmed.clientNames.length) await runClientOperation({
          action: action === "remove" ? "remove" : "regen",
          clientNames: confirmed.clientNames,
          resetRoutes: action === "reset-routes",
        }, targetProfile);
      } else if (confirmed.action === "port" || confirmed.action === "exit-ip" || confirmed.action === "block-ru") {
        const { title: _title, message: _message, profile: _profile, ...change } = confirmed;
        await applyNetworkChange(change, targetProfile);
      } else if (confirmed.action === "restore") {
        setClientsStale(true);
        setSelected(new Set());
        setStatsStale(true);
        setNetworkStatus(emptyNetworkStatus);
        setServerHealth(null);
        await run({ action, backupPath: confirmed.path }, { profile: targetProfile });
        await Promise.all([refresh({ quiet: true }), loadBackups(false)]);
      } else if (confirmed.action === "delete-backup") {
        await deleteConfirmedBackup(confirmed.path, confirmed.message, targetProfile);
      } else {
        setPage(action === "restart" ? "restart" : "module");
        await run({ action }, { profile: targetProfile });
      }
    });
  }

  async function deleteConfirmedBackup(path: string, name: string, targetProfile: Profile) {
    try {
      await invoke("delete_backup", { profile: targetProfile, path });
    } catch (error) {
      if (isUncertainResult(error)) recordUnknownOutcome("backups", error, targetProfile);
      throw error;
    }
    setNotice({ kind: "success", text: `Резервная копия удалена: ${name}` });
    await loadBackups(false);
  }

  function regenerateSelected() {
    if (selected.size === 0) return;
    return perform("regen-selected", async () => {
      await runClientOperation({ action: "regen", clientNames: [...selected] });
    });
  }

  function openClientEditor(client: string) {
    setNotice(null);
    setEditParameter("DNS");
    setEditValue("");
    setEditClient(client);
  }

  function openRenameEditor(client: string) {
    setNotice(null);
    setRenameEditor({ profile, client, name: "" });
  }

  function renameClient(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!renameEditor || !canSubmitRename) return;
    const { client, profile: targetProfile } = renameEditor;
    return perform("rename", async () => {
      const result = await runClientOperation({ action: "rename", client, newName: newClientName }, targetProfile);
      if (result?.success) setRenameEditor(null);
    });
  }

  function modifyClient(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editClient) return;
    return perform("modify", async () => {
      const result = await runClientOperation({ action: "modify", client: editClient, parameter: editParameter, value: editValue });
      if (result?.success) { setEditClient(null); setEditValue("") }
    });
  }

  function toggle(name: string) { setSelected(current => { const next = new Set(current); next.has(name) ? next.delete(name) : next.add(name); return next }) }
  const meta = pageMeta[page];
  const displayedNotice = pending ? { kind: "busy", text: "Операция выполняется…" } : notice;
  const backupsEmptyMessage = isPending("backups") ? "Загружаем резервные копии…" : "Резервные копии не найдены";
  const noticeIcon = displayedNotice?.kind === "success" ? "✓" : "!";
  const lastResultOutput = outputPage === page ? output : "Нет данных для этой страницы";

  function showTooltip(target: EventTarget | null) {
    const anchor = target instanceof Element ? target.closest<HTMLElement>("[data-tooltip]") : null;
    const text = anchor?.dataset.tooltip;
    if (!anchor || !text || anchor.matches(":disabled")) {
      setTooltip(null);
      return;
    }
    setTooltip(current => current?.anchor === anchor && current.text === text ? current : { anchor, text });
  }

  function positionTooltip(element: HTMLDivElement | null) {
    if (!element || !tooltip) return;
    const anchor = tooltip.anchor.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const inset = 8;
    const left = anchor.left + (anchor.width - width) / 2;
    const above = anchor.top - height - inset;
    const top = above >= inset ? above : anchor.bottom + inset;
    element.style.left = `${Math.max(inset, Math.min(left, window.innerWidth - width - inset))}px`;
    element.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - height - inset))}px`;
  }

  function closeClientEditMenuOnBlur(event: FocusEvent<HTMLButtonElement>) {
    const control = event.currentTarget.closest(".client-edit-control");
    if (!control?.contains(event.relatedTarget)) setClientEditMenu(null);
  }

  function closeClientEditMenuOnEscape(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "Escape" || !clientEditMenu) return;
    clientEditMenu.anchor.focus({ preventScroll: true });
    setClientEditMenu(null);
  }

  function positionClientEditMenu(element: HTMLFieldSetElement | null) {
    if (!element || !clientEditMenu) return;
    const anchor = clientEditMenu.anchor.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const gap = 6;
    const below = anchor.bottom + gap;
    const top = below + height > window.innerHeight - gap ? anchor.top - height - gap : below;
    element.style.left = `${Math.max(gap, Math.min(anchor.right - width, window.innerWidth - width - gap))}px`;
    element.style.top = `${Math.max(gap, top)}px`;
  }

  return <div className="app-shell"
    onPointerOver={event => { if (event.pointerType === "mouse") showTooltip(event.target); }}
    onPointerLeave={() => setTooltip(null)}
    onFocus={event => showTooltip(event.target)}
    onBlur={() => setTooltip(null)}
    onPointerDownCapture={event => {
      if (clientEditMenu && event.target instanceof Element && !event.target.closest(".client-edit-control")) {
        setClientEditMenu(null);
      }
    }}
    onClickCapture={() => setTooltip(null)}>
    <aside className="sidebar" inert={modalOpen}>
      <div className="brand"><span className="brand-mark">A</span><div><strong>AmneziaWG</strong><small>Manager{appVersion && ` · ${appVersion}`}</small></div></div>
      <nav>
        {(["overview", "clients", "stats", "backups", "check", "diagnose"] as Page[]).map((item, index) => <button key={item} className={`nav-item ${page === item ? "active" : ""}`} onClick={() => navigate(item)} aria-busy={isPending(item) || undefined}><span>{isPending(item) ? <i className="button-spinner" aria-hidden="true" /> : ["◫", "♙", "⌁", "↻", "✓", "◇"][index]}</span>{pageMeta[item].title}</button>)}
        {supportsNetwork && <button className={`nav-item ${page === "network" ? "active" : ""}`} onClick={() => navigate("network")} aria-busy={isPending("network") || undefined}><span>{isPending("network") ? <i className="button-spinner" aria-hidden="true" /> : "⇄"}</span>Настройки сети</button>}
        <div className="nav-separator" />
        <button className={`nav-item ${page === "module" ? "active" : ""}`} onClick={() => confirmRemote({ action: "repair-module", title: "Восстановить модуль?", message: "Будут проверены заголовки ядра, DKMS и сервис AmneziaWG." })} disabled={mutationDisabled}><span>⚒</span>Восстановить модуль</button>
        <button className={`nav-item ${page === "restart" ? "active" : ""}`} onClick={() => confirmRemote({ action: "restart", title: "Перезапустить сервис?", message: "Текущие VPN-соединения кратковременно прервутся." })} disabled={mutationDisabled}><span>↯</span>Перезапустить сервис</button>
      </nav>
      <div className="sidebar-bottom"><button className="nav-item" disabled={busy} aria-describedby={failedConnection ? "sidebar-connection" : undefined} onClick={() => setShowSettings(true)}><span>⚙</span> Подключение</button><div id="sidebar-connection" className={`connection ${connectionDotClass}`} data-tooltip={failedConnection || undefined}><i />{sidebarConnectionLabel}</div></div>
    </aside>

    <main className="content" inert={modalOpen}>
      <header><div><p className="eyebrow">{meta.eyebrow}</p><h1>{meta.title}</h1><p className="page-description">{meta.description}</p></div>
        <div className="header-actions">
          {(page === "overview" || page === "clients") && <ActionButton className="secondary" onClick={() => perform("refresh", async () => { await refresh(); })} disabled={busy || !connected} pending={isPending("refresh")} during="Обновляем…">↻ Обновить</ActionButton>}
          {(page === "check" || page === "diagnose") && <ActionButton className="secondary" onClick={() => navigate(page)} disabled={busy || !connected} pending={isPending(page)} during="Проверяем…">↻ Обновить</ActionButton>}
          {(page === "network" || page === "stats" || page === "backups") && <ActionButton className="secondary" onClick={() => navigate(page)} disabled={busy || !connected} pending={isPending(page)} during="Обновляем…">↻ Обновить</ActionButton>}
          {page === "clients" && <button className="primary" onClick={() => { setPsk(null); setNotice(null); setShowAdd(true) }} disabled={mutationDisabled}>＋ Добавить клиента</button>}
        </div>
      </header>

      {displayedNotice && <output className={`notice ${displayedNotice.kind}`}><span>{busy ? <i className="spinner" aria-hidden="true" /> : noticeIcon}</span><strong>{displayedNotice.text}</strong>{!busy && lastCommand && <small>{lastCommand}</small>}</output>}
      {recovery && <div className="notice warning recovery-notice" role="alert">
        <span>!</span><strong>Результат команды неизвестен: {recovery.message}. {recovery.checked
          ? "Состояние перечитано. Разрешайте повтор только после того, как убедитесь, что прежняя команда завершилась."
          : "Команда могла продолжить работу на сервере. Перечитайте состояние перед повтором."}</strong>
        <div className="recovery-actions">
          <ActionButton className="secondary" disabled={busy} pending={isPending("recover")} during="Перечитываем…" onClick={recoverServerState}>Перечитать состояние</ActionButton>
          {recovery.checked && <button className="secondary" disabled={busy} onClick={acknowledgeRecovery}>Разрешить повтор</button>}
        </div>
      </div>}

      {page === "clients" && !busy && operationResults.length > 0 && <section className="panel">
        <div className="panel-title"><h2>Результат операции</h2></div>
        <div className="table-wrap"><table>
          <thead><tr><th>Клиент</th><th>Результат</th></tr></thead>
          <tbody>{operationResults.map(row => <tr key={row.id}>
            <td>{row.name}</td><td>{operationStatuses.get(row.status) ?? `Неизвестный результат: ${row.status}`}</td>
          </tr>)}</tbody>
        </table></div>
      </section>}

      {page === "overview" && <>
        <section className="metrics"><article><span className={`metric-icon ${connecting ? "blue" : idleMetricColor}`}>{connecting ? "⟳" : idleMetricIcon}</span><div><small>Состояние</small><strong>{connectionStatus}</strong></div></article><article><span className="metric-icon blue">♙</span><div><small>Всего клиентов</small><strong>{clientsStale ? "—" : clients.length}</strong></div></article><article><span className="metric-icon violet">⌁</span><div><small>Активны сейчас</small><strong>{clientsStale ? "—" : activeCount}</strong></div></article></section>
        <section className="overview-grid"><button onClick={() => navigate("check")}><span>✓</span><div><strong>Проверить сервер</strong><small>Сервис, порт, firewall и forwarding</small></div></button><button onClick={() => navigate("stats")}><span>⌁</span><div><strong>Посмотреть статистику</strong><small>Трафик и последние подключения</small></div></button><button onClick={() => navigate("backups")}><span>↻</span><div><strong>Резервные копии</strong><small>Конфиги, ключи и сроки клиентов</small></div></button></section>
        <section className="panel server-card">
          <div className="panel-title"><div><h2>Текущее подключение</h2><p>Параметры активного SSH-сеанса</p></div></div>
          <dl>
            <div><dt>Сервер</dt><dd>{connecting ? "Подключение…" : serverLabel}</dd></div>
            <div><dt>Пользователь</dt><dd>{profile.user}</dd></div>
            <div><dt>Рабочая папка</dt><dd className="mono">{profileWorkDir(profile)}</dd></div>
            <div><dt>Скрипт</dt><dd className="mono">{profile.scriptPath.trim() || `${profileWorkDir(profile)}/manage_amneziawg.sh`}</dd></div>
            <div><dt>Версия скрипта</dt><dd>{serverVersions?.script_version ?? (connected ? "Не определена" : "—")}</dd></div>
            {libraryVersion && <div><dt>Версия библиотеки</dt><dd>
              {libraryVersion}
              {libraryUpdate && <> · <button type="button" className="library-update-link" onClick={() => {
                void openUrl(libraryUpdate.url).catch(() => setNotice({ kind: "error", text: "Не удалось открыть страницу релиза" }));
              }}>Доступна {libraryUpdate.version}</button></>}
            </dd></div>}
          </dl>
          {serverVersionsDiffer && <p className={`library-version-note${serverVersionSeriesDiffer ? " library-version-warning" : ""}`}>
            {serverVersionSeriesDiffer
              ? "Основные версии скрипта и библиотеки различаются. Проверьте совместимость файлов на сервере."
              : "Патч-версии скрипта и библиотеки различаются."}
          </p>}
        </section>
      </>}
      {page === "clients" && <section className="panel clients-panel"><div className="panel-title"><div><h2>Клиенты</h2><p>Устройства с доступом к VPN</p></div><div className="selection-actions">
          {clientSearchOpen ? <input id="client-table-search" className="table-search-input" type="search" autoFocus aria-label="Поиск клиентов по имени или IP" placeholder="Поиск по имени или IP" value={clientSearch} onChange={event => {
            const search = event.target.value;
            setClientSearch(search);
            const query = search.trim().toLowerCase();
            if (query) setSelected(current => new Set(clients.filter(client => current.has(client.name) && matchesClientSearch(client, query)).map(client => client.name)));
          }} /> : <>
            <button className="secondary" disabled={clientActionsDisabled || !clients.length} onClick={() => confirmRemote({ action: "regen-all", title: "Перегенерировать конфиги всех клиентов?", clientNames: clients.map(client => client.name), message: "Будут обновлены .conf, QR-коды и vpn:// URI клиентов из текущего списка. Новые файлы может потребоваться заново импортировать на устройства." })}>Перегенерировать все</button>
            {supportsRouteReset && <button className="secondary" disabled={clientActionsDisabled || !clients.length} onClick={confirmRouteReset}>Сбросить маршруты</button>}
          </>}
          <button type="button" className="secondary client-search-toggle" disabled={busy} aria-expanded={clientSearchOpen} aria-controls={clientSearchOpen ? "client-table-search" : undefined} onClick={() => {
            setClientSearchOpen(!clientSearchOpen);
            if (clientSearchOpen) setClientSearch("");
          }}>Поиск</button>
        </div></div>
          {clientsStale && connected && <output className="notice warning data-warning"><strong>Список клиентов не актуален. Обновите его, чтобы выполнять действия над клиентами.</strong></output>}
          {selected.size > 0 && <div className="client-selection-bar">
            <output>Выбрано: {selected.size}</output>
            <div className="selection-actions">
              <ActionButton className="secondary" disabled={clientActionsDisabled} pending={isPending("regen-selected")} during="Перевыпускаем…" onClick={regenerateSelected}>Перевыпустить конфиги</ActionButton>
              <button className="danger" disabled={clientActionsDisabled} onClick={() => confirmRemote({ action: "remove", title: "Удалить клиентов?", message: "Доступ к VPN для выбранных клиентов будет удалён.", clientNames: [...selected] })}>Удалить</button>
            </div>
          </div>}
          <div className="table-wrap"><table>
            <thead><tr><th></th>{(Object.keys(clientColumns) as (keyof typeof clientColumns)[]).map(column =>
              <SortableHeading key={column} column={column} sort={clientSort} onSort={changeClientSort} />
            )}<th className="client-expiry-heading">Срок действия</th><th></th></tr></thead>
            <tbody>{visibleClients.length ? visibleClients.map(client => <tr key={client.name}>
              <td><input type="checkbox" disabled={clientActionsDisabled} checked={selected.has(client.name)} onChange={() => toggle(client.name)} /></td>
              <td><strong>{client.name}</strong></td><td className="mono">{String(client.ip ?? "—")}</td><td className="mono">{String(client.client_ipv6 ?? client.clientIpv6 ?? "—")}</td>
              <td><span className="status">{String(client.status ?? "Нет данных")}</span></td>
              <td>{supportsExpiry ? <button className="row-action" disabled={clientActionsDisabled} aria-label={`Изменить срок действия: ${expiryText(client)}`} data-tooltip="Изменить срок действия" onClick={() => openExpiry(client)}>{expiryText(client)}</button> : expiryText(client)}</td>
              <td><div className="row-actions">
                <button className="row-action" disabled={busy || clientsStale} onClick={() => openClientFiles(client)}>Файлы</button>
                {supportsRename ? <div className="client-edit-control">
                  <button type="button" className="row-action client-edit-toggle" disabled={clientActionsDisabled}
                    onBlur={closeClientEditMenuOnBlur} onKeyDown={closeClientEditMenuOnEscape}
                    aria-expanded={clientEditMenu?.client === client.name}
                    aria-controls={clientEditMenu?.client === client.name ? "client-edit-menu" : undefined}
                    onClick={event => {
                      const anchor = event.currentTarget;
                      anchor.focus({ preventScroll: true });
                      setClientEditMenu(current => current?.anchor === anchor ? null : { client: client.name, anchor });
                    }}>Изменить
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m3 6 5 5 5-5" />
                    </svg>
                  </button>
                  {clientEditMenu?.client === client.name && <fieldset id="client-edit-menu" className="client-edit-menu" ref={positionClientEditMenu} aria-label={`Действия для клиента ${client.name}`}>
                    <button type="button" disabled={clientActionsDisabled} onMouseDown={event => event.preventDefault()} onBlur={closeClientEditMenuOnBlur} onKeyDown={closeClientEditMenuOnEscape} onClick={() => { setClientEditMenu(null); openClientEditor(client.name); }}>Изменить конфигурацию</button>
                    <button type="button" disabled={clientActionsDisabled} onMouseDown={event => event.preventDefault()} onBlur={closeClientEditMenuOnBlur} onKeyDown={closeClientEditMenuOnEscape} onClick={() => { setClientEditMenu(null); openRenameEditor(client.name); }}>Переименовать</button>
                  </fieldset>}
                </div> : <button className="row-action" disabled={clientActionsDisabled} onClick={() => openClientEditor(client.name)}>Изменить</button>}
              </div></td>
            </tr>) : <tr><td colSpan={7} className="empty">{clients.length ? "Клиенты не найдены" : "Нажмите «Обновить», чтобы загрузить клиентов"}</td></tr>}</tbody>
          </table></div>
        </section>}
      {page === "stats" && <section className="panel stats-panel">
        <div className="panel-title"><div><h2>Трафик клиентов</h2><p>Данные команды stats --json</p></div>
          <input className="table-search-input" type="search" aria-label="Поиск по имени клиента или IP в статистике" placeholder="Поиск по имени или IP" value={statsSearch} onChange={event => setStatsSearch(event.target.value)} />
        </div>
        {statsStale && connected && !isPending("stats") && <output className="notice warning data-warning"><strong>Актуальная статистика недоступна. Нажмите «Обновить».</strong></output>}
        <div className="table-wrap"><table>
          <thead><tr>{(Object.keys(statsColumns) as (keyof typeof statsColumns)[]).map(column =>
            <SortableHeading key={column} column={column} sort={statsSort} onSort={changeStatsSort} />
          )}</tr></thead>
          <tbody>{visibleStats.length ? visibleStats.map(row => <tr key={row.name}><td><strong>{row.name}</strong></td><td className="mono">{row.ip ?? "—"}</td><td>{bytes(row.rx)}</td><td>{bytes(row.tx)}</td><td>{row.last_handshake ? new Date(row.last_handshake * 1000).toLocaleString("ru-RU") : "Никогда"}</td><td><span className="status">{row.status ?? "Нет данных"}</span></td></tr>) : <tr><td className="empty" colSpan={6}>{isPending("stats") ? "Загружаем статистику…" : stats.length ? "Клиенты не найдены" : "Статистика отсутствует"}</td></tr>}</tbody>
        </table></div>
      </section>}
      {page === "backups" && <section className="panel backups-panel">
        <div className="panel-title"><div><h2>Резервные копии</h2><p>Архивы из каталога сервера</p></div>
          <ActionButton className="primary" disabled={mutationDisabled} pending={isPending("backup")} during="Создаём копию…" onClick={createBackup}>Создать копию</ActionButton>
        </div>
        <div className="backup-list">{backups.length ? backups.map(item => {
          const downloading = isPending("download-backup", item.path);
          return <article key={item.path} className={downloading ? "downloading" : ""}>
            <span className="backup-icon">↻</span><div><strong>{item.name}</strong><small>{bytes(item.size)} · {new Date(item.modifiedAt * 1000).toLocaleString("ru-RU")}</small>{downloading && <span className="download-progress"><i /></span>}</div>
            <div className="backup-actions">
              <ActionButton className="secondary" disabled={busy} pending={downloading} during="Скачиваем…" onClick={() => downloadBackup(item)}>Скачать</ActionButton>
              <button className="secondary" disabled={mutationDisabled} onClick={() => confirmRemote({ action: "restore", title: "Восстановить эту копию?", message: item.name, path: item.path })}>Восстановить</button>
              <button className="danger" disabled={mutationDisabled} onClick={() => confirmRemote({ action: "delete-backup", title: "Удалить резервную копию?", message: item.name, path: item.path })}>Удалить</button>
            </div>
          </article>;
        }) : null}
          {!backups.length && backupError && <div className="inline-error" role="alert"><strong>Не удалось загрузить резервные копии</strong><pre>{backupError}</pre></div>}
          {!backups.length && !backupError && <div className="empty">{backupsEmptyMessage}</div>}</div>
      </section>}
      {page === "network" && <NetworkSettings status={networkStatus} busy={mutationDisabled} supportsBlockRu={supportsBlockRu}
        updatingBlock={isPending("block-ru-update")} onChange={confirmNetworkChange}
        onUpdateBlock={() => perform("block-ru-update", () => applyNetworkChange({ action: "block-ru", blockRuAction: "update" }))} />}
      {page === "check" && <section className="panel result-panel">
        <div className="panel-title"><h2>Состояние сервера</h2></div>
        {isPending("check") && <output className="health-grid">Проверяем сервер…</output>}
        {!isPending("check") && serverHealth && <ServerHealthDetails health={serverHealth} versions={serverVersions} />}
        {!isPending("check") && !serverHealth && <p className="health-grid">Нет данных о состоянии сервера.</p>}
        {!busy && outputPage === "check" && <details className="health-details"><summary>Вывод проверки</summary><pre>{output}</pre></details>}
      </section>}
      {(page === "diagnose" || page === "module" || page === "restart") && <section className="panel result-panel">
        <div className="panel-title">
          <div>
            <h2>Ответ сервера</h2>
            {outputPage === page && lastCommand
              ? page !== "diagnose" && <p>{lastCommand}</p>
              : <p>Команда ещё не запускалась</p>}
          </div>
          {busy && <i className="spinner dark" />}
        </div>
        <pre>{busy ? "Ожидаем ответ сервера…" : lastResultOutput}</pre>
      </section>}
    </main>

    {showSettings && <div className="modal-backdrop connection-backdrop" inert={!!confirmation}><form className="modal connection-modal" onSubmit={e => { e.preventDefault(); void connect() }}>
      <div className="connection-body">
        <div className="modal-head"><div><p className="eyebrow">SSH</p><h2>Подключение к серверу<button type="button" className={`default-star ${isDefaultProfile ? "filled" : ""}`} disabled={busy || (!isDefaultProfile && !connectionIsSaved)} aria-label={defaultProfileAction} data-tooltip={defaultProfileAction} onClick={toggleDefaultProfile}>{isDefaultProfile ? "★" : "☆"}</button></h2></div>{(connected || connecting) && <button type="button" className="icon-button" aria-label="Закрыть" onClick={() => setShowSettings(false)}>×</button>}</div>
        {savedProfiles.length > 0 && <div className="profile-picker"><label>Сохранённый профиль{" "}
          <select disabled={busy} value={selectedSavedProfile?.id ?? ""} onChange={e => loadProfile(e.target.value)}>
            <option value="">Выберите сервер</option>
            {savedProfiles.map(item => <option key={item.id} value={item.id}>{item.name} — {item.host}{item.id === defaultProfileId ? " · По умолчанию" : ""}</option>)}
          </select>
        </label></div>}
        {connectionError && <div className="inline-error" role="alert"><pre>{connectionError}</pre></div>}
        {profileError && <div className="inline-error" role="alert">{profileError}</div>}
        <label>Название профиля<input disabled={busy} value={profileName} onChange={e => setProfileName(e.target.value)} /></label>
        <label>Адрес сервера<input disabled={busy} required placeholder="vpn.example.com или 203.0.113.10" value={draftProfile.host} onChange={e => setDraftProfile({ ...draftProfile, host: e.target.value })} /></label>
        <div className="form-row"><label>Пользователь<input disabled={busy} required value={draftProfile.user} onChange={e => setDraftProfile({ ...draftProfile, user: e.target.value, useSudo: e.target.value !== "root" })} /></label><label>Порт<input disabled={busy} type="number" min="1" max="65535" value={draftProfile.port} onChange={e => setDraftProfile({ ...draftProfile, port: Number(e.target.value) })} /></label></div>
        <div className="key-choice"><label>Путь к приватному ключу<input disabled={busy} placeholder="/Users/name/.ssh/id_ed25519" value={draftProfile.identityFile} onChange={e => setDraftProfile({ ...draftProfile, identityFile: e.target.value, privateKey: e.target.value ? "" : draftProfile.privateKey })} /></label><span>или</span><label>Вставить приватный ключ<textarea disabled={busy} rows={5} placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----'} value={draftProfile.privateKey} onChange={e => setDraftProfile({ ...draftProfile, privateKey: e.target.value, identityFile: e.target.value ? "" : draftProfile.identityFile })} /></label></div>
        <div className="connection-path-field">
          <label>Рабочая папка<input disabled={busy} placeholder={defaultWorkDir} aria-describedby="work-dir-hint" value={draftProfile.workDir ?? ""} onChange={e => setDraftProfile({ ...draftProfile, workDir: e.target.value })} /></label>
          <p id="work-dir-hint">Укажите папку из <code>--conf-dir</code>. Если флаг не использовали, оставьте поле пустым.</p>
        </div>
        <div className="connection-path-field">
          <label>Путь к скрипту (необязательно)<input disabled={busy} placeholder={`${profileWorkDir(draftProfile)}/manage_amneziawg.sh`} aria-describedby="script-path-hint" value={draftProfile.scriptPath} onChange={e => setDraftProfile({ ...draftProfile, scriptPath: e.target.value })} /></label>
          <p id="script-path-hint">Только если скрипт переименовали или он лежит вне рабочей папки.</p>
        </div>
        <label className="check"><input type="checkbox" disabled={busy} checked={draftProfile.useSudo} onChange={e => setDraftProfile({ ...draftProfile, useSudo: e.target.checked })} /> Выполнять через sudo без запроса пароля</label>
        {!preferredProfile && !connectionIsSaved && <p className="hint">Для автоподключения сохраните профиль с путём к SSH-ключу. Если профилей несколько, отметьте нужный звездой.</p>}
      </div>
      <div className="connection-footer">
        <button type="button" className="danger" disabled={busy || !selectedSavedProfile} onClick={() => {
          if (selectedSavedProfile) setConfirmation({ action: "delete-profile", id: selectedSavedProfile.id, title: "Удалить профиль?", message: `${selectedSavedProfile.name} — ${selectedSavedProfile.host}` });
        }}>Удалить</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => saveProfile(true)}>{savingProfile ? "Сохранено" : "Сохранить профиль"}</button>
        <ActionButton className="primary" disabled={busy} pending={isPending("connect")} during="Подключаемся…">Подключиться</ActionButton>
      </div>
    </form></div>}

    {showAdd && <div className="modal-backdrop"><form className="modal small client-name-modal" onSubmit={addClients}>
      <div className="modal-head"><h2>Добавить клиентов</h2><button type="button" className="icon-button" aria-label="Закрыть" onClick={() => setShowAdd(false)}>×</button></div>
      <label>Имена{" "}<input ref={focusDialogInput} required disabled={busy} placeholder="iphone macbook family" value={newNames} onChange={e => setNewNames(e.target.value)} /><span className="hint">{clientNameHint} Разделяйте имена пробелом или запятой.</span></label>
      {newClientNames.some(name => name.length > 15) && <p className="modal-note">{androidClientNameWarning}</p>}
      <label>Срок действия
        <input disabled={busy} pattern={clientDurationPattern.source} placeholder="Например, 7d" value={expires} onChange={event => setExpires(event.target.value)} aria-invalid={!validAddDuration || undefined} />
        <span className="hint">Пустое поле — без срока. {clientDurationHint}</span>
      </label>
      {supportsAddRoutes && <label>Маршруты (AllowedIPs)<input disabled={busy} value={allowedIps} onChange={e => setAllowedIps(e.target.value)} placeholder="192.0.2.0/24, 2001:db8::/32" /><span className="hint">Оставь пустым, чтобы использовать глобальные маршруты сервера.</span></label>}
      <label className="check">
        <input type="checkbox" checked={usePresharedKey} disabled={busy || !serverVersions} onChange={e => setPsk(e.target.checked)} /> PresharedKey
      </label>
      {!serverVersions && <p className="hint">Версия скрипта не определена. Применится настройка сервера.</p>}
      {hasDefaultPresharedKey && usePresharedKey && <p className="hint">Применится настройка сервера. Обычно PresharedKey включён.</p>}
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={!canAddClients} pending={isPending("add")} during="Добавляем…">Добавить</ActionButton>
    </form></div>}

    {expiryEditor && <div className="modal-backdrop"><form className="modal small" onSubmit={saveExpiry}>
      <div className="modal-head"><div><p className="eyebrow">{expiryEditor.client}</p><h2>Срок действия</h2></div><button type="button" className="icon-button" aria-label="Закрыть" onClick={() => setExpiryEditor(null)}>×</button></div>
       <output className="modal-note">{isPending("expiry-read") ? "Запрашиваем текущий срок…" : `Текущий срок: ${expiryText(expiryEditor.current)}`}</output>
      <label>Действие<select disabled={busy} value={expiryEditor.action} onChange={e => setExpiryEditor({ ...expiryEditor, action: e.target.value as ExpiryAction })}>
        <option value="set">Задать срок от текущего момента</option><option value="extend" disabled={!canExtendExpiry}>Продлить</option><option value="clear">Снять ограничение по сроку</option>
      </select></label>
      {expiryEditor.action !== "clear" && <label>Длительность<input disabled={busy} required pattern={clientDurationPattern.source} placeholder="Например, 7d" value={expiryEditor.duration} onChange={e => setExpiryEditor({ ...expiryEditor, duration: e.target.value })} /><span className="hint">{clientDurationHint}</span></label>}
      <p className="hint">Ключи и конфиг клиента останутся прежними.</p>
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={busy} pending={isPending("expiry")} during="Сохраняем…">Сохранить</ActionButton>
    </form></div>}

    {editClient && <div className="modal-backdrop"><form className="modal small" onSubmit={modifyClient}>
      <div className="modal-head"><div><p className="eyebrow">{editClient}</p><h2>Изменить конфигурацию</h2></div><button type="button" className="icon-button" aria-label="Закрыть" onClick={() => setEditClient(null)}>×</button></div>
      <label>Параметр<select disabled={busy} value={editParameter} onChange={e => setEditParameter(e.target.value)}><option>DNS</option><option>Endpoint</option><option>AllowedIPs</option><option>PersistentKeepalive</option></select></label>
      <label>Новое значение{" "}<input disabled={busy} ref={focusDialogInput} required placeholder={editValuePlaceholders.get(editParameter) ?? "Значение"} value={editValue} onChange={e => setEditValue(e.target.value)} /></label>
      <p className="modal-note">После изменения скрипт автоматически обновит QR-код и vpn:// URI.</p>
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={busy} pending={isPending("modify")} during="Сохраняем…">Сохранить</ActionButton>
    </form></div>}

    {renameEditor && <div className="modal-backdrop"><form className="modal small client-name-modal" onSubmit={renameClient} role="dialog" aria-modal="true" aria-labelledby="rename-title">
      <div className="modal-head">
        <div><p className="eyebrow">{renameEditor.client}</p><h2 id="rename-title">Переименовать клиента</h2></div>
        <button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={() => setRenameEditor(null)}>×</button>
      </div>
      <p className="modal-note">SSH: {renameEditor.profile.user}@{renameEditor.profile.host}:{renameEditor.profile.port}</p>
      <label>Новое имя{" "}
        <input autoFocus required disabled={busy} value={renameEditor.name} onChange={event => setRenameEditor({ ...renameEditor, name: event.target.value })} />
        <span className="hint">Имя должно отличаться от текущего. {clientNameHint}</span>
      </label>
      {newClientName.length > 15 && <p className="modal-note">{androidClientNameWarning}</p>}
      <p className="modal-note">Ключи, IP и подключение сохранятся. Название уже импортированного туннеля на устройстве не изменится.</p>
      {!busy && notice?.kind === "error" && <p className="inline-error" role="alert">{notice.text}</p>}
      <ActionButton className="primary full" disabled={!canSubmitRename} pending={isPending("rename")} during="Переименовываем…">Переименовать</ActionButton>
    </form></div>}

    {clientFiles && <div className="modal-backdrop"><div className={`modal ${qrPreview ? "qr-preview-modal" : "files-modal"}`} role="dialog" aria-modal="true" aria-labelledby="client-files-title" onKeyDown={event => {
      if (event.key === "Escape" && qrPreview) setQrPreview(null);
    }}>
      <div className="modal-head"><div><p className="eyebrow">{clientFiles.client}</p><h2 id="client-files-title">{qrPreview?.label ?? "Файлы клиента"}</h2></div><button key={qrPreview ? "close-qr" : "close-files"} type="button" className="icon-button" autoFocus={!!qrPreview} aria-label={qrPreview ? "Вернуться к файлам" : "Закрыть"} onClick={() => qrPreview ? setQrPreview(null) : setClientFiles(null)}>×</button></div>
      {qrPreview && <div className="qr-preview">
        <img src={`data:image/png;base64,${qrPreview.file.base64}`} alt={qrPreview.label} />
        <ActionButton className="secondary" disabled={busy} pending={isPending("save-file", qrPreview.file.name)} during={saveProgress} onClick={() => saveClientFile(qrPreview.file)}>{savedFile?.name === qrPreview.file.name ? "Сохранено" : "Сохранить PNG"}</ActionButton>
      </div>}
      {!qrPreview && filesBusy && <output className="files-loading"><i className="spinner dark" aria-hidden="true" />Получаем файлы с сервера…</output>}
      {!qrPreview && !filesBusy && (
        ([["conf", "qr"], ["vpnuri", "vpnqr"]] as const).map(([textKind, qrKind]) => {
          const textArtifact = clientFiles.artifacts.find(artifact => artifact.kind === textKind);
          const qrArtifact = clientFiles.artifacts.find(artifact => artifact.kind === qrKind);
          const config = textArtifact?.result.status === "fulfilled" ? textArtifact.result.value : null;
          const qr = qrArtifact?.result.status === "fulfilled" ? qrArtifact.result.value.file : null;
          if (!textArtifact && !qrArtifact) return null;

          return <div className="file-texts" key={textKind}>
              <section><div>
                <strong>{textKind === "conf" && config ? config.file.name : textArtifact?.label}</strong>
                {config && <>
                  <ActionButton disabled={busy} pending={isPending("copy-file", config.file.name)} during="Копируем…" onClick={() => copyClientFile(config.file, config.text)}>{copiedFile?.name === config.file.name ? "Скопировано" : "Копировать"}</ActionButton>
                  <ActionButton disabled={busy} pending={isPending("save-file", config.file.name)} during={saveProgress} onClick={() => saveClientFile(config.file)}>{savedFile?.name === config.file.name ? "Сохранено" : "Сохранить"}</ActionButton>
                </>}
                {qr && qrArtifact && <button type="button" disabled={busy} onClick={() => setQrPreview({ label: qrArtifact.label, file: qr })}>Показать QR</button>}
                {qrArtifact?.result.status === "rejected" && <span className="qr-unavailable">QR недоступен</span>}
              </div>
              {config && <pre>{config.text}</pre>}
              {textArtifact?.result.status === "rejected" && <ClientFileError label={textArtifact.label} reason={textArtifact.result.reason} />}
              {qrArtifact?.result.status === "rejected" && <ClientFileError label={qrArtifact.label} reason={qrArtifact.result.reason} />}
            </section>
          </div>;
        })
      )}
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      {savedFile && <div className="saved-file"><span>✓</span><div><strong>Файл сохранён</strong><small>{savedFile.path}</small></div><button className="secondary" disabled={busy} onClick={() => revealItemInDir(savedFile.path)}>Показать в Finder</button></div>}
    </div></div>}

    {confirmation && <div className="modal-backdrop"><div className="modal small" role="alertdialog" aria-modal="true" aria-labelledby="confirmation-title" aria-describedby="confirmation-details" onKeyDown={event => {
      if (event.key === "Escape") setConfirmation(null);
    }}>
      <div className="confirm-icon" aria-hidden="true">!</div>
      <div className="confirm-copy">
        <h2 id="confirmation-title">{confirmation.title}</h2>
        <div id="confirmation-details">
          {"profile" in confirmation && <p>SSH: <strong>{confirmation.profile.user}@{confirmation.profile.host}:{confirmation.profile.port}</strong></p>}
          <p>{confirmation.message}</p>
          {"clientNames" in confirmation && <p className="confirmation-clients">Клиенты: {confirmation.clientNames.join(", ")}</p>}
        </div>
      </div>
      <div className="confirm-actions"><button type="button" className="secondary" autoFocus onClick={() => setConfirmation(null)}>Отмена</button><button type="button" className="danger solid" onClick={executeConfirmation}>Продолжить</button></div>
    </div></div>}
    {tooltip && <div className="app-tooltip" role="tooltip" ref={positionTooltip}>{tooltip.text}</div>}
  </div>
}

export default App
