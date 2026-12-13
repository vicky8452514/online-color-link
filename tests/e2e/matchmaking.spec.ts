import {expect, test, type Browser, type Page} from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4173';
if (process.env.PLAYWRIGHT_CHROMIUM_PATH) {
  test.use({launchOptions: {executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH}});
}

// Kept in step with NETWORK_CONFIG; the specs talk to the local relay directly.
const RELAY = `${BASE_URL}/__color_link_relay`;
const QUEUE_KEY = 'color-link-queue/any';
const CATEGORY_QUEUE_KEY = 'color-link-queue/citadel';
const ONLINE_THRESHOLD = 10;
const PRESENCE_KEY = 'color-link-presence';
const PROMPT_AFTER_MS = 61_000;

/** Each player gets an own context, with a clock that can be moved forward. */
async function openPlayer(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(BASE_URL);
  return page;
}

async function relayValue<T>(page: Page, key: string): Promise<T | null> {
  const response = await page.request.get(`${RELAY}?key=${key}`);
  return ((await response.json()) as {value: T | null}).value;
}

function queuedRoom(page: Page): Promise<string | undefined> {
  return relayValue<{roomCode: string}>(page, QUEUE_KEY).then((ticket) => ticket?.roomCode);
}

async function findOpponent(page: Page): Promise<void> {
  await page.getByTestId('random-match-btn').click();
  await expect(page.getByTestId('matchmaking-view')).toBeVisible();
}

test.describe('Random matchmaking', () => {
  // The queue is shared by everyone on the relay, so these run one at a time.
  test.describe.configure({mode: 'serial'});

  test.beforeEach(async ({request}) => {
    await request.delete(`${RELAY}?key=${QUEUE_KEY}`);
    await request.delete(`${RELAY}?key=${CATEGORY_QUEUE_KEY}`);
    await request.delete(`${RELAY}?key=${PRESENCE_KEY}`);
  });

  test('puts two searching players into the same started game', async ({browser}) => {
    const first = await openPlayer(browser);
    await findOpponent(first);
    await expect.poll(() => queuedRoom(first)).toBeTruthy();

    const second = await openPlayer(browser);
    await second.getByTestId('random-match-btn').click();

    await expect(first.getByTestId('board-column')).toBeVisible();
    await expect(second.getByTestId('board-column')).toBeVisible();
    await expect.poll(() => first.url()).toContain('room=');
    expect(new URL(second.url()).searchParams.get('room')).toBe(
      new URL(first.url()).searchParams.get('room'),
    );
    await expect.poll(() => queuedRoom(first)).toBeUndefined();

    await first.context().close();
    await second.context().close();
  });

  test('ends the match for the other player when one leaves', async ({browser}) => {
    const first = await openPlayer(browser);
    await findOpponent(first);
    await expect.poll(() => queuedRoom(first)).toBeTruthy();
    const second = await openPlayer(browser);
    await second.getByTestId('random-match-btn').click();
    await expect(first.getByTestId('board-column')).toBeVisible();
    await expect(second.getByTestId('board-column')).toBeVisible();

    await first.getByTestId('leave-room-btn').click();
    await expect(second.getByTestId('game-over-modal')).toBeVisible();
    await expect(second.getByTestId('rematch-btn')).toBeDisabled();
    await expect(second.getByTestId('disconnect-banner')).toHaveCount(0);
    await second.getByTestId('exit-lobby-btn').click();
    await expect(second.getByTestId('random-match-btn')).toBeVisible();
    await expect
      .poll(async () => Object.values((await relayValue<object>(second, PRESENCE_KEY)) ?? {}).filter(Boolean))
      .toHaveLength(0);

    await first.context().close();
    await second.context().close();
  });

  test('asks after a minute, and can keep waiting or play the computer', async ({browser}) => {
    const page = await openPlayer(browser);
    await findOpponent(page);
    await expect.poll(() => queuedRoom(page)).toBeTruthy();

    const playBot = page.getByTestId('matchmaking-play-bot');
    await expect(playBot).toBeHidden();
    await page.clock.fastForward(PROMPT_AFTER_MS);
    await expect(playBot).toBeVisible();

    await page.getByTestId('matchmaking-keep-waiting').click();
    await expect(playBot).toBeHidden();
    await expect(page.getByTestId('matchmaking-view')).toBeVisible();
    await page.clock.fastForward(PROMPT_AFTER_MS);
    await expect(playBot).toBeVisible();

    await playBot.click();
    await expect(page.getByTestId('board-column')).toBeVisible();
    await expect(page.getByTestId('matchmaking-view')).toHaveCount(0);
    expect(page.url()).not.toContain('room=');
    await expect.poll(() => queuedRoom(page)).toBeUndefined();

    await page.context().close();
  });

  test('offers board categories only when enough players are online', async ({browser}) => {
    const page = await openPlayer(browser);
    await findOpponent(page);
    await expect(page.getByTestId('matchmaking-counts')).toBeVisible();
    const picker = page.getByTestId('matchmaking-category');
    await expect(picker).toHaveCount(0);

    const others = Object.fromEntries(
      Array.from({length: ONLINE_THRESHOLD}, (_, i) => [`other-${i}`, {state: 'playing'}]),
    );
    await page.request.put(`${RELAY}?key=${PRESENCE_KEY}`, {data: {value: others}});
    await expect(picker).toBeVisible();

    await picker.selectOption('citadel');
    await expect
      .poll(() => relayValue(page, CATEGORY_QUEUE_KEY))
      .toBeTruthy();
    await expect.poll(() => queuedRoom(page)).toBeUndefined();
    await page.getByTestId('matchmaking-cancel').click();
    await expect.poll(() => relayValue(page, CATEGORY_QUEUE_KEY)).toBeNull();

    await page.context().close();
  });

  test('returns to the lobby on cancel and leaves nothing to pair with', async ({browser}) => {
    const first = await openPlayer(browser);
    await findOpponent(first);
    await expect.poll(() => queuedRoom(first)).toBeTruthy();
    const cancelled = (await queuedRoom(first))!;

    await first.getByTestId('matchmaking-cancel').click();
    await expect(first.getByTestId('random-match-btn')).toBeVisible();
    await expect.poll(() => queuedRoom(first)).toBeUndefined();
    await expect.poll(() => relayValue(first, `color-link-rooms/${cancelled}`)).toBeNull();

    const second = await openPlayer(browser);
    await findOpponent(second);
    await expect.poll(() => queuedRoom(second)).toBeTruthy();
    expect(await queuedRoom(second)).not.toBe(cancelled);
    await expect(second.getByTestId('board-column')).toHaveCount(0);
    await expect(first.getByTestId('random-match-btn')).toBeVisible();

    await first.context().close();
    await second.context().close();
  });
});
