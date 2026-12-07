import { expect, test, type Page } from "@playwright/test";
import { backup, backupBytes, client, config, createdBackup, openManager, png, vpnLink } from "./manager-fixture";

async function openClientRow(page: Page) {
  await page.getByRole("button", { name: /Клиенты$/ }).first().click();
  const row = page.getByRole("row").filter({ hasText: client.name });
  await expect(row.getByRole("button", { name: "Файлы" })).toBeEnabled();
  return row;
}

test("client files copy the configuration and save the exact bytes for text and QR", async ({ page }) => {
  const { clipboard, savedFiles, saveDialogs } = await openManager(page);
  const row = await openClientRow(page);
  await row.getByRole("button", { name: "Файлы" }).click();
  const files = page.getByRole("dialog", { name: "Файлы клиента" });
  const conf = files.locator("section").filter({ hasText: "phone.conf" });
  await conf.getByRole("button", { name: "Копировать", exact: true }).click();
  await expect.poll(() => clipboard).toEqual([config]);
  await conf.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(conf.getByRole("button", { name: "Сохранено" })).toBeVisible();
  await conf.getByRole("button", { name: "Показать QR" }).click();
  const qr = page.getByRole("dialog", { name: "QR для AmneziaWG", exact: true });
  await qr.getByRole("button", { name: "Сохранить PNG" }).click();
  await expect(qr.getByRole("button", { name: "Сохранено" })).toBeVisible();
  expect(saveDialogs).toEqual(["phone.conf", "phone.png"]);
  expect(savedFiles).toEqual([
    { path: "/test/output/phone.conf", bytes: [...Buffer.from(config)] },
    { path: "/test/output/phone.png", bytes: [...Buffer.from(png, "base64")] },
  ]);
});

test("a missing VPN QR leaves the link usable and canceling save writes no file", async ({ page }) => {
  const { savedFiles, saveDialogs, clipboard } = await openManager(page, { missingFile: "vpnqr", cancelSave: true });
  const row = await openClientRow(page);
  await row.getByRole("button", { name: "Файлы" }).click();
  const link = page.getByRole("dialog", { name: "Файлы клиента" }).locator("section").filter({ hasText: "Ссылка vpn://" });
  await expect(link.getByText("QR недоступен", { exact: true })).toBeVisible();
  await expect(link.getByRole("button", { name: "Показать QR" })).toHaveCount(0);
  await link.getByRole("button", { name: "Копировать", exact: true }).click();
  await expect.poll(() => clipboard).toEqual([vpnLink]);
  const save = link.getByRole("button", { name: "Сохранить", exact: true });
  await save.click();
  await expect.poll(() => saveDialogs).toEqual(["phone.vpnuri"]);
  await expect(save).toBeEnabled();
  expect(savedFiles).toEqual([]);
});

test("expiry editor reads current expiry before saving the selected duration", async ({ page }) => {
  const { requests } = await openManager(page);
  const row = await openClientRow(page);
  await row.getByRole("button", { name: /Изменить срок действия/ }).click();
  await expect(page.getByText("Текущий срок: Без срока", { exact: true })).toBeVisible();
  const form = page.locator("form.modal").filter({ has: page.getByRole("heading", { name: "Срок действия" }) });
  await form.getByPlaceholder("Например, 7d").fill("3w");
  await form.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(requests.filter(request => request.action === "expiry")).toEqual([
    expect.objectContaining({ action: "expiry", client: "phone" }),
    expect.objectContaining({ action: "expiry", client: "phone", expiryAction: "set", expires: "3w" }),
  ]);
});

test("a successful add clears the expiry field before the next client", async ({ page }) => {
  await openManager(page);
  await openClientRow(page);
  const add = page.getByRole("button", { name: /Добавить клиента/ });
  await add.click();
  await page.getByPlaceholder("iphone macbook family").fill("tablet");
  const duration = page.getByPlaceholder("Например, 7d");
  await duration.fill("5h");
  await page.getByRole("button", { name: "Добавить", exact: true }).click();
  await expect(duration).toHaveCount(0);
  await add.click();
  await expect(duration).toHaveValue("");
});

test("backups download and restore the selected archive", async ({ page }) => {
  const { savedFiles, requests } = await openManager(page);
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  const archive = page.locator(".backup-list article").filter({ hasText: backup.name });
  await archive.getByRole("button", { name: "Скачать" }).click();
  await expect.poll(() => savedFiles).toEqual([{ path: `/test/output/${backup.name}`, bytes: backupBytes }]);
  await archive.getByRole("button", { name: "Восстановить" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByText(backup.name)).toBeVisible();
  expect(requests.some(request => request.action === "restore")).toBe(false);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText("Операция успешно выполнена", { exact: true })).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ action: "restore", backupPath: backup.path }));
});

test("changing the VPN port requires confirmation and rereads server state", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Настройки сети$/ }).first().click();
  await expect(page.getByText("51820", { exact: true })).toBeVisible();
  await page.getByRole("spinbutton", { name: "Новый порт" }).fill("51830");
  await page.getByRole("button", { name: "Изменить порт" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByRole("heading", { name: /51830/ })).toBeVisible();
  expect(requests.some(request => request.action === "port")).toBe(false);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText("51830", { exact: true })).toBeVisible();
  await expect.poll(() => requests.filter(request => request.action === "check").length).toBe(2);
  expect(requests).toContainEqual(expect.objectContaining({ action: "port", listenPort: 51830 }));
});

test("successful rename sends the old and trimmed new names and refreshes the client list", async ({ page }) => {
  const { requests } = await openManager(page);
  const row = await openClientRow(page);
  await row.getByRole("button", { name: "Изменить", exact: true }).click();
  await row.getByRole("button", { name: "Переименовать" }).click();
  const dialog = page.getByRole("dialog", { name: "Переименовать клиента" });
  await dialog.getByRole("textbox", { name: /Новое имя/ }).fill("  tablet  ");
  await dialog.getByRole("button", { name: "Переименовать" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "tablet", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "phone", exact: true })).toHaveCount(0);
  expect(requests.slice(-2)).toEqual([
    expect.objectContaining({ action: "rename", client: "phone", newName: "tablet", json: true }),
    expect.objectContaining({ action: "list" }),
  ]);
});

test("configuration editor sends the changed DNS value and refreshes the client list", async ({ page }) => {
  const { requests } = await openManager(page);
  const row = await openClientRow(page);
  await row.getByRole("button", { name: "Изменить", exact: true }).click();
  await row.getByRole("button", { name: "Изменить конфигурацию" }).click();
  const form = page.locator("form.modal").filter({ has: page.getByRole("heading", { name: "Изменить конфигурацию" }) });
  await expect(form.getByRole("combobox")).toHaveValue("DNS");
  await form.getByRole("textbox", { name: "Новое значение" }).fill("9.9.9.9");
  await form.getByRole("button", { name: "Сохранить" }).click();
  await expect(form).toHaveCount(0);
  expect(requests.slice(-2)).toEqual([
    expect.objectContaining({ action: "modify", client: "phone", parameter: "DNS", value: "9.9.9.9" }),
    expect.objectContaining({ action: "list" }),
  ]);
});

test("selected client regeneration sends only selected names and clears the selection", async ({ page }) => {
  const { requests } = await openManager(page);
  const row = await openClientRow(page);
  await row.getByRole("checkbox").check();
  await expect(page.getByText("Выбрано: 1", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Перевыпустить конфиги" }).click();
  await expect(page.getByText("Файлы перевыпущены", { exact: true })).toBeVisible();
  await expect(row.getByRole("checkbox")).not.toBeChecked();
  expect(requests).toContainEqual(expect.objectContaining({ action: "regen", clientNames: [client.name] }));
});

test("partially successful add keeps the duration and only the uncreated name", async ({ page }) => {
  const { requests } = await openManager(page, { partialAdd: true });
  await openClientRow(page);
  const add = page.getByRole("button", { name: /Добавить клиента/ });
  await add.click();
  const names = page.getByPlaceholder("iphone macbook family");
  const duration = page.getByPlaceholder("Например, 7d");
  await names.fill("tablet, laptop");
  await duration.fill("5h");
  await page.getByRole("button", { name: "Добавить", exact: true }).click();
  await expect(names).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: "tablet" }).filter({ has: page.getByRole("button", { name: "Файлы" }) })).toBeVisible();
  await add.click();
  await expect(names).toHaveValue("laptop");
  await expect(duration).toHaveValue("5h");
  expect(requests).toContainEqual(expect.objectContaining({ action: "add", clientNames: ["tablet", "laptop"], expires: "5h" }));
});

test("block-ru update warns when no new list arrives and keeps the active status", async ({ page }) => {
  const { requests } = await openManager(page, { blockEnabled: true });
  await page.getByRole("button", { name: /Настройки сети$/ }).first().click();
  await expect(page.getByText("Действует", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Обновить список сетей" }).click();
  await expect(page.getByText(/Свежий список не получен/)).toBeVisible();
  await expect(page.getByText("Действует", { exact: true })).toBeVisible();
  await expect(page.getByText(/Сетей в списке: 123.*Правило: в приоритете/)).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ action: "block-ru", blockRuAction: "update", json: true }));
});

test("failed SSH profile switch keeps the previous server active", async ({ page }) => {
  const { connectionHosts } = await openManager(page, { failedProfile: true });
  await page.getByRole("button", { name: /Подключение$/ }).click();
  const form = page.locator(".connection-modal");
  await form.getByLabel("Сохранённый профиль").selectOption("root@unreachable.example.test:22");
  await form.getByRole("button", { name: "Подключиться" }).click();
  await expect(form.getByRole("alert")).toContainText("Активный сервер: root@vpn.example.test:22");
  await form.getByRole("button", { name: "Закрыть" }).click();
  await expect(page.locator(".server-card").getByText("vpn.example.test", { exact: true })).toBeVisible();
  await openClientRow(page);
  expect(connectionHosts).toEqual(["vpn.example.test", "unreachable.example.test", "vpn.example.test"]);
});

test("removing selected clients requires confirmation and leaves other clients in the list", async ({ page }) => {
  const { requests } = await openManager(page, { secondClient: true });
  const row = await openClientRow(page);
  await row.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Удалить", exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText("Клиенты: phone");
  expect(requests.some(request => request.action === "remove")).toBe(false);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(row.getByRole("button", { name: "Файлы" })).toHaveCount(0);
  await expect(row.getByRole("cell", { name: "Удалён", exact: true })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "tablet" }).getByRole("button", { name: "Файлы" })).toBeEnabled();
  expect(requests).toContainEqual(expect.objectContaining({ action: "remove", clientNames: [client.name], json: true }));
});

test("creating a backup refreshes the archive list", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  await expect(page.getByText(backup.name, { exact: true })).toBeVisible();
  await expect(page.getByText(createdBackup.name, { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Создать копию" }).click();
  await expect(page.getByText(createdBackup.name, { exact: true })).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ action: "backup", json: true }));
});

test("failed restore shows the rollback and keeps the archive available", async ({ page }) => {
  const { requests } = await openManager(page, { restoreError: true });
  await page.getByRole("button", { name: /Резервные копии$/ }).first().click();
  const archive = page.locator(".backup-list article").filter({ hasText: backup.name });
  await archive.getByRole("button", { name: "Восстановить" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText(/Test restore failed.*Откат выполнен полностью/)).toBeVisible();
  await expect(archive.getByRole("button", { name: "Восстановить" })).toBeEnabled();
  expect(requests).toContainEqual(expect.objectContaining({ action: "restore", backupPath: backup.path }));
});

test("exit IP changes and clearing it both require confirmation", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Настройки сети$/ }).first().click();
  const address = page.locator(".network-panel").filter({ has: page.getByRole("heading", { name: "Адрес выхода", exact: true }) });
  await expect(address.getByText("203.0.113.7", { exact: true })).toBeVisible();
  await address.getByLabel("IPv4-адрес").fill("203.0.113.9");
  await address.getByRole("button", { name: "Задать адрес" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByRole("heading", { name: /203\.0\.113\.9/ })).toBeVisible();
  expect(requests.some(request => request.action === "exit-ip")).toBe(false);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(address.getByText("203.0.113.9", { exact: true })).toBeVisible();
  await address.getByRole("button", { name: "Выключить", exact: true }).click();
  await expect(confirmation.getByRole("heading", { name: "Выключить отдельный адрес выхода?" })).toBeVisible();
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(address.getByRole("button", { name: "Выключить", exact: true })).toHaveCount(0);
  expect(requests.filter(request => request.action === "exit-ip")).toEqual([
    expect.objectContaining({ action: "exit-ip", exitIp: "203.0.113.9" }),
    expect.objectContaining({ action: "exit-ip", exitIp: "off" }),
  ]);
});

test("enabling and disabling block-ru updates the network settings after confirmation", async ({ page }) => {
  const { requests } = await openManager(page);
  await page.getByRole("button", { name: /Настройки сети$/ }).first().click();
  const enable = page.getByRole("button", { name: "Включить запрет" });
  await enable.click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation.getByRole("heading", { name: /Запретить выход/ })).toBeVisible();
  expect(requests.filter(request => request.action === "block-ru").map(request => request.blockRuAction)).toEqual(["status"]);
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByText("Действует", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Снять запрет" }).click();
  await expect(confirmation.getByRole("heading", { name: /Снять запрет/ })).toBeVisible();
  await confirmation.getByRole("button", { name: "Продолжить" }).click();
  await expect(enable).toBeEnabled();
  await expect(page.getByText("Выключен", { exact: true })).toBeVisible();
  await expect(page.getByText(/осталось правило или набор сетей/)).toHaveCount(0);
  expect(requests.filter(request => request.action === "block-ru").map(request => request.blockRuAction)).toEqual(["status", "on", "off"]);
});
