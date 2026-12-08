import { expect, test } from "@playwright/test";
import { backup, client, openManager } from "./manager-fixture";

test("overview shows the connected server and compares the library version with GitHub", async ({ page }) => {
  const { actions } = await openManager(page);
  const connection = page.locator(".server-card");
  await expect(connection.getByText("vpn.example.test", { exact: true })).toBeVisible();
  await expect(connection.getByRole("button", { name: "Доступна 6.7.1" })).toBeVisible();
  await expect(connection.getByText(/версии скрипта и библиотеки.*различаются/i)).toHaveCount(0);
  expect(actions).toEqual(["list"]);
});

test("connection settings show the saved SSH profile", async ({ page }) => {
  await openManager(page);
  await page.getByRole("button", { name: /Подключение$/ }).click();
  const settings = page.locator(".connection-modal");
  await expect(settings.getByLabel("Название профиля")).toHaveValue("Test VPN");
  await expect(settings.getByLabel("Адрес сервера")).toHaveValue("vpn.example.test");
  await expect(settings.getByLabel("Путь к приватному ключу")).toHaveValue("/test/key");
  await expect(settings.getByLabel("Рабочая папка")).toHaveValue("");
  await expect(settings.getByLabel("Рабочая папка")).toHaveAttribute("placeholder", "/root/awg");
  await settings.getByRole("button", { name: "Закрыть" }).click();
  await expect(settings).toHaveCount(0);
});

test("a custom work directory is saved and used for client files and backups", async ({ page }) => {
  const { connectionDirectories, fileRequests, requests, savedFiles, deletedBackups } = await openManager(page);
  const openSettings = page.getByRole("button", { name: /Подключение$/ });
  await openSettings.click();
  const settings = page.locator(".connection-modal");
  await settings.getByLabel("Рабочая папка").fill("/opt/awg");
  await expect(settings.getByLabel("Путь к скрипту")).toHaveAttribute("placeholder", "/opt/awg/manage_amneziawg.sh");
  await settings.getByRole("button", { name: /Подключиться/ }).click();
  await expect(settings).toHaveCount(0);
  expect(connectionDirectories.at(-1)).toBe("/opt/awg");
  await expect(page.locator(".server-card").getByText("/opt/awg", { exact: true })).toBeVisible();
  await openSettings.click();
  await expect(settings.getByLabel("Рабочая папка")).toHaveValue("/opt/awg");
  await settings.getByRole("button", { name: "Закрыть" }).click();
  await page.getByRole("button", { name: /Клиенты$/ }).first().click();
  await page.getByRole("row").filter({ hasText: client.name }).getByRole("button", { name: "Файлы" }).click();
  await expect.poll(() => fileRequests.map(request => request.dir)).toEqual(Array(4).fill("/opt/awg/clients"));
  await page.getByRole("dialog", { name: "Файлы клиента" }).getByRole("button", { name: "Закрыть" }).click();
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  const archive = page.locator(".backup-list article").filter({ hasText: backup.name });
  const path = `/opt/awg/backups/${backup.name}`;
  await archive.getByRole("button", { name: "Скачать" }).click();
  await expect.poll(() => savedFiles.map(file => file.path)).toEqual([`/test/output/${backup.name}`]);
  await archive.getByRole("button", { name: "Восстановить" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect.poll(() => requests.find(request => request.action === "restore")?.backupPath).toBe(path);
  await archive.getByRole("button", { name: "Удалить" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect.poll(() => deletedBackups).toEqual([path]);
});

test("unverified block-ru keeps health details and failed removal visible", async ({ page }) => {
  const { requests } = await openManager(page, { blockEnabled: true, blockUnverified: true });
  await page.getByRole("button", { name: /Проверка сервера$/ }).first().click();
  const blockCheck = page.locator(".health-grid > div").filter({ hasText: "Запрет российских сетей" });
  await expect(blockCheck.locator("dd")).toContainText("Не удалось проверить");
  const reason = blockCheck.getByText("ipset не ответил", { exact: true });
  await expect(reason).toBeHidden();
  await blockCheck.getByText("Причина", { exact: true }).click();
  await expect(reason).toBeVisible();
  await blockCheck.getByText("Причина", { exact: true }).click();
  await expect(reason).toBeHidden();
  await expect(page.getByText(/Сетей в наборе:/)).toHaveCount(0);
  await page.getByRole("button", { name: /Настройки сети$/ }).click();
  await expect(page.getByText("Причина: ipset не ответил.", { exact: true })).toBeVisible();
  await expect(page.getByText("Не удалось проверить", { exact: true })).toBeVisible();
  await expect(page.getByText("Служба: активна", { exact: true })).toBeVisible();
  await expect(page.getByText(/Сетей в списке:|Правило:/)).toHaveCount(0);
  await page.getByRole("button", { name: "Снять запрет", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText("Не удалось подтвердить снятие запрета", { exact: true })).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ action: "block-ru", blockRuAction: "off" }));
});

test("clients show legacy expiry when the JSON response omits it", async ({ page }) => {
  const { actions } = await openManager(page, { legacyList: true });
  await page.getByRole("button", { name: /Клиенты$/ }).first().click();
  const row = page.getByRole("row").filter({ hasText: client.name });
  await expect(row.getByText("осталось 7d", { exact: true })).toBeVisible();
  expect(actions).toContain("list-text");
});

test("adding a client validates duration and sends the chosen expiry", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Клиенты$/ }).first().click();
  await expect(page.getByRole("row").filter({ hasText: client.name }).getByRole("button", { name: "Файлы" })).toBeEnabled();
  await page.getByRole("button", { name: /Добавить клиента/ }).click();
  const name = page.getByPlaceholder("iphone macbook family");
  await expect(name).toBeFocused();
  await name.fill("tablet");
  const duration = page.getByPlaceholder("Например, 7d");
  const submit = page.getByRole("button", { name: "Добавить", exact: true });
  await duration.fill("0d");
  await expect(submit).toBeDisabled();
  await duration.fill("7d");
  await submit.click();
  await expect(page.getByRole("heading", { name: "Добавить клиентов" })).toHaveCount(0);
  expect(requests).toContainEqual(expect.objectContaining({ action: "add", clientNames: ["tablet"], expires: "7d" }));
});

test("statistics show received and sent traffic", async ({ page }) => {
  const { actions } = await openManager(page);
  await page.getByRole("button", { name: /Статистика$/ }).first().click();
  const row = page.getByRole("row").filter({ hasText: client.name });
  await expect(row.getByRole("cell", { name: "2.0 KiB" })).toBeVisible();
  await expect(row.getByRole("cell", { name: "4.0 KiB" })).toBeVisible();
  expect(actions).toContain("stats");
});

test("backups display the archive and require confirmation before deleting", async ({ page }) => {
  const { deletedBackups } = await openManager(page);
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  const archive = page.locator(".backup-list article").filter({ hasText: backup.name });
  await expect(archive).toBeVisible();
  await archive.getByRole("button", { name: "Удалить" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByText(backup.name)).toBeVisible();
  expect(deletedBackups).toEqual([]);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText("Резервные копии не найдены")).toBeVisible();
  expect(deletedBackups).toEqual([backup.path]);
});

test("backup load failures are shown instead of an empty-list message", async ({ page }) => {
  await openManager(page, { backupError: "Test backup access denied" });
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  await expect(page.getByRole("alert").filter({ hasText: "Test backup access denied" })).toBeVisible();
  await expect(page.getByText("Резервные копии не найдены")).toHaveCount(0);
});

test("network settings load check and block-ru details separately", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Настройки сети$/ }).first().click();
  await expect(page.getByText("51820", { exact: true })).toBeVisible();
  await expect(page.getByText("203.0.113.7", { exact: true })).toBeVisible();
  await expect(page.getByText(/Сетей в списке: 123.*Правило: отсутствует/)).toBeVisible();
  await expect(page.getByText("Запрет выключен, но на сервере осталось правило или набор сетей.")).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ action: "check", json: true }));
  expect(requests).toContainEqual(expect.objectContaining({ action: "block-ru", blockRuAction: "status", json: true }));
});

test("server check shows structured health and expandable raw output", async ({ page }) => {
  const { actions } = await openManager(page);
  await page.getByRole("button", { name: /Проверка сервера$/ }).first().click();
  await expect(page.getByText("awg0 · MTU 1280", { exact: true })).toBeVisible();
  await expect(page.getByText(/Запрет настроен как выключенный/)).toBeVisible();
  await page.getByText("Вывод проверки", { exact: true }).click();
  await expect(page.getByText("Test health report", { exact: true })).toBeVisible();
  expect(actions).not.toContain("block-ru");
});

test("diagnostics keep the server response as text", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Диагностика$/ }).first().click();
  await expect(page.locator(".result-panel pre")).toHaveText("Test diagnostic output");
  expect(requests.find(request => request.action === "diagnose")?.json).toBe(false);
});

for (const operation of [
  { action: "restart", button: "Перезапустить сервис", title: "Перезапуск" },
  { action: "repair-module", button: "Восстановить модуль", title: "Модуль AmneziaWG" },
]) {
  test(`${operation.action} waits for confirmation and shows its result page`, async ({ page }) => {
    const { actions } = await openManager(page);
    await page.getByRole("button", { name: new RegExp(`${operation.button}$`) }).click();
    expect(actions).not.toContain(operation.action);
    await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
    await expect(page.getByRole("heading", { name: operation.title, exact: true })).toBeVisible();
    await expect(page.locator(".result-panel pre")).toHaveText(`Test result for ${operation.action}`);
    expect(actions.filter(action => action === operation.action)).toHaveLength(1);
  });
}

test("only the last queued page loads after a pending operation", async ({ page }) => {
  let releaseStats = () => {};
  const statsReady = new Promise<void>(resolve => { releaseStats = resolve; });
  const { actions } = await openManager(page, {
    beforeManage: async request => {
      if (request.action === "stats") await statsReady;
    },
  });
  try {
    await page.getByRole("button", { name: /Статистика$/ }).first().click();
    await expect.poll(() => actions.includes("stats")).toBe(true);
    await page.getByRole("button", { name: /Проверка сервера$/ }).first().click();
    await page.getByRole("button", { name: /Диагностика$/ }).first().click();
  } finally {
    releaseStats();
  }
  await expect(page.locator(".result-panel pre")).toHaveText("Test diagnostic output");
  expect(actions).toEqual(["list", "stats", "diagnose"]);
});

test("an interrupted SSH operation blocks retries until the server state is checked and acknowledged", async ({ page }) => {
  const { actions } = await openManager(page, { interruptedAction: "restart" });
  const restart = page.getByRole("button", { name: /Перезапустить сервис$/ });
  await restart.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText(/Результат команды неизвестен/)).toBeVisible();
  await expect(restart).toBeDisabled();

  await page.getByRole("button", { name: "Перечитать состояние" }).click();
  const acknowledge = page.getByRole("button", { name: "Разрешить повтор" });
  await expect(acknowledge).toBeEnabled();
  await expect(restart).toBeDisabled();
  await acknowledge.click();
  await expect(restart).toBeEnabled();
  expect(actions).toEqual(["list", "restart", "check"]);
});
