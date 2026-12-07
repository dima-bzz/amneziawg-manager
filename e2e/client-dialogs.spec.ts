import { expect, test, type Locator, type Page } from "@playwright/test";
import { client, openManager, vpnLink } from "./manager-fixture";

async function openClients(page: Page) {
  const { actions, fileRequests } = await openManager(page);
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
