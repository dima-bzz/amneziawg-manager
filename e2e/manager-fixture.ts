import { expect, type Page } from "@playwright/test";

export const client = { name: "phone", ip: "10.9.9.5", dir: "/root/awg/clients", expires_at: null };
export const vpnLink = "vpn://fake-test-link";
export const backup = { name: "awg_backup_test.tar.gz", path: "/root/awg/backups/awg_backup_test.tar.gz", size: 2048, modifiedAt: 1760000000 };

const config = ["[Interface]", ...Array.from({ length: 28 }, (_, line) => `# Test config line ${line + 1}`)].join("\n");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c0AAAAASUVORK5CYII=";
const block = { enabled: false, in_force: false, networks: 123, leftover: true };
const extensions = { conf: "conf", vpnuri: "vpnuri", qr: "png", vpnqr: "vpnuri.png" };
type ClientFileType = keyof typeof extensions;
type ManageRequest = { action: string; json?: boolean; blockRuAction?: string; [key: string]: unknown };
type InvokeArgs = { request?: ManageRequest; client?: string; dir?: string; fileType?: ClientFileType; path?: string };
type ManagerOptions = {
  legacyList?: boolean;
  backupError?: string;
  interruptedAction?: string;
  beforeManage?: (request: ManageRequest) => Promise<void>;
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
  let backups = [backup];

  await page.route("https://api.github.com/repos/bivlked/amneziawg-installer/releases/latest", route =>
    route.fulfill({ json: { tag_name: "v6.8.0" }, headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.route("https://raw.githubusercontent.com/bivlked/amneziawg-installer/v6.8.0/awg_common.sh", route =>
    route.fulfill({ body: 'AWG_COMMON_VERSION="6.7.1"\n', headers: { "Access-Control-Allow-Origin": "*" } }));

  await page.exposeFunction("testTauriInvoke", async (command: string, args?: InvokeArgs) => {
    if (command === "show_main_window") return null;
    if (command === "plugin:app|version") return "1.3.0";
    if (command === "detect_server_version") return versions;
    if (command === "list_backups") {
      if (options.backupError) throw new Error(options.backupError);
      return backups;
    }
    if (command === "delete_backup" && args?.path) {
      deletedBackups.push(args.path);
      backups = backups.filter(item => item.path !== args.path);
      return null;
    }
    if (command === "run_manage" && args?.request) {
      const request = args.request;
      const { action } = request;
      actions.push(action);
      requests.push(request);
      await options.beforeManage?.(request);
      if (action === options.interruptedAction) {
        return managementResult(action, "", { success: false, exitCode: 255, stderr: "Test SSH connection lost" });
      }
      switch (action) {
        case "list":
          return managementResult("list --json", JSON.stringify([options.legacyList ? { name: client.name, ip: client.ip } : client]));
        case "list-text":
          return managementResult(action, "phone | 10.9.9.5 | Активен [осталось 7d]\n");
        case "stats":
          return managementResult(action, JSON.stringify([{ name: client.name, ip: client.ip, rx: 2048, tx: 4096, status_code: "active" }]));
        case "check":
          return managementResult("check --json", "Test health report", {
            report: { ok: true },
            health: {
              versions, service: { unit: "awg-quick@awg0", active: true },
              interface: { name: "awg0", present: true, mtu: 1280, addresses: ["10.9.9.1/24"] },
              port: { number: 51820, listening: true, source: "listen_port" },
              module: { loaded: true, version: "2.0.0" }, clients: { total: 1 },
              firewall: { ufw_active: false, port_allowed: false }, block_ru: block,
              protocol: "awg2", endpoint: "vpn.example.test", exit_ip: "203.0.113.7", exit_ip_on_interface: true,
            },
          });
        case "block-ru":
          if (request.blockRuAction !== "status") break;
          return managementResult("block-ru status --json", "Test block-ru status", {
            report: { ok: true, network: { command: "block-ru", ...block, active: false, rule: false, rule_first: false } },
          });
        case "diagnose":
          return managementResult(action, "Test diagnostic output");
        case "restart":
        case "repair-module":
          return managementResult(action, `Test result for ${action}`, { report: { ok: true } });
        case "add":
          return managementResult(action, "Client added", { report: { ok: true, results: [{ name: "tablet", status: "created" }] } });
      }
    }
    if (command === "read_client_file" && args?.fileType) {
      const { client: name, dir, fileType } = args;
      fileRequests.push({ name, dir, fileType });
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
  await page.addInitScript(() => {
    const testWindow = window as Window & { testTauriInvoke: (command: string, args?: unknown) => Promise<unknown> };
    Object.assign(testWindow, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: testWindow.testTauriInvoke },
    });
    localStorage.setItem("amneziawg.profiles", JSON.stringify([{
      id: "root@vpn.example.test:22", name: "Test VPN", host: "vpn.example.test", port: 22,
      user: "root", identityFile: "/test/key", useSudo: false, scriptPath: "/root/awg/manage_amneziawg.sh",
    }]));
  });
  await page.goto("/");
  await expect(page.getByText(versions.script_version, { exact: true }).first()).toBeVisible();
  return { actions, requests, fileRequests, deletedBackups };
}
