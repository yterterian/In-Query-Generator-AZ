import * as assert from 'assert';
import {
    DONT_SHOW_ACTION,
    getMarketplaceReviewUrl,
    getNextThreshold,
    LATER_ACTION,
    RATE_ACTION,
    RATING_PROMPT_MESSAGE,
    RatingPromptHost,
    RatingPromptShown,
    RatingState,
    trackUsageAndPromptRating
} from '../../ratingPrompt';

const EXTENSION_ID = 'YakovT.sql-in-query-statement-generator';
const REVIEW_URL = getMarketplaceReviewUrl(EXTENSION_ID);

function createState(): RatingState & { values: Map<string, unknown> } {
    const values = new Map<string, unknown>();
    return {
        values,
        get: ((key: string, defaultValue?: unknown) => (values.has(key) ? values.get(key) : defaultValue)) as RatingState['get'],
        update: async (key: string, value: unknown) => {
            values.set(key, value);
        }
    };
}

interface FakeHost extends RatingPromptHost {
    prompts: number;
    information: string[];
    opened: string[];
    clipboard: string[];
    /** Answer for the next prompt. `undefined` means the toast was closed. */
    answer: string | undefined;
    /** When set, prompts stay open until `release` is called. */
    hold: boolean;
    release(answer: string | undefined): void;
    openResult: boolean | Error;
    clipboardFails: boolean;
}

function createHost(): FakeHost {
    let pending: ((answer: string | undefined) => void) | undefined;
    const host: FakeHost = {
        prompts: 0,
        information: [],
        opened: [],
        clipboard: [],
        answer: LATER_ACTION,
        hold: false,
        openResult: true,
        clipboardFails: false,
        showPrompt(message, ...actions) {
            assert.strictEqual(message, RATING_PROMPT_MESSAGE);
            assert.deepStrictEqual(actions, [RATE_ACTION, LATER_ACTION, DONT_SHOW_ACTION]);
            host.prompts++;
            if (host.hold) {
                return new Promise(resolve => {
                    pending = resolve;
                });
            }
            return Promise.resolve(host.answer);
        },
        showInformation(message) {
            host.information.push(message);
        },
        async openExternal(url) {
            host.opened.push(url);
            if (host.openResult instanceof Error) {
                throw host.openResult;
            }
            return host.openResult;
        },
        async writeClipboard(text) {
            if (host.clipboardFails) {
                throw new Error('clipboard unavailable');
            }
            host.clipboard.push(text);
        },
        release(answer) {
            const resolve = pending;
            pending = undefined;
            resolve?.(answer);
        }
    };
    return host;
}

/** Runs `uses` successful commands and returns the use numbers at which the prompt appeared. */
async function simulateUses(state: RatingState, host: FakeHost, uses: number): Promise<number[]> {
    const promptedAt: number[] = [];
    for (let use = 1; use <= uses; use++) {
        const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
        if (shown) {
            promptedAt.push(use);
            await shown.answered;
        }
    }
    return promptedAt;
}

describe('Rating prompt', () => {
    it('schedules the prompt at 10, 60, 210, 460 uses, then every 250', () => {
        assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(getNextThreshold), [10, 60, 210, 460, 710, 960]);
    });

    it('asks again on the backoff schedule when the user picks Remind Me Later', async () => {
        const host = createHost();
        host.answer = LATER_ACTION;
        assert.deepStrictEqual(await simulateUses(createState(), host, 1000), [10, 60, 210, 460, 710, 960]);
    });

    it('treats closing the toast without an answer like Remind Me Later', async () => {
        const host = createHost();
        host.answer = undefined;
        assert.deepStrictEqual(await simulateUses(createState(), host, 300), [10, 60, 210]);
    });

    it("never asks again after Don't Show Again", async () => {
        const host = createHost();
        host.answer = DONT_SHOW_ACTION;
        assert.deepStrictEqual(await simulateUses(createState(), host, 1000), [10]);
        assert.deepStrictEqual(host.opened, []);
    });

    it('opens the Marketplace review page and never asks again after Rate Extension', async () => {
        const host = createHost();
        host.answer = RATE_ACTION;
        assert.deepStrictEqual(await simulateUses(createState(), host, 1000), [10]);
        assert.deepStrictEqual(host.opened, [REVIEW_URL]);
        assert.strictEqual(
            REVIEW_URL,
            'https://marketplace.visualstudio.com/items?itemName=YakovT.sql-in-query-statement-generator&ssr=false#review-details'
        );
        assert.deepStrictEqual(host.information, ['Thank you for taking the time to rate our extension! 🙏']);
        assert.deepStrictEqual(host.clipboard, []);
    });

    it('copies the review link instead of thanking the user when the browser does not open', async () => {
        const host = createHost();
        host.answer = RATE_ACTION;
        host.openResult = false;
        await simulateUses(createState(), host, 10);
        assert.deepStrictEqual(host.clipboard, [REVIEW_URL]);
        assert.deepStrictEqual(host.information, ['Rating URL copied to clipboard - paste it in your browser to rate! 📋']);
    });

    it('copies the review link when opening the browser throws', async () => {
        const host = createHost();
        host.answer = RATE_ACTION;
        host.openResult = new Error('no browser');
        await simulateUses(createState(), host, 10);
        assert.deepStrictEqual(host.clipboard, [REVIEW_URL]);
    });

    it('shows the link itself when neither the browser nor the clipboard works', async () => {
        const host = createHost();
        host.answer = RATE_ACTION;
        host.openResult = false;
        host.clipboardFails = true;
        await simulateUses(createState(), host, 10);
        assert.deepStrictEqual(host.information, [`Rate the extension at ${REVIEW_URL}`]);
    });

    it('does not show a second prompt while the first is still open', async () => {
        const state = createState();
        const host = createHost();
        host.hold = true;

        let first: RatingPromptShown | undefined;
        for (let use = 1; use <= 30; use++) {
            const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
            if (use === 10) {
                first = shown;
            } else {
                assert.strictEqual(shown, undefined, `use ${use} must not show another prompt`);
            }
        }
        assert.ok(first, 'the 10th use shows the prompt');
        assert.strictEqual(host.prompts, 1);
        assert.strictEqual(state.values.get('inQueryGenerator.usageCounter'), 30, 'uses are still counted');

        host.release(LATER_ACTION);
        await first.answered;
        assert.strictEqual(state.values.get('inQueryGenerator.ratingBackoffCount'), 1, 'one deferral, not one per use');

        // The next prompt follows the normal schedule (60 uses).
        host.hold = false;
        host.answer = LATER_ACTION;
        const later: number[] = [];
        for (let use = 31; use <= 60; use++) {
            if (await trackUsageAndPromptRating(state, EXTENSION_ID, host)) {
                later.push(use);
            }
        }
        assert.deepStrictEqual(later, [60]);
    });

    it('returns before the user answers, so the triggering command is not held up', async () => {
        const state = createState();
        const host = createHost();
        host.hold = true;
        for (let use = 1; use < 10; use++) {
            await trackUsageAndPromptRating(state, EXTENSION_ID, host);
        }
        // Resolves even though the prompt below is never answered until release().
        const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
        assert.ok(shown);
        host.release(DONT_SHOW_ACTION);
        await shown.answered;
        assert.strictEqual(state.values.get('inQueryGenerator.ratingDismissed'), true);
    });
});
