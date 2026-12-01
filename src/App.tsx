import { type ButtonHTMLAttributes, FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import "./App.css";

type Profile = { host: string; port: number; user: string; identityFile: string; privateKey: string; useSudo: boolean; scriptPath: string };
type ClientStatus = { status?: string; status_code?: string };
type ClientExpiry = { expires_at?: number | null; expires_at_error?: string | null; expiry_display?: string };
type Client = ClientStatus & ClientExpiry & { name: string; ip?: string; client_ipv6?: string; clientIpv6?: string };
type ExpiryAction = "set" | "extend" | "clear";
type ExpiryEditor = { client: string; current: ClientExpiry; action: ExpiryAction; duration: string };
type ClientOperationResult = { name: string; status: string };
type BlockRuReport = { command: "block-ru"; enabled: boolean; in_force: boolean; active: boolean; rule: boolean; rule_first: boolean; networks: number; changed: boolean };
type NetworkReport = BlockRuReport
  | { command: "port"; old: number; new: number; changed: boolean; init_synced: boolean | null; regenerated: number | null; failed: number | null }
  | { command: "exit-ip"; exit_ip: string; changed: boolean };
type NetworkChange = { action: "port"; listenPort: number } | { action: "exit-ip"; exitIp: string } | { action: "block-ru"; blockRuAction: "on" | "off" };
type NetworkStatus = { port: number | null; portError: string | null; exitIp: string | null; exitIpOnInterface: boolean | null; block: BlockRuReport | null; blockError: string | null; output: string };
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
};
type Result = { success: boolean; exitCode: number; stdout: string; stderr: string; displayCommand: string; report: ManageReport | null; health: ServerHealth | null };
type ServerVersions = { script_version: string; common_version: string | null };
type ServerHealth = {
  service: { unit: string; active: boolean };
  interface: { name: string; present: boolean; mtu: number | null; addresses: string[] };
  port: { number: number; listening: boolean; source: string | null; init_mismatch: boolean | null };
  module: { loaded: boolean; version: string | null };
  clients: { total: number };
  firewall: { ufw_active: boolean; port_allowed: boolean };
  protocol: string | null;
  protocol_error: string | null;
  versions: ServerVersions | null;
  exit_ip: { address: string; on_interface: boolean } | null;
};
type Page = "overview" | "clients" | "stats" | "backups" | "check" | "diagnose" | "module" | "restart" | "network";
type Confirmation =
  | { action: "restart" | "repair-module" | "remove" | "restore" | "delete-backup" | "regen-all" | "delete-profile"; title: string; message: string; payload?: string }
  | { action: "reset-routes"; title: string; message: string; clientNames?: string[] }
  | (NetworkChange & { title: string; message: string });
type PendingAction = Page | Confirmation["action"] | "connect" | "refresh" | "add" | "modify" | "expiry-read" | "expiry" | "regen-selected" | "backup" | "client-files" | "download-backup" | "copy-file" | "save-file" | "block-ru-update" | "delete-profile";
type StatRow = ClientStatus & { name: string; ip?: string; rx: number; tx: number; last_handshake?: number };
type Backup = { name: string; path: string; size: number; modifiedAt: number };
type RemoteFile = { name: string; mimeType: string; base64: string };
type ClientArtifact = {
  kind: "conf" | "qr" | "vpnuri" | "vpnqr";
  label: string;
  image: boolean;
  result: PromiseSettledResult<{ file: RemoteFile; text: string }>;
};
type SavedProfile = Omit<Profile, "privateKey"> & { id: string; name: string };

const initialProfile: Profile = { host: "", port: 22, user: "root", identityFile: "", privateKey: "", useSudo: false, scriptPath: "/root/awg/manage_amneziawg.sh" };
const defaultProfileStorageKey = "amneziawg.defaultProfile";
const clientArtifactTypes = [
  { kind: "conf", label: "Конфигурация (.conf)", image: false },
  { kind: "qr", label: "QR для AmneziaWG", image: true },
  { kind: "vpnuri", label: "Ссылка vpn://", image: false },
  { kind: "vpnqr", label: "QR для Amnezia VPN (vpn://)", image: true },
] as const;
const emptyNetworkStatus: NetworkStatus = { port: null, portError: null, exitIp: null, exitIpOnInterface: null, block: null, blockError: null, output: "" };
const networkActions = new Set(["port", "exit-ip", "block-ru"]);
const jsonResultActions = new Set(["add", "remove", "regen", "modify", "backup", "restore", "check", "restart", "repair-module", "expiry", ...networkActions]);
const pageMeta: Record<Page, { eyebrow: string; title: string; description: string }> = {
  overview: { eyebrow: "СЕРВЕР AMNEZIAWG", title: "Управление VPN", description: "Состояние сервера и клиенты" },
  clients: { eyebrow: "УПРАВЛЕНИЕ ДОСТУПОМ", title: "Клиенты", description: "Устройства с доступом к VPN" },
  stats: { eyebrow: "ТРАФИК", title: "Статистика", description: "Ответ команды stats" },
  backups: { eyebrow: "ЗАЩИТА ДАННЫХ", title: "Резервные копии", description: "Создание резервной копии конфигурации" },
  check: { eyebrow: "СОСТОЯНИЕ", title: "Проверка сервера", description: "Сервис, интерфейс, порт и настройки" },
  diagnose: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Диагностика", description: "Расширенная самопроверка AmneziaWG" },
  module: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Модуль AmneziaWG", description: "Результат восстановления модуля ядра" },
  restart: { eyebrow: "ОБСЛУЖИВАНИЕ", title: "Перезапуск", description: "Результат перезапуска сервиса" },
  network: { eyebrow: "СЕТЬ", title: "Настройки сети", description: "UDP-порт VPN, адрес выхода и правила доступа" },
};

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
  if (!versions) return false;
  const [installedMajor, installedMinor, installedPatch] = versions.script_version.split(".").map(Number);
  if (installedMajor !== major) return installedMajor > major;
  if (installedMinor !== minor) return installedMinor > minor;
  return installedPatch >= patch;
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

function describeOperation(result: Result, expectsJson: boolean): string {
  if (result.health) return result.success ? "Проверка завершена: проблем не обнаружено" : "Проверка завершена: обнаружены проблемы";
  const network = result.report?.network;
  if (network?.command === "port") {
    if (network.changed && !result.success) return `UDP-порт уже изменён на ${network.new}, но не все конфиги перевыпущены. С ошибкой: ${network.failed ?? "неизвестно"}.`;
    if (result.success && network.changed) return `UDP-порт изменён на ${network.new}. Перевыпущено конфигов: ${network.regenerated ?? "—"}.`;
    if (result.success) return network.init_synced ? `Порт ${network.new} записан в awgsetup_cfg.init.` : `UDP-порт остался прежним: ${network.new}.`;
  }
  if (network?.command === "exit-ip" && result.success) {
    return network.exit_ip ? `Адрес выхода: ${network.exit_ip}.` : "Отдельный адрес выхода выключен.";
  }
  if (result.success) return "Операция успешно выполнена";
  const report = result.report;
  const messages = [report?.error || (expectsJson && !report
    ? `Нет JSON-отчёта от сервера (код ${result.exitCode})`
    : `Ошибка выполнения, код ${result.exitCode}`)];
  if (report?.rolled_back === true) {
    if (report.rollback_complete === false) messages.push("Откат неполный");
    else if (report.rollback_complete === true) messages.push("Откат выполнен полностью");
    else messages.push("Откат выполнен, его полнота неизвестна");
  } else if (report?.rolled_back === false) {
    messages.push("Откат не выполнялся");
  }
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
  const binary = atob(base64); const bytes = Uint8Array.from(binary, c => c.charCodeAt(0)); return new TextDecoder().decode(bytes);
}

function decodeBytes(base64: string): Uint8Array {
  const binary = atob(base64); return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function explainConnectionError(message: string): string {
  if (message.includes("Connection refused")) return `${message}\n\nПорт SSH отклонил соединение. Проверьте sshd, UFW/Fail2Ban и доступность порта 22 у провайдера.`;
  if (message.includes("Permission denied")) return `${message}\n\nСервер доступен, но ключ или пользователь не прошли авторизацию.`;
  if (message.includes("timed out")) return `${message}\n\nСервер или firewall не отвечает на SSH-подключение.`;
  return message;
}

function ActionButton({ pending, during, disabled, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { pending: boolean; during: string }) {
  return <button {...props} disabled={disabled || pending} aria-busy={pending || undefined}>
    {pending ? <><i className="button-spinner" aria-hidden="true" />{during}</> : children}
  </button>;
}

function ServerHealthPanel({ health, versions, output }: { health: ServerHealth; versions: ServerVersions | null; output: string }) {
  const { service, port, module, firewall } = health;
  const portSource = port.source === "listen_port" ? "ListenPort" : port.source === "init" ? "awgsetup_cfg.init" : null;
  const info = [
    ["SSH", "Доступен"],
    ["Сервис", `${service.active ? "Активен" : "Неактивен"} · ${service.unit}`],
    ["Интерфейс", health.interface.present ? `${health.interface.name}${health.interface.mtu ? ` · MTU ${health.interface.mtu}` : ""}` : "Отсутствует"],
    ["Адреса интерфейса", health.interface.addresses.join(", ") || "—"],
    ["UDP-порт", port.number ? `${port.number} · ${port.listening ? "прослушивается" : "не прослушивается"}` : "Не определён"],
    ["Источник порта", portSource ?? "—"],
    ["Модуль ядра", module.loaded ? `Загружен${module.version ? ` · ${module.version}` : ""}` : "Не загружен"],
    ["UFW", firewall.ufw_active ? (port.number ? (firewall.port_allowed ? "Порт разрешён" : "Порт не разрешён") : "Включён") : "Выключен"],
    ["Клиенты", health.clients.total],
    ["Поколение протокола", health.protocol_error ? "Не удалось прочитать" : health.protocol ?? "—"],
    ["Версия скрипта", versions?.script_version ?? "—"],
    ["Версия библиотеки", versions?.common_version ?? "—"],
  ];
  if (health.exit_ip) info.push(["Адрес выхода", health.exit_ip.address]);
  return <section className="panel result-panel">
    <div className="panel-title"><h2>Состояние сервера</h2></div>
    <dl className="health-grid">{info.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {port.init_mismatch && <p className="health-warning">Настройка порта в awgsetup_cfg.init отсутствует или не совпадает с ListenPort.</p>}
    {health.exit_ip?.on_interface === false && <p className="health-warning">Настроенный адрес выхода отсутствует на сетевых интерфейсах сервера.</p>}
    <details className="health-details"><summary>Вывод проверки</summary><pre>{output}</pre></details>
  </section>;
}

function NetworkSettings({ status, busy, supportsBlockRu, updatingBlock, onChange, onUpdateBlock }: {
  status: NetworkStatus;
  busy: boolean;
  supportsBlockRu: boolean;
  updatingBlock: boolean;
  onChange: (change: NetworkChange) => void;
  onUpdateBlock: () => void;
}) {
  const [port, setPort] = useState("");
  const [exitIp, setExitIp] = useState("");
  const block = status.block;
  return <>
    <section className="panel network-panel">
      <div className="panel-title"><div><h2>UDP-порт VPN</h2><p>Порт, указанный в конфигурации сервера</p></div></div>
      <div className="network-panel-body">
        <p>Текущий порт: <strong>{status.port === 0 ? "Не определён" : status.port ?? "—"}</strong></p>
        {status.portError && <p className="inline-error">{status.portError}</p>}
        <form className="network-form" onSubmit={event => { event.preventDefault(); onChange({ action: "port", listenPort: Number(port) }); }}>
          <label>Новый порт<input disabled={busy} type="number" min="1" max="65535" required value={port} onChange={event => setPort(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>Изменить порт</button>
        </form>
      </div>
    </section>
    <section className="panel network-panel">
      <div className="panel-title"><div><h2>Адрес выхода</h2><p>Отдельный IPv4, с которого трафик клиентов выходит в интернет</p></div></div>
      <div className="network-panel-body">
        <p>Текущий адрес: <strong>{status.exitIp === null ? (busy ? "—" : "Не удалось определить") : status.exitIp || "Отдельный адрес не настроен"}</strong></p>
        {status.exitIpOnInterface === false && <p className="inline-error">Настроенный адрес отсутствует на сетевых интерфейсах сервера.</p>}
        <p>Адрес должен быть назначен внешнему интерфейсу сервера.</p>
        <form className="network-form" onSubmit={event => { event.preventDefault(); onChange({ action: "exit-ip", exitIp: exitIp.trim() }); }}>
          <label>IPv4-адрес<input disabled={busy} required placeholder="203.0.113.7" value={exitIp} onChange={event => setExitIp(event.target.value)} /></label>
          <button className="secondary" disabled={busy || !exitIp.trim()}>Задать адрес</button>
          {status.exitIp && <button className="secondary" type="button" disabled={busy} onClick={() => onChange({ action: "exit-ip", exitIp: "off" })}>Выключить</button>}
        </form>
      </div>
    </section>
    {supportsBlockRu && <section className="panel network-panel">
      <div className="panel-title"><div><h2>Доступ к российским IPv4-адресам</h2><p>Запрет исходящего трафика клиентов VPN в российские IPv4-сети</p></div></div>
      <div className="network-panel-body">
        <p>Запрет: <strong>{block ? (block.in_force ? "Действует" : block.enabled ? "Включён, но не действует" : "Выключен") : "Состояние неизвестно"}</strong></p>
        {block && <p>Сетей в списке: {block.networks} · Служба: {block.active ? "активна" : "неактивна"} · Правило: {block.rule ? (block.rule_first ? "в приоритете" : "может быть обойдено предыдущими правилами") : "отсутствует"}</p>}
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
  const [profile, setProfile] = useState(initialProfile);
  const [clients, setClients] = useState<Client[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState<Page>("overview");
  const [pending, setPending] = useState<{ action: PendingAction; item?: string } | null>(null);
  const operationRunning = useRef(false);
  const startupProfile = useRef<Profile | null>(null);
  const [server, setServer] = useState<{ profile: Profile; versions: ServerVersions | null } | null>(null);
  const [output, setOutput] = useState("Выберите операцию в меню слева.");
  const [lastCommand, setLastCommand] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error" | "warning"; text: string } | null>(null);
  const [operationResults, setOperationResults] = useState<ClientOperationResult[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [newNames, setNewNames] = useState("");
  const [expires, setExpires] = useState("");
  const [allowedIps, setAllowedIps] = useState("");
  const [expiryEditor, setExpiryEditor] = useState<ExpiryEditor | null>(null);
  const [serverHealth, setServerHealth] = useState<ServerHealth | null>(null);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus>(emptyNetworkStatus);
  const [psk, setPsk] = useState<boolean | null>(null);
  const [editClient, setEditClient] = useState<string | null>(null);
  const [editParameter, setEditParameter] = useState("DNS");
  const [editValue, setEditValue] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [stats, setStats] = useState<StatRow[]>([]);
  const [backups, setBackups] = useState<Backup[]>([]);
  const [backupError, setBackupError] = useState("");
  const [savedProfiles, setSavedProfiles] = useState<SavedProfile[]>([]);
  const [defaultProfileId, setDefaultProfileId] = useState<string | null>(null);
  const [profileName, setProfileName] = useState("Мой сервер");
  const [clientFiles, setClientFiles] = useState<{ client: string; artifacts: ClientArtifact[] } | null>(null);
  const [copiedFile, setCopiedFile] = useState<{ name: string } | null>(null);
  const [savedFile, setSavedFile] = useState<{ name: string; path: string } | null>(null);
  const [writingFile, setWritingFile] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);

  useEffect(() => {
    if (isTauri()) {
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
      const stored = (Array.isArray(parsed) ? parsed as SavedProfile[] : []).filter(item =>
        item && typeof item.id === "string" && typeof item.name === "string" && typeof item.host === "string"
      );
      setSavedProfiles(stored);
      const preferredId = localStorage.getItem(defaultProfileStorageKey);
      const preferred = stored.find(item => item.id === preferredId && item.identityFile);
      setDefaultProfileId(preferred?.id ?? null);
      const lastId = localStorage.getItem("amneziawg.lastProfile");
      const initial = preferred ?? stored.find(item => item.id === lastId) ?? stored[0];
      if (initial) {
        const { id: _id, name, ...rest } = initial;
        const initialSelection = { ...rest, privateKey: "" };
        setProfile(initialSelection);
        setProfileName(name);
        if (preferred && isTauri()) {
          startupProfile.current = initialSelection;
          return;
        }
      }
    } catch { /* повреждённые локальные настройки игнорируются */ }
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (startupProfile.current !== profile) return;
    startupProfile.current = null;
    if (isTauri()) void connect();
  });

  const activeCount = useMemo(() => clients.filter(client => client.status_code === "active" ||
    (!client.status_code && ["Активен", "Active", "active"].includes(client.status ?? ""))).length, [clients]);
  const connected = server?.profile === profile;
  const connecting = pending?.action === "connect";
  const connectionStatus = connected ? "Подключён" : connecting ? "Подключение…" : "Нет связи";
  const connectionDotClass = connected ? "online" : connecting ? "connecting" : "";
  const serverVersions = connected ? server.versions : null;
  const hasDefaultPresharedKey = supportsVersion(serverVersions, 6, 3);
  const usePresharedKey = psk ?? hasDefaultPresharedKey;
  const supportsExpiry = supportsVersion(serverVersions, 6, 4);
  const supportsAddRoutes = supportsVersion(serverVersions, 5, 32);
  const supportsRouteReset = supportsVersion(serverVersions, 5, 19, 1);
  const supportsNetwork = supportsVersion(serverVersions, 6, 3);
  const supportsBlockRu = supportsVersion(serverVersions, 6, 3, 10);
  const canExtendExpiry = typeof expiryEditor?.current.expires_at === "number" && !expiryEditor.current.expires_at_error;
  const busy = pending !== null;
  const filesBusy = pending?.action === "client-files";
  const qrFiles = clientFiles?.artifacts.flatMap(({ image, label, result }) =>
    image && result.status === "fulfilled" ? [{ label, file: result.value.file }] : []
  ) ?? [];
  const saveProgress = writingFile ? "Сохраняем…" : "Выбираем место…";
  const profileId = `${profile.user}@${profile.host}:${profile.port}`;
  const selectedSavedProfile = savedProfiles.find(item => item.id === profileId);
  const preferredProfile = savedProfiles.find(item => item.id === defaultProfileId);
  const isDefaultProfile = preferredProfile?.id === profileId;
  const connectionIsSaved = !!selectedSavedProfile && !!profile.identityFile && !profile.privateKey &&
    selectedSavedProfile.identityFile === profile.identityFile &&
    selectedSavedProfile.useSudo === profile.useSudo && selectedSavedProfile.scriptPath === profile.scriptPath;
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
      setOutput(String(error));
      setNotice({ kind: "error", text: `Не удалось выполнить операцию: ${String(error)}` });
    } finally {
      operationRunning.current = false;
      setPending(null);
    }
  }

  async function run(request: { action: string } & Record<string, unknown>, destination?: Page): Promise<Result> {
    if (destination) setPage(destination);
    const json = supportsVersion(serverVersions, 5, 21) && jsonResultActions.has(request.action);
    setOperationResults([]);
    try {
      const received = await invoke<Result>("run_manage", { profile, request: { ...request, json } });
      const incompleteNetworkReport = json && networkActions.has(request.action) && received.report?.ok === true && !received.report.network;
      const result = { ...received, success: received.success && !incompleteNetworkReport && (!json || received.report?.ok === true) };
      setLastCommand(result.displayCommand); setOutput(formatOutput(result));
      setNotice({ kind: result.success ? "success" : "error", text: incompleteNetworkReport ? "Сервер вернул неполный отчёт о сетевой операции" : describeOperation(result, json) });
      setOperationResults(result.report?.results ?? []);
      return result;
    } catch (error) {
      setOutput(String(error)); setNotice({ kind: "error", text: "Не удалось выполнить операцию" });
      throw error;
    }
  }

  async function refresh(destination: Page = "clients", quiet = false, openSettingsOnError = false) {
    try {
      if (!quiet) setConnectionError("");
      const request = { action: "list", verbose: false };
      const result = quiet ? await invoke<Result>("run_manage", { profile, request }) : await run(request, destination);
      if (!result.success) throw new Error(result.stderr || "Команда завершилась с ошибкой");
      const parsed = JSON.parse(result.stdout);
      const jsonClients: Client[] = Array.isArray(parsed) ? parsed : parsed.clients ?? [];
      const expiryByName = new Map<string, string>();
      if (jsonClients.some(client => client.expires_at === undefined)) {
        const textResult = await invoke<Result>("run_manage", { profile, request: { action: "list-text" } }).catch(() => null);
        if (textResult?.success) {
          for (const line of textResult.stdout.split("\n")) {
            const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*\|.*?(?:\[([^\]]+)\])?\s*$/);
            if (match) expiryByName.set(match[1], match[2] ?? "Без срока");
          }
        }
      }
      let versions = serverVersions;
      if (!quiet && (!connected || destination === "overview")) {
        try {
          versions = await invoke<ServerVersions | null>("detect_server_version", { profile });
        } catch {
          versions = null;
        }
      }
      setClients(jsonClients.map(client => ({ ...client, status: clientStatus(client), expiry_display: expiryByName.get(client.name) })));
      setSelected(new Set());
      if (!quiet) {
        if (!connected) setNetworkStatus(emptyNetworkStatus);
        setServer({ profile, versions }); setShowSettings(false);
        if (profile.identityFile) saveProfile(false);
      }
    } catch (error) {
      const message = explainConnectionError(String(error).replace(/^Error:\s*/, ""));
      if (quiet) {
        setNotice(previous => ({ kind: "error", text: `${previous?.text ?? ""}\nНе удалось обновить список клиентов: ${message}`.trim() }));
        setSelected(new Set());
      } else {
        setServer(null); setConnectionError(message); setOutput(`Ошибка подключения или чтения списка:\n${message}`);
        setNotice({ kind: "error", text: `Не удалось загрузить список клиентов: ${message}` });
        if (openSettingsOnError) setShowSettings(true);
      }
    }
  }

  function connect() {
    return perform("connect", () => refresh("overview", false, true));
  }

  function navigate(target: Page) {
    if (target === "overview") { setPage(target); return }
    return perform(target, async () => {
      if (target === "clients") { await refresh("clients"); return }
      if (target === "backups") { setPage("backups"); await loadBackups(); return }
      if (target === "network") {
        setPage("network");
        await Promise.all([readNetworkHealth(), supportsBlockRu ? readBlockRu() : Promise.resolve()]);
        return;
      }
      if (target === "check") setServerHealth(null);
      const result = await run({ action: target }, target);
      if (target === "check") {
        setServerHealth(result.health);
        if (connected && result.health?.versions) setServer({ profile, versions: result.health.versions });
      }
      if (target === "stats" && result.success) {
        try {
          const rows: StatRow[] = JSON.parse(result.stdout);
          setStats(rows.map(row => ({ ...row, status: clientStatus(row) })));
        } catch { setStats([]) }
      }
    });
  }

  async function readNetworkHealth() {
    try {
      const result = await invoke<Result>("run_manage", { profile, request: { action: "check", json: true } });
      if (!result.health) throw new Error(result.report?.error || `Проверка сервера: код ${result.exitCode}`);
      const { port, exit_ip: exitIp } = result.health;
      setNetworkStatus(current => ({
        ...current, port: port.number, portError: null,
        exitIp: exitIp?.address ?? (result.success ? "" : null), exitIpOnInterface: exitIp?.on_interface ?? null,
      }));
    } catch (error) {
      setNetworkStatus(current => ({ ...current, exitIp: null, exitIpOnInterface: null, portError: `Не удалось проверить настройки VPN: ${String(error)}` }));
    }
  }

  async function readBlockRu() {
    try {
      const result = await invoke<Result>("run_manage", { profile, request: { action: "block-ru", blockRuAction: "status", json: true } });
      const block = result.report?.network;
      if (!result.success || !result.report?.ok || block?.command !== "block-ru") {
        throw new Error(result.report?.error || `Проверка запрета: код ${result.exitCode}`);
      }
      setNetworkStatus(current => ({ ...current, block, blockError: null }));
    } catch (error) {
      setNetworkStatus(current => ({ ...current, block: null, blockError: `Не удалось проверить запрет: ${String(error)}` }));
    }
  }

  function confirmNetworkChange(change: NetworkChange) {
    if (change.action === "port") {
      setConfirmation({ ...change, title: `Установить UDP-порт ${change.listenPort}?`, message: "При смене порта VPN перезапустится, конфиги всех клиентов будут перевыпущены. Обновите внешний фаервол или проброс порта, если они используются." });
    } else if (change.action === "exit-ip") {
      const title = change.exitIp === "off" ? "Выключить отдельный адрес выхода?" : `Задать адрес выхода ${change.exitIp}?`;
      setConfirmation({ ...change, title, message: "VPN перезапустится. Конфиги клиентов менять не потребуется." });
    } else {
      const enabling = change.blockRuAction === "on";
      setConfirmation({ ...change, title: enabling ? "Запретить выход на российские IPv4-адреса?" : "Снять запрет на российские IPv4-адреса?", message: enabling ? "Клиенты VPN потеряют доступ к российским IPv4-сетям, в том числе к DNS-серверам в этих сетях." : "Правило запрета для клиентов VPN будет снято." });
    }
  }

  async function applyNetworkChange(change: NetworkChange | { action: "block-ru"; blockRuAction: "update" }) {
    const result = await run(change, "network");
    const report = result.report?.network;
    setNetworkStatus(current => ({ ...current, output: formatOutput(result) }));

    if (change.action === "port") {
      if (report?.command === "port") setNetworkStatus(current => ({ ...current, port: report.new }));
      await readNetworkHealth();
    } else if (change.action === "exit-ip") {
      if (result.success && report?.command === "exit-ip") {
        setNetworkStatus(current => ({ ...current, exitIp: report.exit_ip, exitIpOnInterface: report.exit_ip ? true : null }));
      } else {
        await readNetworkHealth();
      }
    } else if (result.success && report?.command === "block-ru") {
      setNetworkStatus(current => ({ ...current, block: report, blockError: null }));
      if (change.blockRuAction === "update") {
        setNotice(report.changed ? { kind: "success", text: "Список сетей обновлён" } : { kind: "warning", text: "Свежий список не получен. Фактическое состояние запрета показано ниже." });
      } else if (report.enabled && !report.in_force) {
        setNotice({ kind: "warning", text: "Запрет включён, но сейчас не действует" });
      }
    } else {
      await readBlockRu();
    }
  }

  function saveProfile(showFeedback: boolean) {
    if (showFeedback) setSavingProfile(false);
    if (!profile.host || !profile.identityFile) { setConnectionError("Для сохранения профиля укажите сервер и путь к ключу"); return }
    const { privateKey: _privateKey, ...persistable } = profile;
    const saved: SavedProfile = { ...persistable, id: profileId, name: profileName.trim() || profile.host };
    const next = [...savedProfiles.filter(item => item.id !== profileId), saved];
    try {
      localStorage.setItem("amneziawg.lastProfile", profileId);
      localStorage.setItem("amneziawg.profiles", JSON.stringify(next));
    } catch {
      const message = "Не удалось сохранить профиль";
      if (showFeedback) setConnectionError(message);
      else setNotice({ kind: "warning", text: message });
      return;
    }
    setSavedProfiles(next);
    setConnectionError("");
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

  function doDeleteProfile() {
    if (!selectedSavedProfile) return;
    try {
      const next = savedProfiles.filter(item => item.id !== selectedSavedProfile.id);
      setSavedProfiles(next);
      localStorage.setItem("amneziawg.profiles", JSON.stringify(next));
      if (defaultProfileId === selectedSavedProfile.id) {
        localStorage.removeItem(defaultProfileStorageKey);
        setDefaultProfileId(null);
      }
      if (localStorage.getItem("amneziawg.lastProfile") === selectedSavedProfile.id) {
        localStorage.setItem("amneziawg.lastProfile", next[0]?.id ?? "");
      }
      const initial = next[0];
      if (initial) {
        const { id: _id, name, ...rest } = initial;
        setProfile({ ...rest, privateKey: "" });
        setProfileName(name);
      } else {
        setProfile({ ...initialProfile, privateKey: "" });
        setProfileName("");
      }
      setConnectionError("");
    } catch {
      setConnectionError("Не удалось удалить профиль");
    }
  }

  function loadProfile(id: string) {
    const saved = savedProfiles.find(item => item.id === id); if (!saved) return;
    const { name, ...withId } = saved; const rest = { ...withId } as Partial<SavedProfile>; delete rest.id;
    setProfile({ ...(rest as Omit<Profile, "privateKey">), privateKey: "" }); setProfileName(name); setConnectionError("");
    localStorage.setItem("amneziawg.lastProfile", id);
  }

  async function loadBackups(showCount = true) {
    setBackupError("");
    try {
      const items = await invoke<Backup[]>("list_backups", { profile }); setBackups(items);
      if (showCount) setNotice({ kind: "success", text: `Найдено резервных копий: ${items.length}` });
    } catch (error) {
      setBackups([]);
      setBackupError(String(error));
      if (showCount) setNotice({ kind: "error", text: "Не удалось получить резервные копии" });
    }
  }

  function createBackup() {
    return perform("backup", async () => {
      const result = await run({ action: "backup" }, "backups");
      if (result.success) await loadBackups(false);
    });
  }

  function openClientFiles(client: string) {
    return perform("client-files", async () => {
      setCopiedFile(null);
      setSavedFile(null);
      setClientFiles({ client, artifacts: [] });
      const results = await Promise.allSettled(clientArtifactTypes.map(async ({ kind, image }) => {
        const file = await invoke<RemoteFile>("read_client_file", { profile, client, fileType: kind });
        return { file, text: image ? "" : decodeText(file.base64) };
      }));
      const artifacts = clientArtifactTypes.map((file, index) => ({ ...file, result: results[index] }));
      setClientFiles({ client, artifacts });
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

  function addClients(event: FormEvent) {
    event.preventDefault();
    const names = newNames.split(/[\s,]+/).filter(Boolean);
    if (!names.length) return;
    const pskOverride = serverVersions && usePresharedKey !== hasDefaultPresharedKey
      ? (usePresharedKey ? "enabled" : "disabled")
      : null;
    return perform("add", async () => {
      const result = await runClientOperation({
        action: "add", clientNames: names, expires: expires || null, psk: pskOverride,
        allowedIps: supportsAddRoutes ? allowedIps.trim() || null : null,
      });
      if (result?.success || result?.report?.results.length) {
        const created = new Set(result.report?.results.filter(row => row.status === "created").map(row => row.name));
        setShowAdd(false);
        setNewNames(result.success ? "" : names.filter(name => !created.has(name)).join(" "));
        if (result.success) setAllowedIps("");
      }
    });
  }

  function openExpiry(client: Client) {
    return perform("expiry-read", async () => {
      const editor: ExpiryEditor = { client: client.name, current: client, action: "set", duration: "" };
      setExpiryEditor(editor);
      const result = await run({ action: "expiry", client: client.name }, "clients");
      if (result.success && result.report) setExpiryEditor({ ...editor, current: result.report });
    });
  }

  function saveExpiry(event: FormEvent) {
    event.preventDefault();
    if (!expiryEditor) return;
    const { client, action, duration } = expiryEditor;
    return perform("expiry", async () => {
      const result = await runClientOperation({ action: "expiry", client, expiryAction: action, expires: action === "clear" ? null : duration.trim() });
      if (result?.success) setExpiryEditor(null);
    });
  }

  function confirmRouteReset() {
    const clientNames = selected.size ? [...selected] : undefined;
    setConfirmation({
      action: "reset-routes", title: "Сбросить маршруты?", clientNames,
      message: `Индивидуальные AllowedIPs будут заменены глобальными маршрутами сервера. Клиенты: ${clientNames?.join(", ") ?? "все"}. Обновлённые конфиги потребуется импортировать заново.`,
    });
  }

  async function runClientOperation(request: { action: string } & Record<string, unknown>): Promise<Result | null> {
    try {
      return await run(request, "clients");
    } catch {
      return null;
    } finally {
      await refresh("clients", true);
    }
  }

  function executeConfirmation() {
    if (!confirmation) return;
    return perform(confirmation.action, async () => {
      try {
        if (confirmation.action === "reset-routes") {
          await runClientOperation({ action: "regen", clientNames: confirmation.clientNames, resetRoutes: true });
          return;
        }
        if (confirmation.action === "port" || confirmation.action === "exit-ip" || confirmation.action === "block-ru") {
          await applyNetworkChange(confirmation);
          return;
        }
        const { action, message, payload } = confirmation;
        if (action === "remove") {
          if (selected.size > 0) await runClientOperation({ action: "remove", clientNames: [...selected] });
        } else if (action === "restore") {
          const result = await run({ action: "restore", backupPath: payload }, "backups");
          if (result.success || result.report?.rolled_back) await loadBackups(false);
        } else if (action === "delete-backup") {
          await invoke("delete_backup", { profile, path: payload });
          setNotice({ kind: "success", text: `Резервная копия удалена: ${message}` });
          await loadBackups(false);
        } else if (action === "delete-profile") {
          doDeleteProfile();
        } else if (action === "regen-all") {
          await runClientOperation({ action: "regen" });
        } else await run({ action }, action === "restart" ? "restart" : "module");
      } finally { setConfirmation(null) }
    });
  }

  function regenerateSelected() {
    if (selected.size === 0) return;
    return perform("regen-selected", async () => {
      await runClientOperation({ action: "regen", clientNames: [...selected] });
    });
  }

  function modifyClient(event: FormEvent) {
    event.preventDefault(); if (!editClient) return;
    return perform("modify", async () => {
      const result = await runClientOperation({ action: "modify", client: editClient, parameter: editParameter, value: editValue });
      if (result?.success) { setEditClient(null); setEditValue("") }
    });
  }

  function toggle(name: string) { setSelected(current => { const next = new Set(current); next.has(name) ? next.delete(name) : next.add(name); return next }) }
  const meta = pageMeta[page];
  const displayedNotice = pending ? { kind: "busy", text: "Операция выполняется…" } : notice;

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">A</span><div><strong>AmneziaWG</strong><small>Manager</small></div></div>
      <nav>
        {(["overview", "clients", "stats", "backups", "check", "diagnose"] as Page[]).map((item, index) => <button key={item} className={`nav-item ${page === item ? "active" : ""}`} onClick={() => navigate(item)} disabled={busy} aria-busy={isPending(item) || undefined}><span>{isPending(item) ? <i className="button-spinner" aria-hidden="true" /> : ["◫", "♙", "⌁", "↻", "✓", "◇"][index]}</span>{pageMeta[item].title}</button>)}
        {supportsNetwork && <button className={`nav-item ${page === "network" ? "active" : ""}`} onClick={() => navigate("network")} disabled={busy} aria-busy={isPending("network") || undefined}><span>{isPending("network") ? <i className="button-spinner" aria-hidden="true" /> : "⇄"}</span>Настройки сети</button>}
        <div className="nav-separator" />
        <button className={`nav-item ${page === "module" ? "active" : ""}`} onClick={() => setConfirmation({ action: "repair-module", title: "Восстановить модуль?", message: "Будут проверены заголовки ядра, DKMS и сервис AmneziaWG." })} disabled={busy}><span>⚒</span>Восстановить модуль</button>
        <button className={`nav-item ${page === "restart" ? "active" : ""}`} onClick={() => setConfirmation({ action: "restart", title: "Перезапустить сервис?", message: "Текущие VPN-соединения кратковременно прервутся." })} disabled={busy}><span>↯</span>Перезапустить сервис</button>
      </nav>
      <div className="sidebar-bottom"><button className="nav-item" disabled={busy} onClick={() => setShowSettings(true)}><span>⚙</span> Подключение</button><div className={`connection ${connectionDotClass}`}><i />{connecting ? "Подключение…" : connected ? profile.host : "Не подключено"}</div></div>
    </aside>

    <main className="content">
      <header><div><p className="eyebrow">{meta.eyebrow}</p><h1>{meta.title}</h1><p className="page-description">{meta.description}</p></div>
        <div className="header-actions">
          {(page === "overview" || page === "clients") && <ActionButton className="secondary" onClick={() => perform("refresh", () => refresh(page))} disabled={busy} pending={isPending("refresh")} during="Обновляем…">↻ Обновить</ActionButton>}
          {(page === "check" || page === "diagnose") && <ActionButton className="secondary" onClick={() => navigate(page)} disabled={busy} pending={isPending(page)} during="Проверяем…">↻ Обновить</ActionButton>}
          {page === "network" && <ActionButton className="secondary" onClick={() => navigate("network")} disabled={busy} pending={isPending("network")} during="Обновляем…">↻ Обновить</ActionButton>}
          {page === "clients" && <button className="primary" onClick={() => { setPsk(null); setNotice(null); setShowAdd(true) }} disabled={busy}>＋ Добавить клиента</button>}
        </div>
      </header>

      {displayedNotice && <div className={`notice ${displayedNotice.kind}`} role="status"><span>{busy ? <i className="spinner" aria-hidden="true" /> : displayedNotice.kind === "success" ? "✓" : "!"}</span><strong>{displayedNotice.text}</strong>{!busy && lastCommand && <small>{lastCommand}</small>}</div>}

      {page === "clients" && !busy && operationResults.length > 0 && <section className="panel">
        <div className="panel-title"><h2>Результат операции</h2></div>
        <div className="table-wrap"><table>
          <thead><tr><th>Клиент</th><th>Результат</th></tr></thead>
          <tbody>{operationResults.map((row, index) => <tr key={index}>
            <td>{row.name}</td><td>{operationStatuses.get(row.status) ?? `Неизвестный результат: ${row.status}`}</td>
          </tr>)}</tbody>
        </table></div>
      </section>}

      {page === "overview" ? <>
        <section className="metrics"><article><span className={`metric-icon ${connected ? "green" : connecting ? "blue" : "red"}`}>{connected ? "✓" : connecting ? "⟳" : "✕"}</span><div><small>Состояние</small><strong>{connectionStatus}</strong></div></article><article><span className="metric-icon blue">♙</span><div><small>Всего клиентов</small><strong>{clients.length}</strong></div></article><article><span className="metric-icon violet">⌁</span><div><small>Активны сейчас</small><strong>{activeCount}</strong></div></article></section>
        <section className="overview-grid"><button disabled={busy} onClick={() => navigate("check")}><span>✓</span><div><strong>Проверить сервер</strong><small>Сервис, порт, firewall и forwarding</small></div></button><button disabled={busy} onClick={() => navigate("stats")}><span>⌁</span><div><strong>Посмотреть статистику</strong><small>Трафик и последние подключения</small></div></button><button disabled={busy} onClick={() => navigate("backups")}><span>↻</span><div><strong>Создать резервную копию</strong><small>Конфиги, ключи и сроки клиентов</small></div></button></section>
        <section className="panel server-card"><div className="panel-title"><div><h2>Текущее подключение</h2><p>Параметры активного SSH-сеанса</p></div></div><dl><div><dt>Сервер</dt><dd>{connecting ? "Подключение…" : connected ? profile.host : "Не подключено"}</dd></div><div><dt>Пользователь</dt><dd>{profile.user}</dd></div><div><dt>Скрипт</dt><dd className="mono">{profile.scriptPath}</dd></div><div><dt>Версия скрипта</dt><dd>{serverVersions?.script_version ?? (connected ? "Не определена" : "—")}</dd></div>{serverVersions?.common_version && <div><dt>Версия библиотеки</dt><dd>{serverVersions.common_version}</dd></div>}</dl></section>
      </> : page === "clients" ? <>
        <section className="panel clients-panel"><div className="panel-title"><div><h2>Клиенты</h2><p>Устройства с доступом к VPN</p></div><div className="selection-actions">
          <button className="secondary" disabled={busy} onClick={() => setConfirmation({ action: "regen-all", title: "Перегенерировать конфиги всех клиентов?", message: "Будут обновлены .conf, QR-коды и vpn:// URI всех существующих клиентов. После изменения серверных настроек новые файлы может потребоваться заново импортировать на устройства." })}>Перегенерировать все</button>
          {supportsRouteReset && <button className="secondary" disabled={busy} onClick={confirmRouteReset}>Сбросить маршруты</button>}
          {selected.size > 0 && <>
            <ActionButton className="secondary" disabled={busy} pending={isPending("regen-selected")} during="Перевыпускаем…" onClick={regenerateSelected}>Только выбранные</ActionButton>
            <button className="danger" disabled={busy} onClick={() => setConfirmation({ action: "remove", title: "Удалить клиентов?", message: [...selected].join(", ") })}>Удалить ({selected.size})</button>
          </>}
        </div></div>
          <div className="table-wrap"><table>
            <thead><tr><th></th><th>Имя</th><th>IPv4</th><th>IPv6</th><th>Статус</th><th>Срок действия</th><th></th></tr></thead>
            <tbody>{clients.length ? clients.map(client => <tr key={client.name}>
              <td><input type="checkbox" disabled={busy} checked={selected.has(client.name)} onChange={() => toggle(client.name)} /></td>
              <td><strong>{client.name}</strong></td><td className="mono">{String(client.ip ?? "—")}</td><td className="mono">{String(client.client_ipv6 ?? client.clientIpv6 ?? "—")}</td>
              <td><span className="status">{String(client.status ?? "Нет данных")}</span></td>
              <td>{supportsExpiry ? <button className="row-action" disabled={busy} title="Изменить срок действия" onClick={() => openExpiry(client)}>{expiryText(client)}</button> : expiryText(client)}</td>
              <td><div className="row-actions"><button className="row-action" disabled={busy} onClick={() => openClientFiles(client.name)}>Файлы</button><button className="row-action" disabled={busy} onClick={() => { setNotice(null); setEditClient(client.name) }}>Изменить</button></div></td>
            </tr>) : <tr><td colSpan={7} className="empty">Нажмите «Обновить», чтобы загрузить клиентов</td></tr>}</tbody>
          </table></div>
        </section>
      </> : page === "stats" ? <section className="panel stats-panel"><div className="panel-title"><div><h2>Трафик клиентов</h2><p>Данные команды stats --json</p></div><ActionButton className="secondary" disabled={busy} pending={isPending("stats")} during="Обновляем…" onClick={() => navigate("stats")}>Обновить</ActionButton></div><div className="table-wrap"><table><thead><tr><th>Клиент</th><th>IP</th><th>Получено</th><th>Отправлено</th><th>Последний handshake</th><th>Статус</th></tr></thead><tbody>{stats.length ? stats.map(row => <tr key={row.name}><td><strong>{row.name}</strong></td><td className="mono">{row.ip ?? "—"}</td><td>{bytes(row.rx)}</td><td>{bytes(row.tx)}</td><td>{row.last_handshake ? new Date(row.last_handshake * 1000).toLocaleString("ru-RU") : "Никогда"}</td><td><span className="status">{row.status ?? "Нет данных"}</span></td></tr>) : <tr><td className="empty" colSpan={6}>{isPending("stats") ? "Загружаем статистику…" : "Статистика отсутствует"}</td></tr>}</tbody></table></div></section>
      : page === "backups" ? <section className="panel backups-panel">
        <div className="panel-title"><div><h2>Резервные копии</h2><p>Архивы из каталога сервера</p></div><div className="selection-actions">
          <ActionButton className="secondary" disabled={busy} pending={isPending("backups")} during="Обновляем…" onClick={() => perform("backups", loadBackups)}>Обновить список</ActionButton>
          <ActionButton className="primary" disabled={busy} pending={isPending("backup")} during="Создаём копию…" onClick={createBackup}>Создать копию</ActionButton>
        </div></div>
        <div className="backup-list">{backups.length ? backups.map(item => {
          const downloading = isPending("download-backup", item.path);
          return <article key={item.path} className={downloading ? "downloading" : ""}>
            <span className="backup-icon">↻</span><div><strong>{item.name}</strong><small>{bytes(item.size)} · {new Date(item.modifiedAt * 1000).toLocaleString("ru-RU")}</small>{downloading && <span className="download-progress"><i /></span>}</div>
            <div className="backup-actions">
              <ActionButton className="secondary" disabled={busy} pending={downloading} during="Скачиваем…" onClick={() => downloadBackup(item)}>Скачать</ActionButton>
              <button className="secondary" disabled={busy} onClick={() => setConfirmation({ action: "restore", title: "Восстановить эту копию?", message: item.name, payload: item.path })}>Восстановить</button>
              <button className="danger" disabled={busy} onClick={() => setConfirmation({ action: "delete-backup", title: "Удалить резервную копию?", message: item.name, payload: item.path })}>Удалить</button>
            </div>
          </article>;
        }) : backupError ? <div className="inline-error" role="alert"><strong>Не удалось загрузить резервные копии</strong><pre>{backupError}</pre></div>
          : <div className="empty">{isPending("backups") ? "Загружаем резервные копии…" : "Резервные копии не найдены"}</div>}</div>
      </section>
      : page === "network" ? <NetworkSettings status={networkStatus} busy={busy} supportsBlockRu={supportsBlockRu}
        updatingBlock={isPending("block-ru-update")} onChange={confirmNetworkChange}
        onUpdateBlock={() => perform("block-ru-update", () => applyNetworkChange({ action: "block-ru", blockRuAction: "update" }))} />
      : page === "check" && !busy && serverHealth ? <ServerHealthPanel health={serverHealth} versions={serverVersions} output={output} />
      : <section className="panel result-panel"><div className="panel-title"><div><h2>Ответ сервера</h2><p>{lastCommand || "Команда ещё не запускалась"}</p></div>{busy && <i className="spinner dark" />}</div>{(!busy || page !== "check") && <pre>{busy ? "Ожидаем ответ сервера…" : output}</pre>}</section>}
    </main>

    {showSettings && <div className="modal-backdrop connection-backdrop"><form className="modal connection-modal" onSubmit={e => { e.preventDefault(); void connect() }}>
      <div className="connection-body">
        <div className="modal-head"><div><p className="eyebrow">SSH</p><h2>Подключение к серверу<button type="button" className={`default-star ${isDefaultProfile ? "filled" : ""}`} disabled={busy || (!isDefaultProfile && !connectionIsSaved)} title={isDefaultProfile ? "Снять отметку по умолчанию" : "Сделать профилем по умолчанию"} onClick={toggleDefaultProfile}>{isDefaultProfile ? "★" : "☆"}</button></h2></div>{connected && <button type="button" className="icon-button" disabled={busy} onClick={() => setShowSettings(false)}>×</button>}</div>
        {savedProfiles.length > 0 && <div className="profile-picker"><label>Сохранённый профиль
          <select disabled={busy} value={selectedSavedProfile?.id ?? ""} onChange={e => loadProfile(e.target.value)}>
            <option value="">Выберите сервер</option>
            {savedProfiles.map(item => <option key={item.id} value={item.id}>{item.name} — {item.host}{item.id === defaultProfileId ? " · По умолчанию" : ""}</option>)}
          </select>
        </label></div>}
        {connectionError && <div className="inline-error" role="alert"><pre>{connectionError}</pre></div>}
        <label>Название профиля<input disabled={busy} value={profileName} onChange={e => setProfileName(e.target.value)} /></label>
        <label>Адрес сервера<input disabled={busy} required placeholder="vpn.example.com или 203.0.113.10" value={profile.host} onChange={e => setProfile({ ...profile, host: e.target.value })} /></label>
        <div className="form-row"><label>Пользователь<input disabled={busy} required value={profile.user} onChange={e => setProfile({ ...profile, user: e.target.value, useSudo: e.target.value !== "root" })} /></label><label>Порт<input disabled={busy} type="number" min="1" max="65535" value={profile.port} onChange={e => setProfile({ ...profile, port: Number(e.target.value) })} /></label></div>
        <div className="key-choice"><label>Путь к приватному ключу<input disabled={busy} placeholder="/Users/name/.ssh/id_ed25519" value={profile.identityFile} onChange={e => setProfile({ ...profile, identityFile: e.target.value, privateKey: e.target.value ? "" : profile.privateKey })} /></label><span>или</span><label>Вставить приватный ключ<textarea disabled={busy} rows={5} placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----'} value={profile.privateKey} onChange={e => setProfile({ ...profile, privateKey: e.target.value, identityFile: e.target.value ? "" : profile.identityFile })} /></label></div>
        <label>Путь к скрипту<input disabled={busy} value={profile.scriptPath} onChange={e => setProfile({ ...profile, scriptPath: e.target.value })} /></label>
        <label className="check"><input type="checkbox" disabled={busy} checked={profile.useSudo} onChange={e => setProfile({ ...profile, useSudo: e.target.checked })} /> Выполнять через sudo без запроса пароля</label>
        {!preferredProfile && !connectionIsSaved && <p className="hint">Чтобы включить автоматическое подключение, сначала сохраните профиль с путём к SSH-ключу.</p>}
      </div>
      <div className="connection-footer">
        <button type="button" className="danger" disabled={busy || !selectedSavedProfile} onClick={() => setConfirmation({ action: "delete-profile", title: "Удалить профиль?", message: `${selectedSavedProfile!.name} — ${selectedSavedProfile!.host}` })}>Удалить</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => saveProfile(true)}>{savingProfile ? "Сохранено" : "Сохранить профиль"}</button>
        <ActionButton className="primary" disabled={busy} pending={isPending("connect")} during="Подключаемся…">Подключиться</ActionButton>
      </div>
    </form></div>}

    {showAdd && <div className="modal-backdrop"><form className="modal small" onSubmit={addClients}>
      <div className="modal-head"><h2>Добавить клиентов</h2><button type="button" className="icon-button" disabled={busy} onClick={() => setShowAdd(false)}>×</button></div>
      <label>Имена<input autoFocus required disabled={busy} placeholder="iphone macbook family" value={newNames} onChange={e => setNewNames(e.target.value)} /><span className="hint">Разделяйте пробелом или запятой</span></label>
      <label>Срок действия<select disabled={busy} value={expires} onChange={e => setExpires(e.target.value)}><option value="">Без срока</option><option value="1h">1 час</option><option value="12h">12 часов</option><option value="1d">1 день</option><option value="7d">7 дней</option><option value="30d">30 дней</option><option value="4w">4 недели</option></select></label>
      {supportsAddRoutes && <label>Маршруты (AllowedIPs)<input disabled={busy} value={allowedIps} onChange={e => setAllowedIps(e.target.value)} placeholder="192.0.2.0/24, 2001:db8::/32" /><span className="hint">Оставь пустым, чтобы использовать глобальные маршруты сервера.</span></label>}
      <label className="check">
        <input type="checkbox" checked={usePresharedKey} disabled={busy || !serverVersions} onChange={e => setPsk(e.target.checked)} /> PresharedKey
      </label>
      {!serverVersions && <p className="hint">Версия скрипта не определена. Применится настройка сервера.</p>}
      {hasDefaultPresharedKey && usePresharedKey && <p className="hint">Применится настройка сервера. Обычно PresharedKey включён.</p>}
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={busy} pending={isPending("add")} during="Добавляем…">Добавить</ActionButton>
    </form></div>}

    {expiryEditor && <div className="modal-backdrop"><form className="modal small" onSubmit={saveExpiry}>
      <div className="modal-head"><div><p className="eyebrow">{expiryEditor.client}</p><h2>Срок действия</h2></div><button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={() => setExpiryEditor(null)}>×</button></div>
      <p className="modal-note" role="status">{isPending("expiry-read") ? "Запрашиваем текущий срок…" : `Текущий срок: ${expiryText(expiryEditor.current)}`}</p>
      <label>Действие<select disabled={busy} value={expiryEditor.action} onChange={e => setExpiryEditor({ ...expiryEditor, action: e.target.value as ExpiryAction })}>
        <option value="set">Задать срок от текущего момента</option><option value="extend" disabled={!canExtendExpiry}>Продлить</option><option value="clear">Снять ограничение по сроку</option>
      </select></label>
      {expiryEditor.action !== "clear" && <label>Длительность<input disabled={busy} required pattern="[1-9][0-9]{0,5}[hdw]" placeholder="Например, 7d" value={expiryEditor.duration} onChange={e => setExpiryEditor({ ...expiryEditor, duration: e.target.value })} /><span className="hint">h — часы, d — дни, w — недели.</span></label>}
      <p className="hint">Ключи и конфиг клиента останутся прежними.</p>
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={busy} pending={isPending("expiry")} during="Сохраняем…">Сохранить</ActionButton>
    </form></div>}

    {editClient && <div className="modal-backdrop"><form className="modal small" onSubmit={modifyClient}>
      <div className="modal-head"><div><p className="eyebrow">{editClient}</p><h2>Изменить конфигурацию</h2></div><button type="button" className="icon-button" disabled={busy} onClick={() => setEditClient(null)}>×</button></div>
      <label>Параметр<select disabled={busy} value={editParameter} onChange={e => setEditParameter(e.target.value)}><option>DNS</option><option>Endpoint</option><option>AllowedIPs</option><option>PersistentKeepalive</option></select></label>
      <label>Новое значение<input disabled={busy} autoFocus required placeholder={editParameter === "DNS" ? "1.1.1.1,1.0.0.1" : editParameter === "PersistentKeepalive" ? "25" : "Значение"} value={editValue} onChange={e => setEditValue(e.target.value)} /></label>
      <p className="modal-note">После изменения скрипт автоматически обновит QR-код и vpn:// URI.</p>
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      <ActionButton className="primary full" disabled={busy} pending={isPending("modify")} during="Сохраняем…">Сохранить</ActionButton>
    </form></div>}

    {clientFiles && <div className="modal-backdrop"><div className="modal files-modal">
      <div className="modal-head"><div><p className="eyebrow">{clientFiles.client}</p><h2>Файлы клиента</h2></div><button type="button" className="icon-button" disabled={busy} onClick={() => setClientFiles(null)}>×</button></div>
      {filesBusy ? <div className="files-loading" role="status"><i className="spinner dark" aria-hidden="true" />Получаем файлы с сервера…</div> : <>
        {clientFiles.artifacts.some(artifact => artifact.result.status === "fulfilled") &&
          <div className={`client-files-grid${qrFiles.length ? "" : " without-qr"}`}>
            {qrFiles.length > 0 && <div className="file-qr-cards">{qrFiles.map(({ label, file }) => <div className="qr-card" key={file.name}>
              <img src={`data:image/png;base64,${file.base64}`} alt={label} />
              <strong>{label}</strong>
              <ActionButton className="secondary" disabled={busy} pending={isPending("save-file", file.name)} during={saveProgress} onClick={() => saveClientFile(file)}>{savedFile?.name === file.name ? "Сохранено" : "Сохранить PNG"}</ActionButton>
            </div>)}</div>}
            <div className="file-texts">
              {clientFiles.artifacts.map(({ kind, label, image, result }) => {
                if (image || result.status === "rejected") return null;
                const { file, text } = result.value;
                return <section key={kind}><div>
                  <strong>{kind === "conf" ? file.name : label}</strong>
                  <ActionButton disabled={busy} pending={isPending("copy-file", file.name)} during="Копируем…" onClick={() => copyClientFile(file, text)}>{copiedFile?.name === file.name ? "Скопировано" : "Копировать"}</ActionButton>
                  <ActionButton disabled={busy} pending={isPending("save-file", file.name)} during={saveProgress} onClick={() => saveClientFile(file)}>{savedFile?.name === file.name ? "Сохранено" : "Сохранить"}</ActionButton>
                </div><pre>{text}</pre></section>;
              })}
            </div>
          </div>
        }
        {clientFiles.artifacts.map(({ kind, label, result }) => result.status === "rejected" &&
          <details key={kind} className="inline-error"><summary>{label} — не удалось получить</summary><pre>{String(result.reason)}</pre></details>
        )}
      </>}
      {!busy && notice?.kind === "error" && <p className="inline-error">{notice.text}</p>}
      {savedFile && <div className="saved-file"><span>✓</span><div><strong>Файл сохранён</strong><small>{savedFile.path}</small></div><button className="secondary" disabled={busy} onClick={() => revealItemInDir(savedFile.path)}>Показать в Finder</button></div>}
    </div></div>}

    {confirmation && <div className="modal-backdrop"><div className="modal small"><div className="confirm-icon">!</div><div className="confirm-copy"><h2>{confirmation.title}</h2><p>{confirmation.message}</p></div><div className="confirm-actions"><button className="secondary" disabled={busy} onClick={() => setConfirmation(null)}>Отмена</button><ActionButton className="danger solid" disabled={busy} pending={isPending(confirmation.action)} during="Выполняем…" onClick={executeConfirmation}>Продолжить</ActionButton></div></div></div>}
  </div>
}

export default App
