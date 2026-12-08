use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::DefaultHasher, HashSet},
    fs::{self, OpenOptions},
    hash::{Hash, Hasher},
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr},
    os::{
        fd::OwnedFd,
        unix::{fs::OpenOptionsExt, net::UnixStream},
    },
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    thread,
    time::Duration,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

const DEFAULT_AWG_DIR: &str = "/root/awg";
const SSH_TIMEOUT: Duration = Duration::from_secs(120);
const SSH_TIMEOUT_ERROR: &str = "SSH_TIMEOUT: истекло время ожидания ответа сервера";
const SSH_CONNECTION_LOST: &str = "SSH_CONNECTION_LOST";

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct ActiveSession {
    socket: PathBuf,
    destination: String,
    port: u16,
}

static ACTIVE_SESSIONS: OnceLock<Mutex<HashSet<ActiveSession>>> = OnceLock::new();
static APP_RUNNING: AtomicBool = AtomicBool::new(true);

fn sessions() -> &'static Mutex<HashSet<ActiveSession>> {
    ACTIVE_SESSIONS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn session_for(profile: &SshProfile) -> ActiveSession {
    let destination = format!("{}@{}", profile.user, profile.host);
    let mut hasher = DefaultHasher::new();
    destination.hash(&mut hasher);
    profile.port.hash(&mut hasher);
    profile.identity_file.hash(&mut hasher);
    profile.private_key.hash(&mut hasher);
    ActiveSession {
        socket: PathBuf::from(format!(
            "/tmp/amneziawg-manager-{:016x}.sock",
            hasher.finish()
        )),
        destination,
        port: profile.port,
    }
}

fn close_all_sessions() {
    APP_RUNNING.store(false, Ordering::Relaxed);
    let active = sessions()
        .lock()
        .map(|mut guard| guard.drain().collect::<Vec<_>>())
        .unwrap_or_default();
    for session in active {
        if session.socket.exists() {
            let _ = Command::new("/usr/bin/ssh")
                .args(["-S", &session.socket.to_string_lossy(), "-O", "exit", "-p"])
                .arg(session.port.to_string())
                .arg(&session.destination)
                .output();
        }
        let _ = fs::remove_file(&session.socket);
    }
}

fn keep_sessions_alive() {
    let active = sessions()
        .lock()
        .map(|guard| guard.iter().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    for session in active {
        if session.socket.exists() {
            let _ = Command::new("/usr/bin/ssh")
                .args(["-S", &session.socket.to_string_lossy(), "-O", "check", "-p"])
                .arg(session.port.to_string())
                .arg(&session.destination)
                .output();
        }
    }
}

fn start_keepalive() {
    APP_RUNNING.store(true, Ordering::Relaxed);
    thread::spawn(|| {
        while APP_RUNNING.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_secs(120));
            if APP_RUNNING.load(Ordering::Relaxed) {
                keep_sessions_alive();
            }
        }
    });
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshProfile {
    host: String,
    port: u16,
    user: String,
    identity_file: Option<String>,
    private_key: Option<String>,
    use_sudo: bool,
    script_path: Option<String>,
    work_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManageRequest {
    action: String,
    json: Option<bool>,
    client_names: Option<Vec<String>>,
    client: Option<String>,
    new_name: Option<String>,
    parameter: Option<String>,
    value: Option<String>,
    expires: Option<String>,
    expiry_action: Option<ExpiryAction>,
    psk: Option<PskMode>,
    allowed_ips: Option<String>,
    reset_routes: Option<bool>,
    listen_port: Option<u16>,
    exit_ip: Option<String>,
    block_ru_action: Option<BlockRuAction>,
    carrier: Option<String>,
    backup_path: Option<String>,
    verbose: Option<bool>,
    apply_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PskMode {
    Enabled,
    Disabled,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ExpiryAction {
    Show,
    Set,
    Extend,
    Clear,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum BlockRuAction {
    Status,
    On,
    Off,
    Update,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandResult {
    success: bool,
    exit_code: i32,
    stdout: String,
    stderr: String,
    display_command: String,
    report: Option<ManageReport>,
    health: Option<ServerHealth>,
}

#[derive(Debug, Deserialize, Serialize)]
struct ManageReport {
    command: String,
    ok: bool,
    error: Option<String>,
    #[serde(default)]
    results: Vec<ClientOperationResult>,
    applied: Option<bool>,
    rolled_back: Option<bool>,
    rollback_complete: Option<bool>,
    expires_at: Option<i64>,
    expires_at_error: Option<String>,
    #[serde(skip_deserializing)]
    network: Option<NetworkReport>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    rename: Option<RenameReport>,
}

#[derive(Debug, Deserialize, Serialize)]
struct RenameReport {
    old: String,
    new: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "command", rename_all = "kebab-case")]
enum NetworkReport {
    Port {
        old: u16,
        new: u16,
        changed: bool,
        init_synced: Option<bool>,
        regenerated: Option<u32>,
        failed: Option<u32>,
    },
    ExitIp {
        exit_ip: String,
        changed: bool,
    },
    BlockRu {
        enabled: bool,
        in_force: Option<bool>,
        active: Option<bool>,
        rule: Option<bool>,
        rule_first: Option<bool>,
        networks: Option<u32>,
        leftover: Option<bool>,
        unverified: Option<String>,
        changed: bool,
    },
}

#[derive(Debug, Deserialize, Serialize)]
struct ClientOperationResult {
    name: String,
    status: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct ServerVersions {
    script_version: String,
    common_version: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct ServerHealth {
    service: ServiceHealth,
    interface: InterfaceHealth,
    port: PortHealth,
    module: ModuleHealth,
    clients: ClientHealth,
    firewall: FirewallHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    block_ru: Option<BlockRuHealth>,
    protocol: Option<String>,
    protocol_error: Option<String>,
    #[serde(skip_deserializing)]
    versions: Option<ServerVersions>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_field",
        skip_serializing_if = "Option::is_none"
    )]
    endpoint: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_field",
        skip_serializing_if = "Option::is_none"
    )]
    exit_ip: Option<Option<Ipv4Addr>>,
    #[serde(skip_deserializing)]
    exit_ip_on_interface: Option<bool>,
}

fn deserialize_present_field<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    // Keep an explicit JSON null distinct from a field missing on an older server.
    Option::<T>::deserialize(deserializer).map(Some)
}

struct ExitIpHealth {
    address: Ipv4Addr,
    on_interface: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct ServiceHealth {
    unit: String,
    active: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct InterfaceHealth {
    name: String,
    present: bool,
    mtu: Option<u32>,
    addresses: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct PortHealth {
    number: u16,
    listening: bool,
    source: Option<String>,
    init_mismatch: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize)]
struct ModuleHealth {
    loaded: bool,
    version: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct ClientHealth {
    total: u32,
}

#[derive(Debug, Deserialize, Serialize)]
struct FirewallHealth {
    ufw_active: bool,
    port_allowed: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct BlockRuHealth {
    enabled: bool,
    in_force: Option<bool>,
    networks: Option<u32>,
    leftover: Option<bool>,
    unverified: Option<String>,
}

impl ServerVersions {
    fn from_check(stdout: &str) -> Option<Self> {
        let versions: Self = serde_json::from_str(stdout).ok()?;
        if !is_script_version(&versions.script_version) {
            return None;
        }
        Some(Self {
            common_version: versions
                .common_version
                .filter(|version| is_script_version(version)),
            ..versions
        })
    }

    fn from_help(stdout: &str) -> Option<Self> {
        let header = stdout.lines().find(|line| !line.trim().is_empty())?.trim();
        let (title, version) = header.strip_suffix(')')?.rsplit_once(" (v")?;
        let known_title = matches!(
            title,
            "Скрипт управления AmneziaWG"
                | "Скрипт управления AmneziaWG 2.0"
                | "AmneziaWG management script"
                | "AmneziaWG 2.0 management script"
        );
        (known_title && is_script_version(version)).then(|| Self {
            script_version: version.into(),
            common_version: None,
        })
    }
}

fn is_script_version(version: &str) -> bool {
    let Some((major, rest)) = version.split_once('.') else {
        return false;
    };
    let Some((minor, patch)) = rest.split_once('.') else {
        return false;
    };
    [major, minor, patch]
        .into_iter()
        .all(|part| part.bytes().all(|byte| byte.is_ascii_digit()) && part.parse::<u32>().is_ok())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteFile {
    name: String,
    mime_type: String,
    base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupInfo {
    name: String,
    path: String,
    size: u64,
    modified_at: f64,
}

struct TemporaryKey(PathBuf);

impl Drop for TemporaryKey {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn prepare_identity(profile: &SshProfile) -> Result<(String, Option<TemporaryKey>), String> {
    if let Some(identity) = profile.identity_file.as_deref().filter(|v| !v.is_empty()) {
        if !Path::new(identity).is_absolute() || identity.contains(['\n', '\r', '\0']) {
            return Err("Путь к SSH-ключу должен быть абсолютным".into());
        }
        if !Path::new(identity).is_file() {
            return Err(format!("SSH-ключ не найден: {identity}"));
        }
        return Ok((identity.to_string(), None));
    }

    let key = profile.private_key.as_deref().unwrap_or("").trim();
    if key.is_empty() {
        return Err("Укажите путь к приватному SSH-ключу или вставьте ключ целиком".into());
    }
    if key.contains('\0')
        || !key.starts_with("-----BEGIN ")
        || !key.contains(" PRIVATE KEY-----")
        || !key.contains("-----END ")
    {
        return Err("Вставленный SSH-ключ должен содержать строки BEGIN и END PRIVATE KEY".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "amneziawg-manager-{}-{stamp}.key",
        std::process::id()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("Не удалось подготовить временный SSH-ключ: {e}"))?;
    file.write_all(key.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .map_err(|e| format!("Не удалось записать временный SSH-ключ: {e}"))?;
    Ok((
        path.to_string_lossy().into_owned(),
        Some(TemporaryKey(path)),
    ))
}

fn validate_simple(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '@'))
    {
        return Err(format!("Некорректное значение: {label}"));
    }
    Ok(())
}

fn validate_client(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 63
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("Некорректное имя клиента: {name}"));
    }
    Ok(())
}

fn validate_manage_client(name: &str) -> Result<(), String> {
    validate_client(name)?;
    if name.starts_with("--") || matches!(name, "-h" | "-v") {
        return Err(format!("Имя клиента совпадает с опцией скрипта: {name}"));
    }
    Ok(())
}

fn validate_duration(duration: &str) -> Result<(), String> {
    let mut chars = duration.chars();
    let unit = chars.next_back();
    let number = chars.as_str();
    if !matches!(unit, Some('h' | 'd' | 'w'))
        || !(1..=6).contains(&number.len())
        || number.starts_with('0')
        || !number.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("Укажите срок от 1 до 999999 с единицей h, d или w, например 7d".into());
    }
    Ok(())
}

fn validate_allowed_ips(value: &str) -> Result<(), String> {
    let valid = value.split(',').all(|route| {
        let Some((address, mask)) = route.trim().split_once('/') else {
            return false;
        };
        let Ok(ip) = address.parse::<IpAddr>() else {
            return false;
        };
        let max_mask = if ip.is_ipv4() { 32 } else { 128 };
        mask.bytes().all(|byte| byte.is_ascii_digit())
            && mask.parse::<u8>().is_ok_and(|mask| mask <= max_mask)
    });
    if !valid {
        return Err("Укажите IPv4 или IPv6 сети в формате CIDR через запятую".into());
    }
    Ok(())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn work_dir(profile: &SshProfile) -> Result<&str, String> {
    let path = profile
        .work_dir
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .unwrap_or(DEFAULT_AWG_DIR);
    let path = path.trim_end_matches('/');
    if !path.starts_with('/')
        || !path[1..].split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        })
    {
        return Err("Укажите абсолютный путь к рабочей папке AmneziaWG Installer".into());
    }
    Ok(path)
}

fn script_path(profile: &SshProfile, directory: &str) -> Result<String, String> {
    let Some(path) = profile
        .script_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    else {
        return Ok(format!("{directory}/manage_amneziawg.sh"));
    };
    if !path.starts_with('/')
        || !path
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '-' | '_'))
    {
        return Err("Путь к manage_amneziawg.sh должен быть абсолютным".into());
    }
    Ok(path.to_owned())
}

fn build_manage_args(request: &ManageRequest) -> Result<Vec<String>, String> {
    let mut args = vec!["--no-color".to_string(), "--yes".to_string()];

    if request.json == Some(true) {
        if !matches!(
            request.action.as_str(),
            "add"
                | "remove"
                | "regen"
                | "modify"
                | "rename"
                | "backup"
                | "restore"
                | "check"
                | "restart"
                | "repair-module"
                | "expiry"
                | "port"
                | "exit-ip"
                | "block-ru"
        ) {
            return Err("Для этой команды нельзя запросить JSON-отчёт".into());
        }
        args.push("--json".into());
    }

    if let Some(mode) = request.apply_mode.as_deref() {
        if !matches!(mode, "syncconf" | "restart") {
            return Err("Неизвестный режим применения конфигурации".into());
        }
        args.push(format!("--apply-mode={mode}"));
    }

    match request.action.as_str() {
        "list" => {
            args.push("--json".into());
            if request.verbose.unwrap_or(true) {
                args.push("-v".into());
            }
            args.push("list".into());
        }
        "list-text" => args.extend(["-v".into(), "list".into()]),
        "stats" => args.extend(["--json".into(), "stats".into()]),
        "add" | "remove" => {
            let names = request
                .client_names
                .as_ref()
                .filter(|v| !v.is_empty())
                .ok_or("Не указаны клиенты")?;
            for name in names {
                validate_manage_client(name)?;
            }
            if request.action == "add" {
                if let Some(expires) = request.expires.as_deref().filter(|v| !v.is_empty()) {
                    validate_duration(expires)?;
                    args.push(format!("--expires={expires}"));
                }
                if let Some(routes) = request.allowed_ips.as_deref() {
                    validate_allowed_ips(routes)?;
                    args.push(format!("--allowed-ips={routes}"));
                }
                match &request.psk {
                    Some(PskMode::Enabled) => args.push("--psk".into()),
                    Some(PskMode::Disabled) => args.push("--no-psk".into()),
                    None => {}
                }
            }
            args.push(request.action.clone());
            args.extend(names.iter().cloned());
        }
        "regen" => {
            if request.reset_routes == Some(true) {
                args.push("--reset-routes".into());
            }
            args.push("regen".into());
            if let Some(names) = &request.client_names {
                if names.is_empty() {
                    return Err("Не указаны клиенты для перевыпуска".into());
                }
                for name in names {
                    validate_manage_client(name)?;
                }
                args.extend(names.iter().cloned());
            } else if let Some(client) = request.client.as_deref().filter(|name| !name.is_empty()) {
                validate_manage_client(client)?;
                args.push(client.into());
            }
        }
        "expiry" => {
            let client = request.client.as_deref().ok_or("Не указан клиент")?;
            validate_manage_client(client)?;
            args.extend(["expiry".into(), client.into()]);
            match (
                request.expiry_action.unwrap_or(ExpiryAction::Show),
                request.expires.as_deref(),
            ) {
                (ExpiryAction::Show, None) => {}
                (ExpiryAction::Clear, None) => args.push("clear".into()),
                (action @ (ExpiryAction::Set | ExpiryAction::Extend), Some(duration)) => {
                    validate_duration(duration)?;
                    args.push(
                        if matches!(action, ExpiryAction::Set) {
                            "set"
                        } else {
                            "extend"
                        }
                        .into(),
                    );
                    args.push(duration.into());
                }
                (ExpiryAction::Set | ExpiryAction::Extend, None) => {
                    return Err("Не указан срок действия".into())
                }
                _ => return Err("Для этого действия срок указывать не нужно".into()),
            }
        }
        "port" => {
            let port = request
                .listen_port
                .filter(|port| *port != 0)
                .ok_or("Укажите UDP-порт от 1 до 65535")?;
            args.extend(["port".into(), port.to_string()]);
        }
        "exit-ip" => {
            let value = request
                .exit_ip
                .as_deref()
                .ok_or("Укажите IPv4-адрес выхода или off")?;
            let address = if value == "off" {
                value.to_owned()
            } else {
                value
                    .parse::<Ipv4Addr>()
                    .map_err(|_| "Укажите IPv4-адрес выхода или off")?
                    .to_string()
            };
            args.extend(["exit-ip".into(), address]);
        }
        "block-ru" => {
            let action = match request.block_ru_action.unwrap_or(BlockRuAction::Status) {
                BlockRuAction::Status => "status",
                BlockRuAction::On => "on",
                BlockRuAction::Off => "off",
                BlockRuAction::Update => "update",
            };
            args.extend(["block-ru".into(), action.into()]);
        }
        "rename" => {
            let client = request.client.as_deref().ok_or("Не указан клиент")?;
            let new_name = request.new_name.as_deref().ok_or("Не указано новое имя")?;
            validate_manage_client(client)?;
            validate_manage_client(new_name)?;
            if client == new_name {
                return Err("Новое имя совпадает с текущим".into());
            }
            args.extend(["rename".into(), client.into(), new_name.into()]);
        }
        "modify" => {
            let client = request.client.as_deref().ok_or("Не указан клиент")?;
            validate_manage_client(client)?;
            let parameter = request.parameter.as_deref().ok_or("Не указан параметр")?;
            if !matches!(
                parameter,
                "DNS" | "Endpoint" | "AllowedIPs" | "PersistentKeepalive"
            ) {
                return Err("Этот параметр нельзя изменять".into());
            }
            let value = request
                .value
                .as_deref()
                .filter(|v| !v.is_empty())
                .ok_or("Не указано значение")?;
            if value.contains(['\n', '\r', '\0']) || value.len() > 4096 {
                return Err("Некорректное значение параметра".into());
            }
            args.extend([
                "modify".into(),
                client.into(),
                parameter.into(),
                value.into(),
            ]);
        }
        "backup" | "check" | "show" | "restart" | "repair-module" | "help" => {
            args.push(request.action.clone());
        }
        "restore" => {
            let path = request
                .backup_path
                .as_deref()
                .ok_or("Не выбран файл резервной копии")?;
            args.extend(["restore".into(), path.into()]);
        }
        "diagnose" => {
            if let Some(carrier) = request.carrier.as_deref().filter(|v| !v.is_empty()) {
                validate_simple(carrier, "оператор")?;
                args.push(format!("--carrier={carrier}"));
            }
            args.push("diagnose".into());
        }
        _ => return Err("Команда не разрешена приложением".into()),
    }
    Ok(args)
}

fn ssh_stream() -> io::Result<(UnixStream, Stdio)> {
    let (reader, writer) = UnixStream::pair()?;
    reader.set_nonblocking(true)?;
    Ok((reader, Stdio::from(OwnedFd::from(writer))))
}

fn drain_ssh_stream(stream: &mut Option<UnixStream>, output: &mut Vec<u8>) -> io::Result<bool> {
    let Some(reader) = stream else {
        return Ok(false);
    };
    let mut buffer = [0; 16 * 1024];
    match reader.read(&mut buffer) {
        Ok(0) => *stream = None,
        Ok(count) => output.extend_from_slice(&buffer[..count]),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            return Ok(false)
        }
        Err(error) => return Err(error),
    }
    Ok(true)
}

fn ssh_output(mut command: Command, timeout: Duration) -> Result<Output, String> {
    let setup_error = |error| format!("Не удалось запустить SSH: {error}");
    // The SSH master can retain output descriptors after the local client exits.
    // Nonblocking readers let us close both streams at the deadline in that case.
    let (stdout_reader, stdout_writer) = ssh_stream().map_err(setup_error)?;
    let (stderr_reader, stderr_writer) = ssh_stream().map_err(setup_error)?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout_writer)
        .stderr(stderr_writer)
        .spawn()
        .map_err(setup_error)?;
    drop(command);
    let deadline = Instant::now() + timeout;
    let mut stdout_reader = Some(stdout_reader);
    let mut stderr_reader = Some(stderr_reader);
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let connection_error = |error| format!("{SSH_CONNECTION_LOST}: {error}");
    let result = loop {
        let progress = drain_ssh_stream(&mut stdout_reader, &mut stdout).and_then(|stdout_read| {
            drain_ssh_stream(&mut stderr_reader, &mut stderr)
                .map(|stderr_read| stdout_read || stderr_read)
        });
        match child
            .try_wait()
            .and_then(|status| progress.map(|read| (status, read)))
        {
            Ok((Some(status), _)) if stdout_reader.is_none() && stderr_reader.is_none() => {
                break Ok(Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok((_, _)) if Instant::now() >= deadline => break Err(SSH_TIMEOUT_ERROR.into()),
            Ok((_, false)) => thread::sleep(Duration::from_millis(10)),
            Ok((_, true)) => {}
            Err(error) => break Err(connection_error(error)),
        };
    };
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

fn execute_ssh(profile: &SshProfile, remote_command: &str) -> Result<Output, String> {
    validate_simple(&profile.host, "сервер")?;
    validate_simple(&profile.user, "пользователь")?;
    if profile.port == 0 {
        return Err("Некорректный SSH-порт".into());
    }
    let (identity_file, _temporary_key) = prepare_identity(&profile)?;
    let session = session_for(profile);
    let port = profile.port.to_string();
    let mut command = Command::new("/usr/bin/ssh");
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=12",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=2",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPersist=180",
        "-o",
        &format!("ControlPath={}", session.socket.to_string_lossy()),
        "-p",
        &port,
    ]);
    command.args(["-o", "IdentitiesOnly=yes", "-i", &identity_file]);
    command.arg(&session.destination);
    command.arg(remote_command);
    let output = ssh_output(command, SSH_TIMEOUT)?;
    if output.status.success() && session.socket.exists() {
        if let Ok(mut active) = sessions().lock() {
            active.insert(session);
        }
    }
    Ok(output)
}

#[tauri::command(async)]
fn run_manage(profile: SshProfile, request: ManageRequest) -> Result<CommandResult, String> {
    let args = build_manage_args(&request)?;
    if request.action == "restore" {
        backup_filename(
            &backup_dir(&profile)?,
            args.last().ok_or("Не выбран файл резервной копии")?,
        )?;
    }
    let mut result = execute_manage(&profile, &args)?;
    if request.json == Some(true) {
        result.report = parse_manage_report(&request.action, &result.stdout);
        if request.action == "check" && result.report.is_some() {
            result.health = parse_server_health(&result.stdout, &result.stderr);
        }
    }
    Ok(result)
}

fn parse_manage_report(action: &str, stdout: &str) -> Option<ManageReport> {
    let mut report: ManageReport = serde_json::from_str(stdout).ok()?;
    if report.command != action {
        return None;
    }
    if matches!(action, "port" | "exit-ip" | "block-ru") {
        report.network = serde_json::from_str(stdout).ok();
    }
    if action == "rename" && report.ok {
        report.rename = Some(serde_json::from_str(stdout).ok()?);
    }
    Some(report)
}

fn parse_server_health(stdout: &str, stderr: &str) -> Option<ServerHealth> {
    let mut health: ServerHealth = serde_json::from_str(stdout).ok()?;
    health.versions = ServerVersions::from_check(stdout);
    if let Some(checked) = parse_checked_exit_ip(stderr) {
        if health.exit_ip.is_none() {
            health.exit_ip = Some(Some(checked.address));
        }
        if health.exit_ip.flatten() == Some(checked.address) {
            health.exit_ip_on_interface = Some(checked.on_interface);
        }
    }
    Some(health)
}

fn parse_checked_exit_ip(stderr: &str) -> Option<ExitIpHealth> {
    // Older check responses only report this address in stderr. The interface check is still text-only.
    let mut messages = stderr.lines().filter_map(|line| {
        let (_, entry) = line.strip_prefix('[')?.split_once("] ")?;
        let (level, message) = entry.split_once(": ")?;
        matches!(level, "INFO" | "WARN" | "ERROR").then_some(message.trim())
    });
    messages.find(|message| matches!(*message, "Адрес выхода:" | "Exit address:"))?;
    let (address, status) = messages.next()?.strip_prefix("- ")?.split_once(' ')?;
    let on_interface = match status {
        "на интерфейсе сервера." | "is on a server interface." => true,
        status
            if status.starts_with("нет на интерфейсах сервера:")
                || status.starts_with("is not on any server interface:") =>
        {
            false
        }
        _ => return None,
    };
    Some(ExitIpHealth {
        address: address.parse().ok()?,
        on_interface,
    })
}

fn execute_manage(profile: &SshProfile, manage_args: &[String]) -> Result<CommandResult, String> {
    let directory = work_dir(profile)?;
    let path = script_path(profile, directory)?;
    let mut remote_parts = Vec::new();
    if profile.use_sudo && profile.user != "root" {
        remote_parts.extend(["sudo".to_string(), "-n".to_string()]);
    }
    remote_parts.extend(["bash".to_string(), shell_quote(&path)]);
    remote_parts.extend(manage_args.iter().map(|arg| shell_quote(arg)));
    let output = execute_ssh(profile, &remote_parts.join(" "))?;
    Ok(CommandResult {
        success: output.status.success(),
        exit_code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        display_command: format!("manage_amneziawg.sh {}", manage_args.join(" ")),
        report: None,
        health: None,
    })
}

#[tauri::command(async)]
fn detect_server_version(profile: SshProfile) -> Result<Option<ServerVersions>, String> {
    let check = execute_manage(&profile, &["--json".into(), "check".into()])?;
    if let Some(versions) = ServerVersions::from_check(&check.stdout) {
        return Ok(Some(versions));
    }
    if check.exit_code == 255 {
        return Ok(None);
    }
    let help = execute_manage(&profile, &["help".into()])?;
    Ok(if help.success {
        ServerVersions::from_help(&help.stdout)
    } else {
        None
    })
}

fn sudo_prefix(profile: &SshProfile) -> &'static str {
    if profile.use_sudo && profile.user != "root" {
        "sudo -n "
    } else {
        ""
    }
}

#[tauri::command(async)]
fn read_client_file(
    profile: SshProfile,
    client: String,
    file_type: String,
    dir: Option<String>,
) -> Result<RemoteFile, String> {
    validate_client(&client)?;
    let (extension, mime_type) = match file_type.as_str() {
        "conf" => ("conf", "text/plain"),
        "qr" => ("png", "image/png"),
        "vpnuri" => ("vpnuri", "text/plain"),
        "vpnqr" => ("vpnuri.png", "image/png"),
        _ => return Err("Этот тип файла не разрешён".into()),
    };
    let file_name = format!("{client}.{extension}");
    let work_dir = work_dir(&profile)?;
    let dir = dir
        .as_deref()
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
        .unwrap_or(work_dir);
    let directory = Path::new(dir);
    let valid_directory = directory.strip_prefix(work_dir).is_ok_and(|relative| {
        relative
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
    });
    if !valid_directory || dir.contains(['\n', '\r', '\0']) {
        return Err("Недопустимый каталог файлов клиента".into());
    }
    let path = directory.join(&file_name);
    read_remote_file(&profile, &path.to_string_lossy(), &file_name, mime_type)
}

#[tauri::command(async)]
fn list_backups(profile: SshProfile) -> Result<Vec<BackupInfo>, String> {
    let directory = backup_dir(&profile)?;
    let remote = format!(
        "{}find {} -maxdepth 1 -type f -name 'awg_backup_*.tar.gz' -printf '%f\\t%s\\t%T@\\n'",
        sudo_prefix(&profile),
        shell_quote(&directory)
    );
    let output = execute_ssh(&profile, &remote)?;
    if !output.status.success() {
        return Err(remote_error(&output));
    }
    Ok(parse_backups(
        &directory,
        &String::from_utf8_lossy(&output.stdout),
    ))
}

fn parse_backups(directory: &str, stdout: &str) -> Vec<BackupInfo> {
    let mut backups: Vec<_> = stdout
        .lines()
        .filter_map(|line| {
            let (name, metadata) = line.split_once('\t')?;
            let (size, modified_at) = metadata.split_once('\t')?;
            let modified_at: f64 = modified_at.parse().ok()?;
            if !is_backup_filename(name) || !modified_at.is_finite() {
                return None;
            }
            Some(BackupInfo {
                name: name.into(),
                path: format!("{directory}/{name}"),
                size: size.parse().ok()?,
                modified_at,
            })
        })
        .collect();
    backups.sort_by(|a, b| {
        b.modified_at
            .total_cmp(&a.modified_at)
            .then_with(|| b.name.cmp(&a.name))
    });
    backups
}

fn backup_dir(profile: &SshProfile) -> Result<String, String> {
    Ok(format!("{}/backups", work_dir(profile)?))
}

fn is_backup_filename(name: &str) -> bool {
    name.strip_prefix("awg_backup_")
        .and_then(|name| name.strip_suffix(".tar.gz"))
        .is_some_and(|stem| {
            !stem.is_empty()
                && stem
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        })
}

fn backup_filename<'a>(directory: &str, path: &'a str) -> Result<&'a str, String> {
    path.strip_prefix(&format!("{directory}/"))
        .filter(|name| is_backup_filename(name))
        .ok_or_else(|| "Недопустимый путь резервной копии".into())
}

#[tauri::command(async)]
fn read_backup(profile: SshProfile, path: String) -> Result<RemoteFile, String> {
    let name = backup_filename(&backup_dir(&profile)?, &path)?;
    read_remote_file(&profile, &path, name, "application/gzip")
}

fn read_remote_file(
    profile: &SshProfile,
    path: &str,
    name: &str,
    mime_type: &str,
) -> Result<RemoteFile, String> {
    let output = execute_ssh(
        profile,
        &format!(
            "{}base64 -w 0 -- {}",
            sudo_prefix(profile),
            shell_quote(path)
        ),
    )?;
    if !output.status.success() {
        return Err(remote_error(&output));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let base64 = stdout.trim();
    if base64.is_empty() {
        return Err(format!("Файл {name} пуст"));
    }
    Ok(RemoteFile {
        name: name.into(),
        mime_type: mime_type.into(),
        base64: base64.into(),
    })
}

fn remote_error(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let message = stderr.trim();
    if message.is_empty() {
        format!(
            "Команда на сервере завершилась с кодом {}",
            output.status.code().unwrap_or(-1)
        )
    } else {
        message.to_string()
    }
}

#[tauri::command(async)]
fn delete_backup(profile: SshProfile, path: String) -> Result<(), String> {
    backup_filename(&backup_dir(&profile)?, &path)?;
    let output = execute_ssh(
        &profile,
        &format!("{}rm -- {}", sudo_prefix(&profile), shell_quote(&path)),
    )?;
    if output.status.success() {
        Ok(())
    } else if matches!(output.status.code(), None | Some(255)) {
        Err(format!("{SSH_CONNECTION_LOST}: {}", remote_error(&output)))
    } else {
        Err(remote_error(&output))
    }
}

#[tauri::command]
fn show_main_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window.show().map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    start_keepalive();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            run_manage,
            detect_server_version,
            read_client_file,
            list_backups,
            read_backup,
            delete_backup,
            show_main_window
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                close_all_sessions();
                window.app_handle().exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                close_all_sessions();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_output_keeps_both_streams_and_the_exit_status() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf out; printf err >&2; exit 7"]);
        let output = ssh_output(command, Duration::from_secs(5)).unwrap();
        assert_eq!(output.status.code(), Some(7));
        assert_eq!(output.stdout, b"out");
        assert_eq!(output.stderr, b"err");
    }

    #[test]
    fn ssh_output_times_out_a_process_that_never_replies() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        let result = ssh_output(command, Duration::from_millis(100));
        assert_eq!(result.unwrap_err(), SSH_TIMEOUT_ERROR);
    }

    #[test]
    fn ssh_output_times_out_if_a_background_process_keeps_the_streams_open() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "/bin/sleep 1 & exit 0"]);
        let result = ssh_output(command, Duration::from_millis(100));
        assert_eq!(result.unwrap_err(), SSH_TIMEOUT_ERROR);
    }

    #[test]
    fn ssh_sessions_are_separate_for_different_keys() {
        let mut profile = SshProfile {
            host: "vpn.example.com".into(),
            port: 22,
            user: "root".into(),
            identity_file: Some("/keys/first".into()),
            private_key: None,
            use_sudo: false,
            script_path: None,
            work_dir: None,
        };
        let first = session_for(&profile);
        assert_eq!(first, session_for(&profile));
        profile.identity_file = Some("/keys/second".into());
        assert_ne!(first, session_for(&profile));
        profile.identity_file = None;
        profile.private_key = Some("first pasted key".into());
        let pasted = session_for(&profile);
        profile.private_key = Some("second pasted key".into());
        assert_ne!(pasted, session_for(&profile));
    }

    fn request(action: &str) -> ManageRequest {
        ManageRequest {
            action: action.into(),
            json: None,
            client_names: None,
            client: None,
            new_name: None,
            parameter: None,
            value: None,
            expires: None,
            expiry_action: None,
            psk: None,
            allowed_ips: None,
            reset_routes: None,
            listen_port: None,
            exit_ip: None,
            block_ru_action: None,
            carrier: None,
            backup_path: None,
            verbose: None,
            apply_mode: None,
        }
    }

    #[test]
    fn creates_machine_readable_list_command() {
        let args = build_manage_args(&request("list")).unwrap();
        assert_eq!(args, ["--no-color", "--yes", "--json", "-v", "list"]);
    }

    #[test]
    fn uses_psk_flags_only_when_requested() {
        let mut input = request("add");
        input.client_names = Some(vec!["phone".into()]);
        assert_eq!(
            build_manage_args(&input).unwrap(),
            ["--no-color", "--yes", "add", "phone"]
        );

        input.psk = Some(PskMode::Enabled);
        assert!(build_manage_args(&input).unwrap().contains(&"--psk".into()));
        input.psk = Some(PskMode::Disabled);
        assert!(build_manage_args(&input)
            .unwrap()
            .contains(&"--no-psk".into()));
    }

    #[test]
    fn builds_batch_regen_and_rejects_an_empty_selection() {
        let mut input = request("regen");
        input.json = Some(true);
        input.client_names = Some(vec!["phone".into(), "laptop".into()]);
        assert_eq!(
            build_manage_args(&input).unwrap(),
            ["--no-color", "--yes", "--json", "regen", "phone", "laptop"]
        );
        input.client_names = Some(vec![]);
        assert!(build_manage_args(&input).is_err());
        input.client_names = Some(vec!["-v".into()]);
        assert!(build_manage_args(&input).is_err());
        input.client_names = None;
        assert_eq!(
            build_manage_args(&input).unwrap(),
            ["--no-color", "--yes", "--json", "regen"]
        );
    }

    #[test]
    fn builds_rename_arguments_and_rejects_invalid_names() {
        let mut input = request("rename");
        input.json = Some(true);
        assert!(build_manage_args(&input).is_err());
        input.client = Some("phone".into());
        assert!(build_manage_args(&input).is_err());

        input.new_name = Some("anna-phone_2".into());
        assert_eq!(
            build_manage_args(&input).unwrap(),
            [
                "--no-color",
                "--yes",
                "--json",
                "rename",
                "phone",
                "anna-phone_2"
            ]
        );

        input.new_name = Some("a".repeat(63));
        assert!(build_manage_args(&input).is_ok());
        input.new_name = Some("a".repeat(64));
        assert!(build_manage_args(&input).is_err());

        for invalid in ["", "phone", "new name", "name;id", "--json", "-v", "-h"] {
            input.new_name = Some(invalid.into());
            assert!(build_manage_args(&input).is_err(), "accepted {invalid:?}");
        }
        input.new_name = Some("new_phone".into());
        input.client = Some("--help".into());
        assert!(build_manage_args(&input).is_err());
    }

    #[test]
    fn parses_rename_success_and_server_errors_separately() {
        let success = parse_manage_report(
            "rename",
            r#"{"command":"rename","ok":true,"old":"phone","new":"anna-phone","conf":null,"qr":null,"vpnuri":null,"expires_at":null,"expires_at_error":null}"#,
        )
        .unwrap();
        let rename = success.rename.unwrap();
        assert_eq!(rename.old, "phone");
        assert_eq!(rename.new, "anna-phone");

        let conflict = parse_manage_report(
            "rename",
            r#"{"command":"rename","ok":false,"error":"name already in use","rc":1}"#,
        )
        .unwrap();
        assert!(!conflict.ok);
        assert!(conflict.rename.is_none());
        assert_eq!(conflict.error.as_deref(), Some("name already in use"));
        assert!(
            parse_manage_report("rename", r#"{"command":"rename","ok":true,"old":"phone"}"#)
                .is_none()
        );
    }

    #[test]
    fn builds_expiry_actions_and_checks_duration() {
        let mut input = request("expiry");
        input.json = Some(true);
        input.client = Some("guest".into());
        assert_eq!(
            build_manage_args(&input).unwrap(),
            ["--no-color", "--yes", "--json", "expiry", "guest"]
        );

        input.expiry_action = Some(ExpiryAction::Extend);
        assert!(build_manage_args(&input).is_err());
        for invalid in ["0d", "01d", "1000000d", "1m"] {
            input.expires = Some(invalid.into());
            assert!(build_manage_args(&input).is_err());
        }
        input.expires = Some("999999w".into());
        assert_eq!(
            &build_manage_args(&input).unwrap()[3..],
            ["expiry", "guest", "extend", "999999w"]
        );
        input.expiry_action = Some(ExpiryAction::Set);
        assert_eq!(
            &build_manage_args(&input).unwrap()[3..],
            ["expiry", "guest", "set", "999999w"]
        );
        input.expiry_action = Some(ExpiryAction::Clear);
        assert!(build_manage_args(&input).is_err());
        input.expires = None;
        assert_eq!(
            &build_manage_args(&input).unwrap()[3..],
            ["expiry", "guest", "clear"]
        );
    }

    #[test]
    fn accepts_mixed_cidr_routes_and_resets_only_when_requested() {
        let mut input = request("add");
        input.client_names = Some(vec!["phone".into()]);
        input.allowed_ips = Some("192.0.2.0/24, 2001:db8::/32".into());
        assert_eq!(
            build_manage_args(&input).unwrap(),
            [
                "--no-color",
                "--yes",
                "--allowed-ips=192.0.2.0/24, 2001:db8::/32",
                "add",
                "phone"
            ]
        );
        for invalid in [
            "192.0.2.0/33",
            "2001:db8::/129",
            "192.0.2.1",
            "192.0.2.0/24,",
        ] {
            input.allowed_ips = Some(invalid.into());
            assert!(build_manage_args(&input).is_err());
        }

        let mut regen = request("regen");
        regen.reset_routes = Some(true);
        regen.client_names = Some(vec!["phone".into()]);
        assert_eq!(
            build_manage_args(&regen).unwrap(),
            ["--no-color", "--yes", "--reset-routes", "regen", "phone"]
        );
        regen.client_names = None;
        assert_eq!(
            build_manage_args(&regen).unwrap(),
            ["--no-color", "--yes", "--reset-routes", "regen"]
        );
    }

    #[test]
    fn reads_failed_health_checks_with_or_without_newer_fields() {
        let mut check = serde_json::json!({
            "command": "check", "ok": false,
            "service": {"unit": "awg-quick@awg0", "active": false},
            "interface": {"name": "awg0", "present": false, "mtu": null, "addresses": []},
            "port": {"number": 0, "listening": false},
            "module": {"loaded": false},
            "clients": {"total": 2},
            "firewall": {"ufw_active": false, "port_allowed": false}
        });
        let legacy = parse_server_health(&check.to_string(), "").unwrap();
        assert!(!legacy.service.active);
        assert!(legacy.versions.is_none());
        assert!(legacy.port.init_mismatch.is_none());
        let legacy_json = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_json.get("endpoint").is_none());
        assert!(legacy_json.get("exit_ip").is_none());

        check["script_version"] = "6.4.0".into();
        check["protocol"] = "3.1".into();
        check["port"]["source"] = "listen_port".into();
        check["port"]["init_mismatch"] = true.into();
        let current = parse_server_health(&check.to_string(), "").unwrap();
        assert_eq!(current.versions.unwrap().script_version, "6.4.0");
        assert_eq!(current.port.source.as_deref(), Some("listen_port"));
        assert_eq!(current.port.init_mismatch, Some(true));
        assert_eq!(current.protocol.as_deref(), Some("3.1"));

        check["block_ru"] = serde_json::json!({
            "enabled": true, "in_force": null, "networks": null, "leftover": null,
            "unverified": "ipset не ответил"
        });
        let unverified = parse_server_health(&check.to_string(), "").unwrap();
        assert_eq!(unverified.clients.total, 2);
        let block = unverified.block_ru.unwrap();
        assert_eq!(block.in_force, None);
        assert_eq!(block.networks, None);
        assert_eq!(block.unverified.as_deref(), Some("ipset не ответил"));

        let diagnostics = concat!(
            "[2026-11-30 15:48:25] INFO: Exit address:\n",
            "[2026-11-30 15:48:25] ERROR:  - 203.0.113.7 is not on any server interface: warning\n",
        );
        let legacy = parse_server_health(&check.to_string(), diagnostics).unwrap();
        let legacy_json = serde_json::to_value(legacy).unwrap();
        assert_eq!(legacy_json["exit_ip"], "203.0.113.7");
        assert_eq!(legacy_json["exit_ip_on_interface"], false);

        check["script_version"] = "6.5.0".into();
        check["exit_ip"] = "198.51.100.7".into();
        for endpoint in ["203.0.113.1", "vpn.example.com", "[2001:db8::1]"] {
            check["endpoint"] = endpoint.into();
            let health = parse_server_health(&check.to_string(), diagnostics).unwrap();
            let json = serde_json::to_value(health).unwrap();
            assert_eq!(json["endpoint"], endpoint);
            assert_eq!(json["exit_ip"], "198.51.100.7");
            assert!(json["exit_ip_on_interface"].is_null());
        }

        check["exit_ip"] = "203.0.113.7".into();
        let health = parse_server_health(&check.to_string(), diagnostics).unwrap();
        assert_eq!(health.exit_ip_on_interface, Some(false));

        check["endpoint"] = serde_json::Value::Null;
        check["exit_ip"] = serde_json::Value::Null;
        let health = parse_server_health(&check.to_string(), diagnostics).unwrap();
        let json = serde_json::to_value(health).unwrap();
        assert_eq!(json.get("endpoint"), Some(&serde_json::Value::Null));
        assert_eq!(json.get("exit_ip"), Some(&serde_json::Value::Null));
        assert!(json["exit_ip_on_interface"].is_null());
    }

    #[test]
    fn reads_a_configured_exit_ip_from_ru_and_en_check_diagnostics() {
        let russian = concat!(
            "[2026-11-30 15:48:25] INFO: Адрес выхода:\n",
            "[2026-11-30 15:48:25] INFO:  - 203.0.113.7 на интерфейсе сервера.\n",
        );
        let english = concat!(
            "[2026-11-30 15:48:25] INFO: Exit address:\n",
            "[2026-11-30 15:48:25] ERROR:  - 203.0.113.7 is not on any server interface: client traffic still leaves\n",
        );
        let address = Ipv4Addr::new(203, 0, 113, 7);
        let active = parse_checked_exit_ip(russian).unwrap();
        assert_eq!(active.address, address);
        assert!(active.on_interface);
        let missing = parse_checked_exit_ip(english).unwrap();
        assert_eq!(missing.address, address);
        assert!(!missing.on_interface);
        assert!(parse_checked_exit_ip(
            "[2026-11-30 15:48:25] INFO:  - 203.0.113.7 is on a server interface."
        )
        .is_none());
    }

    #[test]
    fn validates_network_command_arguments() {
        let mut port = request("port");
        port.json = Some(true);
        port.listen_port = Some(0);
        assert!(build_manage_args(&port).is_err());
        port.listen_port = Some(65535);
        assert_eq!(
            build_manage_args(&port).unwrap(),
            ["--no-color", "--yes", "--json", "port", "65535"]
        );

        let mut exit = request("exit-ip");
        for (input, valid) in [
            ("203.0.113.7", true),
            ("off", true),
            ("203.0.113.256", false),
            ("2001:db8::1", false),
        ] {
            exit.exit_ip = Some(input.into());
            let args = build_manage_args(&exit);
            assert_eq!(args.is_ok(), valid);
            if let Ok(args) = args {
                assert_eq!(&args[2..], ["exit-ip", input]);
            }
        }

        let mut block = request("block-ru");
        assert_eq!(
            &build_manage_args(&block).unwrap()[2..],
            ["block-ru", "status"]
        );
        for (action, arg) in [
            (BlockRuAction::On, "on"),
            (BlockRuAction::Off, "off"),
            (BlockRuAction::Update, "update"),
        ] {
            block.block_ru_action = Some(action);
            assert_eq!(&build_manage_args(&block).unwrap()[2..], ["block-ru", arg]);
        }
    }

    #[test]
    fn distinguishes_changed_port_with_failed_profiles_from_a_rollback_error() {
        let changed = parse_manage_report("port", r#"{"command":"port","ok":false,"old":51820,"new":51821,"changed":true,"regenerated":7,"failed":2}"#).unwrap();
        assert!(!changed.ok);
        assert!(matches!(
            changed.network,
            Some(NetworkReport::Port {
                old: 51820,
                new: 51821,
                changed: true,
                regenerated: Some(7),
                failed: Some(2),
                ..
            })
        ));

        let rollback = parse_manage_report("port", r#"{"command":"port","ok":false,"error":"restart on the new port failed, rolled back","rc":1}"#).unwrap();
        assert!(!rollback.ok);
        assert!(rollback.network.is_none());
        assert_eq!(
            rollback.error.as_deref(),
            Some("restart on the new port failed, rolled back")
        );
    }

    #[test]
    fn keeps_block_effectiveness_independent_of_a_fresh_network_list() {
        let report = parse_manage_report("block-ru", r#"{"command":"block-ru","ok":true,"enabled":true,"in_force":true,"active":true,"rule":true,"rule_first":true,"networks":100,"changed":false}"#).unwrap();
        assert!(report.ok);
        assert!(matches!(
            report.network,
            Some(NetworkReport::BlockRu {
                enabled: true,
                in_force: Some(true),
                networks: Some(100),
                changed: false,
                ..
            })
        ));
        let off = parse_manage_report(
            "exit-ip",
            r#"{"command":"exit-ip","ok":true,"exit_ip":"","changed":true}"#,
        )
        .unwrap();
        assert!(
            matches!(off.network, Some(NetworkReport::ExitIp { exit_ip, changed: true }) if exit_ip.is_empty())
        );
    }

    #[test]
    fn reads_partial_results_without_treating_them_as_success() {
        let report = parse_manage_report("add", r#"{"command":"add","ok":false,"applied":true,"results":[{"name":"a","status":"created"},{"name":"b","status":"exists"}]}"#).unwrap();
        assert!(!report.ok);
        assert_eq!(report.applied, Some(true));
        assert_eq!(report.results[0].name, "a");
        assert_eq!(report.results[1].status, "exists");
        assert!(parse_manage_report("regen", r#"{"command":"add","ok":true}"#).is_none());
    }

    #[test]
    fn keeps_restore_rollback_status_and_leaves_diagnose_in_text_mode() {
        let report = parse_manage_report(
            "restore",
            r#"{"command":"restore","ok":false,"rolled_back":true,"rollback_complete":false}"#,
        )
        .unwrap();
        assert_eq!(report.rolled_back, Some(true));
        assert_eq!(report.rollback_complete, Some(false));
        let mut diagnose = request("diagnose");
        diagnose.json = Some(true);
        assert!(build_manage_args(&diagnose).is_err());
    }

    #[test]
    fn rejects_unknown_commands() {
        assert!(build_manage_args(&request("rm -rf / ")).is_err());
    }

    #[test]
    fn rejects_injected_client_name() {
        let mut input = request("add");
        input.client_names = Some(vec!["phone;reboot".into()]);
        assert!(build_manage_args(&input).is_err());
    }

    #[test]
    fn keeps_unverified_block_status_distinct_from_disabled() {
        let report = parse_manage_report(
            "block-ru",
            r#"{"command":"block-ru","ok":true,"enabled":true,"in_force":null,"active":true,"rule":null,"rule_first":null,"networks":null,"leftover":null,"unverified":"iptables не ответил","changed":false}"#,
        ).unwrap();
        assert!(matches!(report.network, Some(NetworkReport::BlockRu {
            enabled: true, in_force: None, rule: None, networks: None, unverified: Some(reason), ..
        }) if reason == "iptables не ответил"));
    }

    #[test]
    fn resolves_paths_from_the_profile_work_directory() {
        let mut profile: SshProfile = serde_json::from_str(
            r#"{"host":"vpn.example.test","port":22,"user":"root","useSudo":false}"#,
        )
        .unwrap();
        assert_eq!(work_dir(&profile).unwrap(), "/root/awg");
        profile.work_dir = Some(" /opt/awg/ ".into());
        let directory = work_dir(&profile).unwrap();
        assert_eq!(
            script_path(&profile, directory).unwrap(),
            "/opt/awg/manage_amneziawg.sh"
        );
        assert_eq!(backup_dir(&profile).unwrap(), "/opt/awg/backups");
        profile.script_path = Some("/opt/tools/manage_amneziawg_en.sh".into());
        assert_eq!(
            script_path(&profile, work_dir(&profile).unwrap()).unwrap(),
            "/opt/tools/manage_amneziawg_en.sh"
        );
        profile.work_dir = Some("/opt/../awg".into());
        assert!(work_dir(&profile).is_err());
    }

    #[test]
    fn restores_only_archive_paths_in_the_backup_directory() {
        let directory = "/srv/vpn/backups";
        let backups = parse_backups(
            directory,
            concat!(
                "awg_backup_old.tar.gz\t10\t123.5\n",
                "awg_backup_new.tar.gz\t20\t456.0\n",
                "awg_backup_invalid.tar.gz\tbad\t456.0\n",
                "other.tar.gz\t30\t789.0\n",
            ),
        );
        assert_eq!(backups.len(), 2);
        assert_eq!(backups[0].name, "awg_backup_new.tar.gz");
        let mut input = request("restore");
        input.backup_path = Some(backups[0].path.clone());
        assert_eq!(
            build_manage_args(&input).unwrap().last(),
            Some(&backups[0].path)
        );
        assert!(backup_filename(directory, &backups[0].path).is_ok());
        assert!(backup_filename(directory, "/root/awg/backups/awg_backup_new.tar.gz").is_err());
        assert!(
            backup_filename(directory, "/srv/vpn/backups/extra/awg_backup_new.tar.gz").is_err()
        );
        assert!(backup_filename(directory, "/srv/vpn/backups/other.tar.gz").is_err());
    }

    #[test]
    fn quotes_single_quotes_for_remote_shell() {
        assert_eq!(shell_quote("a'b"), "'a'\"'\"'b'");
    }

    #[test]
    fn reads_versions_from_failed_health_check() {
        let versions = ServerVersions::from_check(
            r#"{"command":"check","ok":false,"script_version":"6.4.0","common_version":"6.4.1"}"#,
        )
        .unwrap();
        assert_eq!(versions.script_version, "6.4.0");
        assert_eq!(versions.common_version.as_deref(), Some("6.4.1"));
        assert!(ServerVersions::from_check(r#"{"command":"check","ok":false,"rc":1}"#).is_none());
    }

    #[test]
    fn reads_legacy_help_headers_in_both_languages() {
        for header in [
            "Скрипт управления AmneziaWG",
            "Скрипт управления AmneziaWG 2.0",
            "AmneziaWG management script",
            "AmneziaWG 2.0 management script",
        ] {
            let help = format!("\n{header} (v5.19.0)\nUsage: ...");
            let versions = ServerVersions::from_help(&help).unwrap();
            assert_eq!(versions.script_version, "5.19.0");
            assert!(versions.common_version.is_none());
        }
        assert!(ServerVersions::from_help("Other script (v5.19.0)").is_none());
        assert!(ServerVersions::from_help("AmneziaWG management script (v5.19)").is_none());
    }
}
