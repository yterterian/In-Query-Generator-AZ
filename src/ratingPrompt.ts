import type * as vscode from 'vscode';

const RATING_THRESHOLDS = [10, 50, 150, 250];
const RATING_PROMPT_KEY = 'inQueryGenerator.ratingPromptShown';
const RATING_DISMISSED_KEY = 'inQueryGenerator.ratingDismissed';
const RATING_BACKOFF_KEY = 'inQueryGenerator.ratingBackoffCount';
const USAGE_COUNTER_KEY = 'inQueryGenerator.usageCounter';

export const RATING_PROMPT_MESSAGE =
    '🌟 Enjoying the SQL IN Clause Generator? Your rating helps others discover this time-saving tool!';
export const RATE_ACTION = 'Rate Extension';
export const LATER_ACTION = 'Remind Me Later';
export const DONT_SHOW_ACTION = "Don't Show Again";

/** The parts of the VS Code API the prompt uses, so tests can run it without VS Code. */
export interface RatingPromptHost {
    showPrompt(message: string, ...actions: string[]): PromiseLike<string | undefined>;
    showInformation(message: string): void;
    /** Resolves false (or rejects) when the browser could not be opened. */
    openExternal(url: string): PromiseLike<boolean>;
    writeClipboard(text: string): PromiseLike<void>;
}

export type RatingState = Pick<vscode.Memento, 'get' | 'update'>;

/** Set when the prompt is shown. `answered` settles once the user responds or closes the toast. */
export interface RatingPromptShown {
    answered: Promise<void>;
}

// Only one prompt at a time. The answer is stored when the user responds, so without this
// every use while the toast is still open would pass the threshold check again.
let promptOpen = false;

/** Cumulative use count at which the prompt is shown after `backoffCount` deferrals: 10, 60, 210, 460, then every 250. */
export function getNextThreshold(backoffCount: number): number {
    let nextThreshold = 0;

    for (let index = 0; index <= backoffCount; index++) {
        nextThreshold += RATING_THRESHOLDS[Math.min(index, RATING_THRESHOLDS.length - 1)];
    }

    return nextThreshold;
}

export function getMarketplaceReviewUrl(extensionId: string): string {
    return `https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(extensionId)}&ssr=false#review-details`;
}

async function openReviewPage(host: RatingPromptHost, extensionId: string): Promise<void> {
    const marketplaceUrl = getMarketplaceReviewUrl(extensionId);
    let opened = false;

    try {
        opened = await host.openExternal(marketplaceUrl);
    } catch {
        opened = false;
    }

    if (opened) {
        host.showInformation('Thank you for taking the time to rate our extension! 🙏');
        return;
    }

    try {
        await host.writeClipboard(marketplaceUrl);
        host.showInformation('Rating URL copied to clipboard - paste it in your browser to rate! 📋');
    } catch {
        host.showInformation(`Rate the extension at ${marketplaceUrl}`);
    }
}

async function showRatingPrompt(state: RatingState, host: RatingPromptHost, extensionId: string): Promise<void> {
    const selection = await host.showPrompt(RATING_PROMPT_MESSAGE, RATE_ACTION, LATER_ACTION, DONT_SHOW_ACTION);

    switch (selection) {
        case RATE_ACTION:
            await state.update(RATING_PROMPT_KEY, true);
            await state.update(RATING_BACKOFF_KEY, 0);
            await openReviewPage(host, extensionId);
            break;

        case DONT_SHOW_ACTION:
            await state.update(RATING_DISMISSED_KEY, true);
            await state.update(RATING_PROMPT_KEY, true);
            await state.update(RATING_BACKOFF_KEY, 0);
            break;

        default:
            // "Remind Me Later", or the toast was closed without an answer.
            await state.update(RATING_BACKOFF_KEY, state.get<number>(RATING_BACKOFF_KEY, 0) + 1);
            break;
    }
}

/**
 * Counts one successful use and shows the rating prompt when the next threshold is reached.
 * Resolves as soon as the use is counted. It does not wait for the user's answer, so the
 * command that triggered the prompt can finish while the toast stays open.
 */
export async function trackUsageAndPromptRating(
    state: RatingState,
    extensionId: string,
    host: RatingPromptHost
): Promise<RatingPromptShown | undefined> {
    const usageCounter = state.get<number>(USAGE_COUNTER_KEY, 0) + 1;
    await state.update(USAGE_COUNTER_KEY, usageCounter);

    const ratingPromptShown = state.get<boolean>(RATING_PROMPT_KEY, false);
    const ratingDismissed = state.get<boolean>(RATING_DISMISSED_KEY, false);
    const backoffCount = state.get<number>(RATING_BACKOFF_KEY, 0);

    if (promptOpen || ratingPromptShown || ratingDismissed || usageCounter < getNextThreshold(backoffCount)) {
        return undefined;
    }

    promptOpen = true;
    const answered = showRatingPrompt(state, host, extensionId)
        .catch(() => undefined)
        .finally(() => {
            promptOpen = false;
        });

    // Wrapped in an object: returning the promise itself from an async function would make callers wait for the answer.
    return { answered };
}
