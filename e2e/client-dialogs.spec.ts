import { expect, test, type Locator, type Page } from "@playwright/test";

const client = { name: "phone", ip: "10.9.9.5", dir: "/root/awg/clients", expires_at: null };
const versions = { script_version: "6.7.0", common_version: "6.7.0" };
const config = ["[Interface]", ...Array.from({ length: 28 }, (_, line) => `# Test config line ${line + 1}`)].join("\n");
const vpnLink = "vpn://fake-test-link";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c0AAAAASUVORK5CYII=";
type ClientFileType = "conf" | "vpnuri" | "qr" | "vpnqr";

async function openClients(page: Page) {
  const actions: string[] = [];
  const fileRequests: { name?: string; dir?: string; fileType: ClientFileType }[] = [];
  await page.route(/https:\/\/(?:api\.github\.com|raw\.githubusercontent\.com)\//, route => route.abort());
  await page.exposeFunction("testTauriInvoke", (command: string, args?: {
    request?: { action: string };
    client?: string;
    dir?: string;
    fileType?: ClientFileType;
  }) => {
    if (command === "show_main_window") return null;
    if (command === "plugin:app|version") return "1.3.0";
    if (command === "detect_server_version") return versions;
    if (command === "run_manage" && args?.request) {
      const { action } = args.request;
      actions.push(action);
      if (action === "list") return {
        success: true, exitCode: 0, stdout: JSON.stringify([client]), stderr: "",
        displayCommand: "manage list --json", report: null, health: null,
      };
    }
    if (command === "read_client_file" && args?.fileType) {
      const { client: name, dir, fileType } = args;
      fileRequests.push({ name, dir, fileType });
      const extensions = { conf: "conf", vpnuri: "vpnuri", qr: "png", vpnqr: "vpnuri.png" };
      const text = fileType === "conf" ? config : vpnLink;
      const image = fileType === "qr" || fileType === "vpnqr";
      return {
        name: `${name}.${extensions[fileType]}`,
        mimeType: image ? "image/png" : "text/plain",
        base64: image ? png : Buffer.from(text).toString("base64"),
      };
    }
    throw new Error(`Unexpected Tauri command: ${command}`);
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
  await page.getByRole("button", { name: /Клиенты/ }).first().click();
  const row = page.getByRole("row").filter({ hasText: client.name });
  await expect(row.getByRole("button", { name: "Файлы" })).toBeEnabled();
  return { row, actions, fileRequests };
}

async function expectCompactDialog(dialog: Locator, maxHeight: number) {
  await expect(dialog).toBeVisible();
  const height = await dialog.evaluate(element => element.getBoundingClientRect().height);
  expect(height).toBeLessThan(maxHeight);
}

test("client files and QR stay compact and Escape returns without reloading", async ({ page }) => {
  const { row, fileRequests } = await openClients(page);
  await row.getByRole("button", { name: "Файлы" }).click();
  const files = page.getByRole("dialog", { name: "Файлы клиента" });
  await expect(files.getByText("phone.conf", { exact: true })).toBeVisible();
  await expect(files.getByText(vpnLink, { exact: true })).toBeVisible();
  await expectCompactDialog(files, 550);
  const configScrolls = await files.locator("pre").first().evaluate(element => element.scrollHeight > element.clientHeight);
  expect(configScrolls).toBe(true);
  expect(fileRequests).toHaveLength(4);
  for (const fileType of ["conf", "vpnuri", "qr", "vpnqr"]) {
    expect(fileRequests).toContainEqual({ name: client.name, dir: client.dir, fileType });
  }

  await files.getByRole("button", { name: "Показать QR" }).first().click();
  const qr = page.getByRole("dialog", { name: "QR для AmneziaWG", exact: true });
  await expect(qr.getByRole("img", { name: "QR для AmneziaWG" })).toBeVisible();
  await expect(qr.getByRole("button", { name: "Сохранить PNG" })).toBeVisible();
  await expectCompactDialog(qr, 540);
  await page.keyboard.press("Escape");
  await expect(files.getByText("phone.conf", { exact: true })).toBeVisible();
  expect(fileRequests).toHaveLength(4);
});

test("rename opens a compact form focused on the name field", async ({ page }) => {
  const { row, actions } = await openClients(page);
  await row.getByRole("button", { name: "Изменить", exact: true }).click();
  await row.getByRole("button", { name: "Переименовать" }).click();
  const rename = page.getByRole("dialog", { name: "Переименовать клиента" });
  const name = rename.getByRole("textbox", { name: /Новое имя/ });
  const submit = rename.getByRole("button", { name: "Переименовать" });
  await expect(name).toBeFocused();
  await expectCompactDialog(rename, 460);
  await expect(submit).toBeDisabled();
  await name.fill("phone-new");
  await expect(submit).toBeEnabled();
  await rename.getByRole("button", { name: "Закрыть" }).click();
  await expect(rename).toHaveCount(0);
  expect(actions).not.toContain("rename");
});

test("Escape cancels confirmation without sending a command", async ({ page }) => {
  const { actions } = await openClients(page);
  await page.getByRole("button", { name: "Перегенерировать все" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  expect(actions).not.toContain("regen");
});
