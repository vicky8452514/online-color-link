import {expect, test} from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4173';
if (process.env.PLAYWRIGHT_CHROMIUM_PATH) {
  test.use({launchOptions: {executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH}});
}

test.describe('Phase 1 MVP two-player room flow', () => {
  test('enforces random starter, localized default names, 1-then-2 mixed turns, proof, and rematch board dropdown', async ({
    browser,
  }) => {
    const hostContext = await browser.newContext();
    const guestContext = await browser.newContext();
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();

    // 1. Host creates a standard room with blank nickname (default name)
    await hostPage.goto(BASE_URL);
    await hostPage.locator('[data-category-id="blank"]').click();
    await hostPage.getByTestId('create-room-btn').click();

    const roomCodeEl = hostPage.getByTestId('room-code-display');
    await expect(roomCodeEl).toBeVisible();
    const roomCode = (await roomCodeEl.textContent())?.trim() ?? '';
    expect(roomCode).toHaveLength(6);

    // 2. Guest joins via room code with blank nickname
    await guestPage.goto(BASE_URL);
    await guestPage.getByTestId('join-code-input').fill(roomCode);
    await guestPage.getByTestId('join-room-btn').click();

    await expect(hostPage.getByTestId('board-column')).toBeVisible();
    await expect(guestPage.getByTestId('board-column')).toBeVisible();

    // Verify EN locale shows localized default names ("Player 1" / "Player 2")
    const switchLabel = (await hostPage.getByTestId('lang-switch').textContent())?.trim();
    if (switchLabel === 'EN') {
      await hostPage.getByTestId('lang-switch').click();
    }
    await expect(hostPage.getByTestId('player-name-host')).toHaveText('Player 1');
    await expect(hostPage.getByTestId('player-name-guest')).toHaveText('Player 2');

    // Switch to zh-TW and verify default names switch dynamically as well
    await hostPage.getByTestId('lang-switch').click();
    await expect(hostPage.getByTestId('player-name-host')).toHaveText('玩家 1');
    await expect(hostPage.getByTestId('player-name-guest')).toHaveText('玩家 2');

    // Detect whichever player won the random first-turn draw
    const hostCanActFirst = await hostPage
      .locator('.color-swatch[data-color-id="c1"]')
      .isEnabled();
    const firstPage = hostCanActFirst ? hostPage : guestPage;
    const secondPage = hostCanActFirst ? guestPage : hostPage;

    // 3. Turn 1: Opening player places ONLY 1 endpoint (c1 at (0,0)), ending Turn 1
    await firstPage.locator('[data-row="0"][data-col="0"]').click();
    await expect(secondPage.locator('[data-row="0"][data-col="0"][data-color-id="c1"]')).toBeVisible();

    // 4. Turn 2: Second player places 2 endpoints of DIFFERENT colors: c1 at (0,5) and c3 at (5,5)
    await secondPage.locator('.color-swatch[data-color-id="c1"]').click();
    await secondPage.locator('[data-row="0"][data-col="5"]').click();
    await secondPage.locator('.color-swatch[data-color-id="c3"]').click();
    await secondPage.locator('[data-row="5"][data-col="5"]').click();

    // First player sees both c1 and c3 synced, then calls Impossible
    await expect(firstPage.locator('[data-row="0"][data-col="5"][data-color-id="c1"]')).toBeVisible();
    await expect(firstPage.locator('[data-row="5"][data-col="5"][data-color-id="c3"]')).toBeVisible();
    await expect(firstPage.getByTestId('call-impossible-btn')).toBeEnabled();
    await firstPage.getByTestId('call-impossible-btn').click();

    // 5. Second player (defender) draws valid 6-cell path for c1 (0,0)->(0,5)
    await expect(secondPage.getByTestId('submit-proof-btn')).toBeVisible();
    for (let col = 0; col <= 5; col += 1) {
      await secondPage.locator(`[data-row="0"][data-col="${col}"]`).click();
    }

    // Must remain disabled because unpaired piece c3 at (5,5) is not proved yet
    await expect(secondPage.getByTestId('submit-proof-btn')).toBeDisabled();

    // Draw valid 6-cell orthogonal path from unpaired c3 (5,5)->(5,0)
    for (let col = 5; col >= 0; col -= 1) {
      await secondPage.locator(`[data-row="5"][data-col="${col}"]`).click();
    }

    await expect(secondPage.getByTestId('submit-proof-btn')).toBeEnabled();
    await secondPage.getByTestId('submit-proof-btn').click();

    // 6. Both see game-over modal with board selector dropdown; select fortress-xy and rematch
    await expect(hostPage.getByTestId('game-over-modal')).toBeVisible();
    await expect(guestPage.getByTestId('game-over-modal')).toBeVisible();

    const boardSelect = hostPage.getByTestId('rematch-board-select');
    await expect(boardSelect).toBeVisible();
    await hostPage.getByTestId('rematch-category-select').selectOption('fortress');
    await boardSelect.selectOption('fortress-xy');

    await hostPage.getByTestId('rematch-btn').click();
    await guestPage.getByTestId('rematch-btn').click();

    // Match restarts on fortress-xy with fixed X and Y anchors visible
    await expect(hostPage.getByTestId('game-over-modal')).toBeHidden();
    await expect(hostPage.locator('[data-row="1"][data-col="1"][data-color-id="X"]')).toBeVisible();
    await expect(hostPage.locator('[data-row="1"][data-col="5"][data-color-id="Y"]')).toBeVisible();

    await hostContext.close();
    await guestContext.close();
  });
});
