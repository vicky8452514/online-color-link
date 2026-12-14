import {expect, test} from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4173';
if (process.env.PLAYWRIGHT_CHROMIUM_PATH) {
  test.use({launchOptions: {executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH}});
}

test.describe('Single-player game against the computer', () => {
  test('answers turns, proves its own move when called, offers a rematch and leaves no session', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto(BASE_URL);

    // Use zh-TW so labels are predictable (the switch shows "EN" while zh-TW is active).
    const switchLabel = (await page.getByTestId('lang-switch').textContent())?.trim();
    if (switchLabel !== 'EN') {
      await page.getByTestId('lang-switch').click();
    }

    await page.locator('[data-category-id="blank"]').click();
    await page.getByTestId('bot-difficulty-hard').click();
    await expect(page.getByTestId('bot-difficulty-hard')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('play-bot-btn').click();

    await expect(page.getByTestId('board-column')).toBeVisible();
    await expect(page.getByTestId('player-name-guest')).toHaveText('電腦（困難）');
    expect(page.url()).not.toContain('room=');
    await expect(page.getByTestId('starter-draw')).toBeHidden({timeout: 15_000});

    // Whoever opens, the player ends up to move with pieces on the board. The computer can
    // answer quickly, so tell "player opens" apart from "computer already moved" by the pieces.
    const impossibleBtn = page.getByTestId('call-impossible-btn');
    const playerPieces = page.locator('[data-row][data-color-id^="c"]');
    const opening = async (): Promise<string> => {
      if (await impossibleBtn.isEnabled()) return 'player-to-move';
      const empty = (await playerPieces.count()) === 0;
      if (empty && (await page.locator('.color-swatch[data-color-id="c1"]').isEnabled())) return 'player-opens';
      return 'waiting';
    };
    await expect.poll(opening, {timeout: 30_000}).not.toBe('waiting');
    if ((await opening()) === 'player-opens') {
      await page.locator('[data-row="4"][data-col="4"]').click();
      await expect(page.locator('[data-row="4"][data-col="4"][data-color-id="c1"]')).toBeVisible();
    }
    await expect(impossibleBtn).toBeEnabled({timeout: 30_000});

    // The computer only plays moves it can prove, so calling impossible loses.
    await impossibleBtn.click();
    // The computer's paths stay on the board; the result dialog waits for the player.
    await expect(page.getByTestId('result-bar')).toBeVisible({timeout: 30_000});
    await expect(page.locator('.proof-polyline').first()).toBeVisible();
    await expect(page.getByTestId('game-over-modal')).toHaveCount(0);
    await page.getByTestId('show-result-btn').click();
    await expect(page.getByTestId('game-over-modal')).toBeVisible();
    await page.getByTestId('view-solution-btn').click();
    await expect(page.getByTestId('game-over-modal')).toHaveCount(0);
    await expect(page.locator('.proof-polyline').first()).toBeVisible();
    await page.getByTestId('show-result-btn').click();
    await expect(page.getByTestId('game-over-title')).toHaveText('對手獲勝');
    await expect(page.getByTestId('game-over-modal')).toContainText('電腦（困難）');
    await expect(page.getByTestId('game-over-modal')).toContainText('對手希望再戰一局');

    await page.getByTestId('rematch-btn').click();
    await expect(page.getByTestId('game-over-modal')).toBeHidden({timeout: 15_000});
    await expect(page.getByTestId('board-column')).toBeVisible();
    await expect(page.getByTestId('result-bar')).toHaveCount(0);
    await expect(page.locator('.proof-polyline')).toHaveCount(0);

    await page.getByTestId('leave-room-btn').click();
    await expect(page.getByTestId('play-bot-btn')).toBeVisible();

    // A reload ends single-player games: nothing to resume.
    await page.reload();
    await expect(page.getByTestId('play-bot-btn')).toBeVisible();
    await expect(page.getByTestId('resume-session-btn')).toHaveCount(0);
  });
});
