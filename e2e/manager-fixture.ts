import { expect, type Page } from "@playwright/test";

export const client = { name: "phone", ip: "10.9.9.5", dir: "/root/awg/clients", expires_at: null };
export const vpnLink = "vpn://fake-test-link";
export const backup = { name: "awg_backup_test.tar.gz", path: "/root/awg/backups/awg_backup_test.tar.gz", size: 2048, modifiedAt: 1760000000 };
export const createdBackup = { ...backup, name: "awg_backup_created.tar.gz", path: "/root/awg/backups/awg_backup_created.tar.gz" };

export const config = ["[Interface]", ...Array.from({ length: 28 }, (_, line) => `# Test config line ${line + 1}`)].join("\n");
export const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c0AAAAASUVORK5CYII=";
export const backupBytes = [31, 139, 8, 0, 0, 255];
const block = { enabled: false, in_force: false, networks: 123, leftover: true };
const activeBlock = { enabled: true, in_force: true, networks: 123, leftover: false, active: true, rule: true, rule_first: true };
const extensions = { conf: "conf", vpnuri: "vpnuri", qr: "png", vpnqr: "vpnuri.png" };
type ClientFileType = keyof typeof extensions;
type ManageRequest = { action: string; json?: boolean; blockRuAction?: string; [key: string]: unknown };
type TestProfile = { host: string; user: string; port: number; identityFile: string; privateKey: string; useSudo: boolean; workDir?: string; scriptPath: string };
type InvokeArgs = { request?: ManageRequest; client?: string; dir?: string; fileType?: ClientFileType; path?: string; options?: { defaultPath?: string }; text?: string; profile?: TestProfile };
type ManagerOptions = {
  legacyList?: boolean;
  backupError?: string;
  interruptedAction?: string;
  cancelSave?: boolean;
  missingFile?: ClientFileType;
  partialAdd?: boolean;
  blockEnabled?: boolean;
  blockUnverified?: boolean;
  failedProfile?: boolean;
  startWithoutProfiles?: boolean;
  restoreError?: boolean;
  secondClient?: boolean;
  clientRows?: (typeof client & { client_ipv6?: string; status_code?: string })[];
  statsRows?: { name: string; ip: string; rx: number; tx: number; last_handshake: number; status_code: string }[];
  beforeManage?: (request: ManageRequest, profile: TestProfile | undefined) => Promise<void>;
};

function managementResult(action: string, stdout: string, extra: Record<string, unknown> = {}) {
  return { success: true, exitCode: 0, stdout, stderr: "", displayCommand: `manage ${action}`, report: null, health: null, ...extra };
}

export async function openManager(page: Page, options: ManagerOptions = {}) {
  const versions = options.legacyList
    ? { script_version: "6.2.0", common_version: null }
    : { script_version: "6.7.0", common_version: "6.7.0" };
  const requests: ManageRequest[] = [];
  const actions: string[] = [];
  const fileRequests: { name?: string; dir?: string; fileType: ClientFileType }[] = [];
  const deletedBackups: string[] = [];
  const clipboard: string[] = [];
  const savedFiles: { path: string; bytes: number[] }[] = [];
  const saveDialogs: string[] = [];
  const connectionHosts: (string | undefined)[] = [];
  const connectionDirectories: (string | undefined)[] = [];
  const connectionProfiles: TestProfile[] = [];
  let backups = [backup];
  let clients = options.clientRows ?? (options.secondClient ? [client, { ...client, name: "tablet", ip: "10.9.9.6" }] : [client]);
  let listenPort = 51820;
  let exitIp: string | null = "203.0.113.7";
  let blockStatus = options.blockEnabled ? activeBlock : { ...block, active: false, rule: false, rule_first: false };
  const reportedBlock = () => options.blockUnverified ? {
    ...blockStatus, in_force: null, networks: null, rule: null, rule_first: null, leftover: null,
    unverified: "ipset не ответил",
  } : blockStatus;

  await page.route("https://api.github.com/repos/bivlked/amneziawg-installer/releases/latest", route =>
    route.fulfill({ json: { tag_name: "v6.8.0" }, headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.route("https://raw.githubusercontent.com/bivlked/amneziawg-installer/v6.8.0/awg_common.sh", route =>
    route.fulfill({ body: 'AWG_COMMON_VERSION="6.7.1"\n', headers: { "Access-Control-Allow-Origin": "*" } }));

  await page.exposeFunction("testTauriInvoke", async (command: string, args?: InvokeArgs | number[], ipcOptions?: { headers?: { path?: string } }) => {
    if (command === "plugin:fs|write_file" && Array.isArray(args) && ipcOptions?.headers?.path) {
      savedFiles.push({ path: decodeURIComponent(ipcOptions.headers.path), bytes: args });
      return null;
    }
    if (Array.isArray(args)) throw new Error(`Unexpected binary command: ${command}`);
    const backupPath = (name: string) => `${args?.profile?.workDir || "/root/awg"}/backups/${name}`;
    if (command === "show_main_window") return null;
    if (command === "plugin:app|version") return "1.3.0";
    if (command === "detect_server_version") return versions;
    if (command === "test:clipboard" && args?.text !== undefined) {
      clipboard.push(args.text);
      return null;
    }
    if (command === "plugin:dialog|save" && args?.options?.defaultPath) {
      saveDialogs.push(args.options.defaultPath);
      return options.cancelSave ? null : `/test/output/${args.options.defaultPath}`;
    }
    if (command === "plugin:opener|reveal_item_in_dir") return null;
    if (command === "read_backup" && args?.path === backupPath(backup.name)) {
      return { name: backup.name, mimeType: "application/gzip", base64: Buffer.from(backupBytes).toString("base64") };
    }
    if (command === "list_backups") {
      if (options.backupError) throw new Error(options.backupError);
      return backups.map(item => ({ ...item, path: backupPath(item.name) }));
    }
    if (command === "delete_backup" && args?.path) {
      deletedBackups.push(args.path);
      backups = backups.filter(item => backupPath(item.name) !== args.path);
      return null;
    }
    if (command === "run_manage" && args?.request) {
      const request = args.request;
      const { action } = request;
      actions.push(action);
      requests.push(request);
      await options.beforeManage?.(request, args.profile);
      if (action === options.interruptedAction) {
        return managementResult(action, "", { success: false, exitCode: 255, stderr: "Test SSH connection lost" });
      }
      switch (action) {
        case "list":
          connectionHosts.push(args.profile?.host);
          connectionDirectories.push(args.profile?.workDir);
          if (args.profile) connectionProfiles.push(args.profile);
          if (options.failedProfile && args.profile?.host === "unreachable.example.test") {
            return managementResult(action, "", { success: false, exitCode: 255, stderr: "Connection refused" });
          }
          return managementResult("list --json", JSON.stringify(options.legacyList ? [{ name: client.name, ip: client.ip }] : clients.map(item => ({
            ...item, dir: args.profile?.workDir ? `${args.profile.workDir}/clients` : item.dir,
          }))));
        case "list-text":
          return managementResult(action, "phone | 10.9.9.5 | Активен [осталось 7d]\n");
        case "stats":
          return managementResult(action, JSON.stringify(options.statsRows ?? [{ name: client.name, ip: client.ip, rx: 2048, tx: 4096, status_code: "active" }]));
        case "check":
          return managementResult("check --json", "Test health report", {
            report: { ok: true },
            health: {
              versions, service: { unit: "awg-quick@awg0", active: true },
              interface: { name: "awg0", present: true, mtu: 1280, addresses: ["10.9.9.1/24"] },
              port: { number: listenPort, listening: true, source: "listen_port" },
              module: { loaded: true, version: "2.0.0" }, clients: { total: 1 },
              firewall: { ufw_active: false, port_allowed: false }, block_ru: reportedBlock(),
              protocol: "awg2", endpoint: "vpn.example.test", exit_ip: exitIp, exit_ip_on_interface: exitIp ? true : null,
            },
          });
        case "block-ru": {
          const blockAction = request.blockRuAction;
          if (!blockAction) break;
          if (blockAction === "off" && options.blockUnverified) {
            return managementResult("block-ru off --json", "", {
              success: false, exitCode: 1, report: { ok: false, error: "Не удалось подтвердить снятие запрета" },
            });
          }
          if (blockAction === "on") blockStatus = activeBlock;
          if (blockAction === "off") blockStatus = { enabled: false, in_force: false, networks: 0, leftover: false, active: false, rule: false, rule_first: false };
          return managementResult(`block-ru ${blockAction} --json`, "Test block-ru status", {
            report: { ok: true, network: { command: "block-ru", ...reportedBlock(), changed: blockAction === "on" || blockAction === "off" } },
          });
        }
        case "diagnose":
          return managementResult(action, "Test diagnostic output");
        case "restart":
        case "repair-module":
          return managementResult(action, `Test result for ${action}`, { report: { ok: true } });
        case "add": {
          if (!Array.isArray(request.clientNames)) break;
          const names: string[] = request.clientNames;
          const created = options.partialAdd ? names.slice(0, 1) : names;
          clients = [...clients, ...created.map(name => ({ ...client, name }))];
          const results = names.map(name => ({ name, status: created.includes(name) ? "created" : "error" }));
          const ok = created.length === names.length;
          return managementResult(action, "Client add report", { success: ok, exitCode: ok ? 0 : 1, report: { ok, results } });
        }
        case "rename": {
          const old = String(request.client);
          const name = String(request.newName);
          clients = clients.map(item => item.name === old ? { ...item, name } : item);
          return managementResult(action, "Client renamed", { report: { ok: true, rename: { old, new: name } } });
        }
        case "modify":
          return managementResult(action, "Client updated", { report: { ok: true } });
        case "remove": {
          if (!Array.isArray(request.clientNames)) break;
          const names: string[] = request.clientNames;
          clients = clients.filter(item => !names.includes(item.name));
          return managementResult(action, "Clients removed", {
            report: { ok: true, results: names.map(name => ({ name, status: "removed" })) },
          });
        }
        case "regen":
          if (!Array.isArray(request.clientNames)) break;
          return managementResult(action, "Clients regenerated", {
            report: { ok: true, results: request.clientNames.map(name => ({ name, status: "regenerated" })) },
          });
        case "expiry":
          return managementResult(action, "Client expiry", { report: { ok: true, expires_at: null, expires_at_error: null } });
        case "backup":
          backups = [...backups, createdBackup];
          return managementResult(action, "Backup created", { report: { ok: true } });
        case "restore":
          if (options.restoreError) return managementResult(action, "Backup restore failed", {
            success: false, exitCode: 1,
            report: { ok: false, error: "Test restore failed", results: [], applied: false, rolled_back: true, rollback_complete: true },
          });
          return managementResult(action, "Backup restored", { report: { ok: true, applied: true } });
        case "exit-ip":
          exitIp = request.exitIp === "off" ? null : String(request.exitIp);
          return managementResult(action, "Exit IP updated", {
            report: { ok: true, network: { command: "exit-ip", exit_ip: exitIp ?? "", changed: true } },
          });
        case "port": {
          const old = listenPort;
          listenPort = Number(request.listenPort);
          return managementResult(action, "Port updated", {
            report: { ok: true, network: { command: "port", old, new: listenPort, changed: true, regenerated: 1, failed: 0 } },
          });
        }
      }
    }
    if (command === "read_client_file" && args?.fileType) {
      const { client: name, dir, fileType } = args;
      fileRequests.push({ name, dir, fileType });
      if (fileType === options.missingFile) throw new Error("Test file is missing");
      const text = fileType === "conf" ? config : vpnLink;
      const image = fileType === "qr" || fileType === "vpnqr";
      return {
        name: `${name}.${extensions[fileType]}`,
        mimeType: image ? "image/png" : "text/plain",
        base64: image ? png : Buffer.from(text).toString("base64"),
      };
    }
    throw new Error(`Unexpected Tauri command: ${command} ${args?.request?.action ?? ""}`);
  });
  await page.addInitScript(({ failedProfile, startWithoutProfiles }) => {
    const testWindow = window as Window & { testTauriInvoke: (command: string, args?: unknown, options?: unknown) => Promise<unknown> };
    Object.assign(testWindow, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: unknown, options?: unknown) =>
          testWindow.testTauriInvoke(command, args instanceof Uint8Array ? Array.from(args) : args, options),
      },
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text: string) => testWindow.testTauriInvoke("test:clipboard", { text }) },
    });
    if (startWithoutProfiles) return;
    const primary = {
      id: "root@vpn.example.test:22", name: "Test VPN", host: "vpn.example.test", port: 22,
      user: "root", identityFile: "/test/key", useSudo: false, scriptPath: "/root/awg/manage_amneziawg.sh",
    };
    const profiles = [primary];
    if (failedProfile) {
      profiles.push({ ...primary, name: "Unavailable VPN", host: "unreachable.example.test", id: "root@unreachable.example.test:22" });
      localStorage.setItem("amneziawg.defaultProfile", primary.id);
    }
    localStorage.setItem("amneziawg.profiles", JSON.stringify(profiles));
  }, { failedProfile: options.failedProfile ?? false, startWithoutProfiles: options.startWithoutProfiles ?? false });
  await page.goto("/");
  if (options.startWithoutProfiles) {
    await expect(page.getByRole("heading", { name: /Подключение к серверу/ })).toBeVisible();
  } else {
    await expect(page.getByText(versions.script_version, { exact: true }).first()).toBeVisible();
  }
  return { actions, requests, fileRequests, deletedBackups, clipboard, savedFiles, saveDialogs, connectionHosts, connectionDirectories, connectionProfiles };
}
