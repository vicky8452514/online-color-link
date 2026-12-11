import {expect, test} from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4173';
if (process.env.PLAYWRIGHT_CHROMIUM_PATH) {
  test.use({launchOptions: {executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH}});
}

test.describe('Disconnect, reload, and exit-rejoin recovery', () => {
  test('recovers state on page reload and allows exiting player to rejoin same room code', async ({
    browser,
  }) => {
    const hostContext = await browser.newContext();
    const guestContext = await browser.newContext();
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();

    await hostPage.goto(BASE_URL);
    await hostPage.locator('[data-board-id="standard"]').click();
    await hostPage.getByTestId('create-room-btn').click();

    const roomCode = (await hostPage.getByTestId('room-code-display').textContent())?.trim() ?? '';
    expect(roomCode).toHaveLength(6);

    await guestPage.goto(`${BASE_URL}/?room=${roomCode}`);
    await expect(guestPage.getByTestId('join-code-input')).toHaveValue(roomCode);
    await guestPage.getByTestId('join-room-btn').click();

    await expect(hostPage.getByTestId('board-column')).toBeVisible();
    await expect(guestPage.getByTestId('board-column')).toBeVisible();

    // Detect whichever player won the random first-turn draw
    const hostCanActFirst = await hostPage
      .locator('.color-swatch[data-color-id="c1"]')
      .isEnabled();
    const firstPage = hostCanActFirst ? hostPage : guestPage;
    const secondPage = hostCanActFirst ? guestPage : hostPage;

    // Turn 1: Opening player places 1 piece (c1 at (1,1))
    await firstPage.locator('[data-row="1"][data-col="1"]').click();
    await expect(secondPage.locator('[data-row="1"][data-col="1"][data-color-id="c1"]')).toBeVisible();

    // 1. Page reload recovery on second player
    await secondPage.reload();
    await expect(secondPage.getByTestId('board-column')).toBeVisible();
    await expect(secondPage.locator('[data-row="1"][data-col="1"][data-color-id="c1"]')).toBeVisible();

    // 2. Explicit exit followed by rejoining the SAME room code (must NOT show room_full)
    await secondPage.getByTestId('leave-room-btn').click();
    await expect(secondPage.getByTestId('create-room-btn')).toBeVisible();

    await secondPage.getByTestId('join-code-input').fill(roomCode);
    await secondPage.getByTestId('join-room-btn').click();
    await expect(secondPage.getByTestId('board-column')).toBeVisible();
    await expect(secondPage.locator('[data-row="1"][data-col="1"][data-color-id="c1"]')).toBeVisible();

    // Second player places 2 mixed-color pieces (c6 and c8) after rejoining and first player observes them
    await secondPage.locator('.color-swatch[data-color-id="c6"]').click();
    await secondPage.locator('[data-row="3"][data-col="1"]').click();
    await secondPage.locator('.color-swatch[data-color-id="c8"]').click();
    await secondPage.locator('[data-row="3"][data-col="6"]').click();

    await expect(firstPage.locator('[data-row="3"][data-col="1"][data-color-id="c6"]')).toBeVisible();
    await expect(firstPage.locator('[data-row="3"][data-col="6"][data-color-id="c8"]')).toBeVisible();

    await hostContext.close();
    await guestContext.close();
  });
});
