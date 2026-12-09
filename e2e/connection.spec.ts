import { expect, test } from "@playwright/test";
import { backup, client, openManager } from "./manager-fixture";

test("keeps independent table sort orders per connection after restarting", async ({ page }) => {
  await openManager(page, { startWithoutProfiles: true });
  const settings = page.locator(".connection-modal");
  const openSettings = page.getByRole("button", { name: /Подключение$/ });
  const clients = page.getByRole("button", { name: /Клиенты$/ }).first();
  const stats = page.getByRole("button", { name: /Статистика$/ }).first();

  async function connectTo(host: string) {
    await settings.getByLabel("Адрес сервера").fill(host);
    await settings.getByLabel("Путь к приватному ключу").fill("/test/key");
    await settings.getByRole("button", { name: "Подключиться" }).click();
    await expect(settings).toHaveCount(0);
  }

  const ipv4 = page.getByRole("columnheader", { name: "IPv4", exact: true });
  const received = page.getByRole("columnheader", { name: "Получено", exact: true });
  const sent = page.getByRole("columnheader", { name: "Отправлено", exact: true });
  const clientName = page.getByRole("columnheader", { name: "Имя", exact: true });
  const statsName = page.getByRole("columnheader", { name: "Клиент", exact: true });

  await connectTo("first.example.test");
  await clients.click();
  await ipv4.getByRole("button").click();
  await ipv4.getByRole("button").click();
  await expect(ipv4).toHaveAttribute("aria-sort", "descending");
  await stats.click();
  await received.getByRole("button").click();
  await expect(received).toHaveAttribute("aria-sort", "ascending");

  await openSettings.click();
  await connectTo("second.example.test");
  await clients.click();
  await expect(clientName).toHaveAttribute("aria-sort", "ascending");
  await clientName.getByRole("button").click();
  await stats.click();
  await expect(statsName).toHaveAttribute("aria-sort", "ascending");
  await sent.getByRole("button").click();
  await sent.getByRole("button").click();

  await page.reload();
  await expect(settings).toBeVisible();
  const picker = settings.getByLabel("Сохранённый профиль");
  await picker.selectOption("root@first.example.test:22");
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(settings).toHaveCount(0);
  await clients.click();
  await expect(ipv4).toHaveAttribute("aria-sort", "descending");
  await stats.click();
  await expect(received).toHaveAttribute("aria-sort", "ascending");

  await openSettings.click();
  await picker.selectOption("root@second.example.test:22");
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(settings).toHaveCount(0);
  await clients.click();
  await expect(clientName).toHaveAttribute("aria-sort", "descending");
  await stats.click();
  await expect(sent).toHaveAttribute("aria-sort", "descending");
});

test("creates a connection from an empty form and reconnects with the saved settings", async ({ page }) => {
  const { connectionProfiles } = await openManager(page, { startWithoutProfiles: true });
  const settings = page.locator(".connection-modal");
  const sudo = settings.getByRole("checkbox", { name: /Выполнять через sudo/ });
  await expect(settings.getByLabel("Пользователь")).toHaveValue("root");
  await expect(settings.getByLabel("Порт")).toHaveValue("22");
  await expect(sudo).not.toBeChecked();
  await expect(settings.getByRole("button", { name: "Удалить" })).toBeDisabled();
  await expect(settings.getByRole("button", { name: "Сделать профилем по умолчанию" })).toBeDisabled();

  await settings.getByLabel("Название профиля").fill("Office VPN");
  await settings.getByLabel("Адрес сервера").fill("office.example.test");
  await settings.getByLabel("Пользователь").fill("operator");
  await expect(sudo).toBeChecked();
  await sudo.uncheck();
  await settings.getByLabel("Порт").fill("2222");
  await settings.getByLabel("Путь к приватному ключу").fill("/test/office-key");
  await settings.getByLabel("Рабочая папка").fill("/opt/awg");
  await settings.getByLabel(/Путь к скрипту/).fill("/opt/tools/manage_amneziawg_en.sh");
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(settings).toHaveCount(0);

  const profile = {
    host: "office.example.test", user: "operator", port: 2222, identityFile: "/test/office-key",
    privateKey: "", useSudo: false, workDir: "/opt/awg", scriptPath: "/opt/tools/manage_amneziawg_en.sh",
  };
  expect(connectionProfiles).toEqual([profile]);
  await expect(page.locator(".server-card").getByText(profile.scriptPath, { exact: true })).toBeVisible();
  await page.reload();
  await expect.poll(() => connectionProfiles).toEqual([profile, profile]);
  await page.getByRole("button", { name: /Подключение$/ }).click();
  await expect(settings.getByLabel("Название профиля")).toHaveValue("Office VPN");
  await expect(settings.getByLabel("Рабочая папка")).toHaveValue(profile.workDir);
  await expect(settings.getByLabel(/Путь к скрипту/)).toHaveValue(profile.scriptPath);
});

test("validates host and port and connects with an unsaved pasted key", async ({ page }) => {
  const { connectionProfiles } = await openManager(page, { startWithoutProfiles: true });
  const settings = page.locator(".connection-modal");
  const connect = settings.getByRole("button", { name: "Подключиться" });
  const host = settings.getByLabel("Адрес сервера");
  const port = settings.getByLabel("Порт");
  await connect.click();
  await expect(host).toBeFocused();
  await host.fill("vpn.example.test");
  await port.fill("65536");
  await connect.click();
  await expect(port).toBeFocused();
  expect(connectionProfiles).toEqual([]);
  await port.fill("22");

  const keyPath = settings.getByLabel("Путь к приватному ключу");
  const pastedKey = settings.getByLabel("Вставить приватный ключ");
  await pastedKey.fill("test key");
  await keyPath.fill("/test/key");
  await expect(pastedKey).toHaveValue("");
  await pastedKey.fill("test key");
  await expect(keyPath).toHaveValue("");
  await settings.getByRole("button", { name: "Сохранить профиль" }).click();
  await expect(settings.getByRole("alert")).toContainText("путь к ключу");
  await connect.click();
  await expect(settings).toHaveCount(0);
  expect(connectionProfiles).toEqual([expect.objectContaining({ identityFile: "", privateKey: "test key" })]);
  expect(await page.evaluate(() => localStorage.getItem("amneziawg.profiles"))).toBeNull();
});

test("saves without connecting, selects the default profile and confirms deletion", async ({ page }) => {
  const { connectionProfiles } = await openManager(page, { startWithoutProfiles: true });
  const settings = page.locator(".connection-modal");
  const picker = settings.getByLabel("Сохранённый профиль");
  const host = settings.getByLabel("Адрес сервера");
  const keyPath = settings.getByLabel("Путь к приватному ключу");
  const save = settings.getByRole("button", { name: /^(Сохранить профиль|Сохранено)$/ });

  await host.fill("vpn-one.example.test");
  await keyPath.fill("/test/key-one");
  await save.click();
  await expect(picker.locator("option")).toHaveCount(2);
  await host.fill("vpn-two.example.test");
  await keyPath.fill("/test/key-two");
  await save.click();
  await expect(picker.locator("option")).toHaveCount(3);
  expect(connectionProfiles).toEqual([]);

  const firstProfileId = "root@vpn-one.example.test:22";
  await picker.selectOption(firstProfileId);
  await expect(keyPath).toHaveValue("/test/key-one");
  const makeDefault = settings.getByRole("button", { name: "Сделать профилем по умолчанию" });
  const clearDefault = settings.getByRole("button", { name: "Снять отметку по умолчанию" });
  await makeDefault.click();
  await expect(clearDefault).toBeEnabled();
  await clearDefault.click();
  await expect(makeDefault).toBeEnabled();
  await makeDefault.click();
  await page.reload();
  await expect.poll(() => connectionProfiles.map(profile => profile.host)).toEqual(["vpn-one.example.test"]);
  await page.getByRole("button", { name: /Подключение$/ }).click();
  await expect(picker).toHaveValue(firstProfileId);

  const remove = settings.getByRole("button", { name: "Удалить" });
  const confirmation = page.getByRole("alertdialog");
  await remove.click();
  await expect(confirmation).toContainText("vpn-one.example.test");
  await confirmation.getByRole("button", { name: "Отмена" }).click();
  await expect(picker.locator("option")).toHaveCount(3);
  await remove.click();
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(picker.locator("option")).toHaveCount(2);
  await expect(host).toHaveValue("vpn-two.example.test");
  expect(await page.evaluate(() => localStorage.getItem("amneziawg.defaultProfile"))).toBeNull();
});

test("switches to an explicit script and falls back to the work directory when cleared", async ({ page }) => {
  const { connectionProfiles } = await openManager(page);
  const openSettings = page.getByRole("button", { name: /Подключение$/ });
  const settings = page.locator(".connection-modal");
  const scriptField = settings.getByLabel(/Путь к скрипту/);
  const connection = page.locator(".server-card");
  await openSettings.click();
  await settings.getByLabel("Рабочая папка").fill("/opt/awg");
  const scriptPath = "/opt/tools/manage_amneziawg_en.sh";
  await scriptField.fill(scriptPath);
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(connection.getByText(scriptPath, { exact: true })).toBeVisible();
  expect(connectionProfiles.at(-1)).toMatchObject({ workDir: "/opt/awg", scriptPath });

  await openSettings.click();
  await expect(scriptField).toHaveValue(scriptPath);
  await scriptField.clear();
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(connection.getByText("/opt/awg/manage_amneziawg.sh", { exact: true })).toBeVisible();
  expect(connectionProfiles.at(-1)).toMatchObject({ workDir: "/opt/awg", scriptPath: "" });
  await openSettings.click();
  await expect(scriptField).toHaveValue("");
});

test("clearing a saved work directory restores default client, backup and script paths", async ({ page }) => {
  const { connectionProfiles, fileRequests, requests } = await openManager(page);
  const openSettings = page.getByRole("button", { name: /Подключение$/ });
  const settings = page.locator(".connection-modal");
  const workDir = settings.getByLabel("Рабочая папка");
  await openSettings.click();
  await workDir.fill("/opt/awg");
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(settings).toHaveCount(0);
  await openSettings.click();
  await expect(workDir).toHaveValue("/opt/awg");
  await workDir.clear();
  await settings.getByRole("button", { name: "Подключиться" }).click();
  await expect(settings).toHaveCount(0);
  expect(connectionProfiles.at(-1)).toMatchObject({ workDir: "", scriptPath: "" });
  await expect(page.locator(".server-card").getByText("/root/awg/manage_amneziawg.sh", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: /Клиенты$/ }).first().click();
  await page.getByRole("row").filter({ hasText: client.name }).getByRole("button", { name: "Файлы" }).click();
  await expect.poll(() => fileRequests.map(request => request.dir)).toEqual(Array(4).fill(client.dir));
  await page.getByRole("dialog", { name: "Файлы клиента" }).getByRole("button", { name: "Закрыть" }).click();
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  await page.locator(".backup-list article").filter({ hasText: backup.name }).getByRole("button", { name: "Восстановить" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect.poll(() => requests.find(request => request.action === "restore")?.backupPath).toBe(backup.path);
});

for (const { field, error } of [
  { field: "Рабочая папка", error: "Укажите абсолютный путь к рабочей папке AmneziaWG Installer" },
  { field: "Путь к скрипту (необязательно)", error: "Путь к manage_amneziawg.sh должен быть абсолютным" },
]) {
  test(`invalid ${field} keeps the active connection and saved profile`, async ({ page }) => {
    let rejectedProfile = false;
    const invalidPath = "relative/path";
    const { connectionProfiles } = await openManager(page, {
      beforeManage: async (request, profile) => {
        if (request.action === "list" && [profile?.workDir, profile?.scriptPath].includes(invalidPath)) {
          rejectedProfile = true;
          throw new Error(error);
        }
      },
    });
    const stored = await page.evaluate(() => localStorage.getItem("amneziawg.profiles"));
    await page.getByRole("button", { name: /Подключение$/ }).click();
    const settings = page.locator(".connection-modal");
    await settings.getByLabel(field, { exact: true }).fill(invalidPath);
    await settings.getByRole("button", { name: "Подключиться" }).click();
    await expect(settings.getByRole("alert")).toContainText(error);
    await expect(settings.getByRole("alert")).toContainText("Активный сервер: root@vpn.example.test:22");
    expect(rejectedProfile).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem("amneziawg.profiles"))).toBe(stored);

    await settings.getByRole("button", { name: "Закрыть" }).click();
    await page.getByRole("button", { name: /Обновить$/ }).first().click();
    await expect.poll(() => connectionProfiles.length).toBe(2);
    expect(connectionProfiles[1]).toEqual(connectionProfiles[0]);
  });
}
