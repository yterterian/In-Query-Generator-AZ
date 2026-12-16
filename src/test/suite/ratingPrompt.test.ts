import * as assert from 'assert';
import {
    COPY_REVIEW_LINK_ACTION,
    DONT_SHOW_ACTION,
    getMarketplaceReviewUrl,
    getNextThreshold,
    getReminderInterval,
    LATER_ACTION,
    OPEN_FAILED_MESSAGE,
    RATE_ACTION,
    RATING_PROMPT_MESSAGE,
    RatingPromptHost,
    RatingPromptShown,
    RatingState,
    trackUsageAndPromptRating
} from '../../ratingPrompt';

const EXTENSION_ID = 'YakovT.sql-in-query-statement-generator';
const REVIEW_URL = getMarketplaceReviewUrl(EXTENSION_ID);
const USAGE_KEY = 'inQueryGenerator.usageCounter';
const BACKOFF_KEY = 'inQueryGenerator.ratingBackoffCount';

function createState(initial: Record<string, unknown> = {}): RatingState & { values: Map<string, unknown> } {
    const values = new Map<string, unknown>(Object.entries(initial));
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
    /** Messages without buttons. */
    information: string[];
    /** Button offered with the "couldn't open" message, and what the user picks there. */
    copyOffers: number;
    copyChoice: string | undefined;
    opened: string[];
    clipboard: string[];
    /** Answer for the next rating prompt. `undefined` means the toast was closed. */
    answer: string | undefined;
    /** When set, rating prompts stay open until `release` is called. */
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
        copyOffers: 0,
        copyChoice: undefined,
        opened: [],
        clipboard: [],
        answer: LATER_ACTION,
        hold: false,
        openResult: true,
        clipboardFails: false,
        showMessage(message: string, ...actions: string[]): Promise<string | undefined> {
            if (message === RATING_PROMPT_MESSAGE) {
                assert.deepStrictEqual(actions, [RATE_ACTION, LATER_ACTION, DONT_SHOW_ACTION]);
                host.prompts++;
                if (host.hold) {
                    return new Promise(resolve => {
                        pending = resolve;
                    });
                }
                return Promise.resolve(host.answer);
            }
            if (message === OPEN_FAILED_MESSAGE) {
                assert.deepStrictEqual(actions, [COPY_REVIEW_LINK_ACTION]);
                host.copyOffers++;
                return Promise.resolve(host.copyChoice);
            }
            assert.deepStrictEqual(actions, [], `unexpected buttons on "${message}"`);
            host.information.push(message);
            return Promise.resolve(undefined);
        },
        async openExternal(url: string): Promise<boolean> {
            host.opened.push(url);
            if (host.openResult instanceof Error) {
                throw host.openResult;
            }
            return host.openResult;
        },
        async writeClipboard(text: string): Promise<void> {
            if (host.clipboardFails) {
                throw new Error('clipboard unavailable');
            }
            host.clipboard.push(text);
        },
        release(answer: string | undefined): void {
            const resolve = pending;
            pending = undefined;
            resolve?.(answer);
        }
    };
    return host;
}

/** Runs `uses` successful commands, answering each prompt at once, and returns the use numbers that showed it. */
async function simulateUses(state: RatingState, host: FakeHost, uses: number, firstUse = 1): Promise<number[]> {
    const promptedAt: number[] = [];
    for (let use = firstUse; use < firstUse + uses; use++) {
        const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
        if (shown) {
            promptedAt.push(use);
            await shown.answered;
        }
    }
    return promptedAt;
}

describe('Rating prompt', () => {
    describe('schedule', () => {
        it('first asks at 10 uses, then 50, 150 and every 250 uses after each deferral', () => {
            assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(getNextThreshold), [10, 60, 210, 460, 710, 960]);
            assert.deepStrictEqual([1, 2, 3, 4, 9].map(getReminderInterval), [50, 150, 250, 250, 250]);
        });

        it('asks at 10, 60, 210, 460, 710 and 960 uses when Remind Me Later is answered straight away', async () => {
            const host = createHost();
            host.answer = LATER_ACTION;
            assert.deepStrictEqual(await simulateUses(createState(), host, 1000), [10, 60, 210, 460, 710, 960]);
        });

        it('treats closing the toast without an answer like Remind Me Later', async () => {
            const host = createHost();
            host.answer = undefined;
            assert.deepStrictEqual(await simulateUses(createState(), host, 300), [10, 60, 210]);
        });

        it('counts the next reminder from the deferral, so a long-unanswered prompt does not return at once', async () => {
            const state = createState();
            const host = createHost();
            host.hold = true;

            let first: RatingPromptShown | undefined;
            for (let use = 1; use <= 100; use++) {
                const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
                if (use === 10) {
                    first = shown;
                }
            }
            assert.ok(first);
            host.release(LATER_ACTION);
            await first.answered;

            // Deferred at use 100, so the next prompt is 50 uses later, not at the next use.
            host.hold = false;
            assert.deepStrictEqual(await simulateUses(state, host, 100, 101), [150]);
        });

        it('keeps the original schedule for users who deferred before the reminder point was stored', async () => {
            const host = createHost();
            const state = createState({ [USAGE_KEY]: 100, [BACKOFF_KEY]: 2 });
            assert.deepStrictEqual(await simulateUses(state, host, 150, 101), [210]);
        });
    });

    describe('answers', () => {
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
            assert.strictEqual(host.copyOffers, 0);
            assert.deepStrictEqual(host.clipboard, []);
        });
    });

    describe('when the Marketplace page does not open', () => {
        for (const [label, openResult] of [['returns false', false], ['throws', new Error('no browser')]] as const) {
            it(`leaves the clipboard alone and offers Copy Review Link when opening ${label}`, async () => {
                const host = createHost();
                host.answer = RATE_ACTION;
                host.openResult = openResult;
                host.copyChoice = undefined;
                await simulateUses(createState(), host, 10);
                assert.strictEqual(host.copyOffers, 1);
                assert.deepStrictEqual(host.clipboard, [], 'the clipboard must not change unless the user asks');
                assert.deepStrictEqual(host.information, [], 'no thank-you when nothing opened');
            });
        }

        it('copies the review link only when the user picks Copy Review Link', async () => {
            const host = createHost();
            host.answer = RATE_ACTION;
            host.openResult = false;
            host.copyChoice = COPY_REVIEW_LINK_ACTION;
            await simulateUses(createState(), host, 10);
            assert.deepStrictEqual(host.clipboard, [REVIEW_URL]);
            assert.deepStrictEqual(host.information, [
                'Review link copied to the clipboard. Paste it into your browser to rate the extension. 📋'
            ]);
        });

        it('shows the link itself when copying fails', async () => {
            const host = createHost();
            host.answer = RATE_ACTION;
            host.openResult = false;
            host.copyChoice = COPY_REVIEW_LINK_ACTION;
            host.clipboardFails = true;
            await simulateUses(createState(), host, 10);
            assert.deepStrictEqual(host.information, [`Couldn't copy the link. Rate the extension at ${REVIEW_URL}`]);
        });
    });

    describe('timing', () => {
        it('keeps pending prompts independent across extension states', async () => {
            const pendingHost = createHost();
            pendingHost.hold = true;
            const state = createState({ [USAGE_KEY]: 9 });
            const pending = await trackUsageAndPromptRating(state, EXTENSION_ID, pendingHost);
            assert.ok(pending);
            try {
                assert.deepStrictEqual(await simulateUses(createState(), createHost(), 10), [10]);
                assert.strictEqual(await trackUsageAndPromptRating(state, EXTENSION_ID, pendingHost), undefined);
            } finally {
                pendingHost.release(LATER_ACTION);
                await pending.answered;
            }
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
            assert.strictEqual(state.values.get(USAGE_KEY), 30, 'uses are still counted');

            host.release(LATER_ACTION);
            await first.answered;
            assert.strictEqual(state.values.get(BACKOFF_KEY), 1, 'one deferral, not one per use');
        });

        it('returns before the user answers, so the triggering command is not held up', async () => {
            const state = createState();
            const host = createHost();
            host.hold = true;
            for (let use = 1; use < 10; use++) {
                await trackUsageAndPromptRating(state, EXTENSION_ID, host);
            }
            // Resolves although the prompt stays unanswered until release().
            const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
            assert.ok(shown);
            host.release(DONT_SHOW_ACTION);
            await shown.answered;
            assert.strictEqual(state.values.get('inQueryGenerator.ratingDismissed'), true);
        });

        it('holds the prompt back after a command that showed a warning and shows it at the next clean use', async () => {
            const state = createState();
            const host = createHost();
            for (let use = 1; use <= 9; use++) {
                await trackUsageAndPromptRating(state, EXTENSION_ID, host);
            }

            assert.strictEqual(await trackUsageAndPromptRating(state, EXTENSION_ID, host, { deferPrompt: true }), undefined);
            assert.strictEqual(await trackUsageAndPromptRating(state, EXTENSION_ID, host, { deferPrompt: true }), undefined);
            assert.strictEqual(host.prompts, 0, 'no prompt next to a warning');
            assert.strictEqual(state.values.get(USAGE_KEY), 11, 'uses with a warning still count');

            const shown = await trackUsageAndPromptRating(state, EXTENSION_ID, host);
            assert.ok(shown, 'the next use without a warning shows the prompt');
            await shown.answered;
            assert.strictEqual(host.prompts, 1);
        });
    });
});
