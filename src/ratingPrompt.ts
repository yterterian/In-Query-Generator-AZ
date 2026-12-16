import type * as vscode from 'vscode';

const RATING_THRESHOLDS = [10, 50, 150, 250];
const RATING_PROMPT_KEY = 'inQueryGenerator.ratingPromptShown';
const RATING_DISMISSED_KEY = 'inQueryGenerator.ratingDismissed';
const RATING_BACKOFF_KEY = 'inQueryGenerator.ratingBackoffCount';
const RATING_NEXT_PROMPT_AT_KEY = 'inQueryGenerator.ratingNextPromptAt';
const USAGE_COUNTER_KEY = 'inQueryGenerator.usageCounter';

export const RATING_PROMPT_MESSAGE =
    '🌟 Enjoying the SQL IN Clause Generator? Your rating helps others discover this time-saving tool!';
export const RATE_ACTION = 'Rate Extension';
export const LATER_ACTION = 'Remind Me Later';
export const DONT_SHOW_ACTION = "Don't Show Again";
export const OPEN_FAILED_MESSAGE =
    "Couldn't open the Marketplace review page. Copy the link to rate the extension in your browser.";
export const COPY_REVIEW_LINK_ACTION = 'Copy Review Link';

/** The parts of the VS Code API the prompt uses, so tests can run it without VS Code. */
export interface RatingPromptHost {
    /** Shows an information message with buttons; resolves with the chosen button or undefined if closed. */
    showMessage(message: string, ...actions: string[]): PromiseLike<string | undefined>;
    /** Resolves false (or rejects) when the browser could not be opened. */
    openExternal(url: string): PromiseLike<boolean>;
    writeClipboard(text: string): PromiseLike<void>;
}

export type RatingState = Pick<vscode.Memento, 'get' | 'update'>;

export interface TrackUsageOptions {
    /** Count the use but do not show the prompt now, e.g. because the command just showed a warning. */
    deferPrompt?: boolean;
}

/** Set when the prompt is shown. `answered` settles once the user responds or closes the toast. */
export interface RatingPromptShown {
    answered: Promise<void>;
}

// Allow one pending prompt per extension state. The answer is stored when the user responds, so without this
// every use while the toast is still open would pass the threshold check again.
const pendingPrompts = new WeakSet<RatingState>();

/**
 * Uses between a deferral and the next prompt: 50 after the first "later", 150 after the second,
 * then 250 each time. Counted from when the user deferred, not from when the prompt appeared.
 */
export function getReminderInterval(backoffCount: number): number {
    return RATING_THRESHOLDS[Math.min(Math.max(backoffCount, 1), RATING_THRESHOLDS.length - 1)];
}

/**
 * Cumulative use count for the original schedule (10, 60, 210, 460, then every 250). Used for the first
 * prompt and for users who deferred before ratingNextPromptAt was stored.
 */
export function getNextThreshold(backoffCount: number): number {
    let nextThreshold = 0;

    for (let index = 0; index <= backoffCount; index++) {
        nextThreshold += RATING_THRESHOLDS[Math.min(index, RATING_THRESHOLDS.length - 1)];
    }

    return nextThreshold;
}

function getNextPromptAt(state: RatingState): number {
    const stored = state.get<number>(RATING_NEXT_PROMPT_AT_KEY);
    return typeof stored === 'number' && Number.isFinite(stored)
        ? stored
        : getNextThreshold(state.get<number>(RATING_BACKOFF_KEY, 0));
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
        void host.showMessage('Thank you for taking the time to rate our extension! 🙏');
        return;
    }

    // Never overwrite the clipboard unasked: offer the link and copy it only on request.
    const choice = await host.showMessage(OPEN_FAILED_MESSAGE, COPY_REVIEW_LINK_ACTION);
    if (choice !== COPY_REVIEW_LINK_ACTION) {
        return;
    }

    try {
        await host.writeClipboard(marketplaceUrl);
        void host.showMessage('Review link copied to the clipboard. Paste it into your browser to rate the extension. 📋');
    } catch {
        void host.showMessage(`Couldn't copy the link. Rate the extension at ${marketplaceUrl}`);
    }
}

async function deferPrompt(state: RatingState): Promise<void> {
    const backoffCount = state.get<number>(RATING_BACKOFF_KEY, 0) + 1;
    // Read the counter now, not when the prompt appeared: uses made while it was open must not count towards the next one.
    const usageCounter = state.get<number>(USAGE_COUNTER_KEY, 0);
    await state.update(RATING_BACKOFF_KEY, backoffCount);
    await state.update(RATING_NEXT_PROMPT_AT_KEY, usageCounter + getReminderInterval(backoffCount));
}

async function showRatingPrompt(state: RatingState, host: RatingPromptHost, extensionId: string): Promise<void> {
    const selection = await host.showMessage(RATING_PROMPT_MESSAGE, RATE_ACTION, LATER_ACTION, DONT_SHOW_ACTION);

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
            await deferPrompt(state);
            break;
    }
}

/**
 * Counts one successful use and shows the rating prompt when it is due.
 * Resolves as soon as the use is counted. It does not wait for the user's answer, so the
 * command that triggered the prompt can finish while the toast stays open.
 * A deferred prompt is shown at the next use that is not deferred.
 */
export async function trackUsageAndPromptRating(
    state: RatingState,
    extensionId: string,
    host: RatingPromptHost,
    options: TrackUsageOptions = {}
): Promise<RatingPromptShown | undefined> {
    const usageCounter = state.get<number>(USAGE_COUNTER_KEY, 0) + 1;
    await state.update(USAGE_COUNTER_KEY, usageCounter);

    const ratingPromptShown = state.get<boolean>(RATING_PROMPT_KEY, false);
    const ratingDismissed = state.get<boolean>(RATING_DISMISSED_KEY, false);

    if (options.deferPrompt || pendingPrompts.has(state) || ratingPromptShown || ratingDismissed || usageCounter < getNextPromptAt(state)) {
        return undefined;
    }

    pendingPrompts.add(state);
    const answered = showRatingPrompt(state, host, extensionId)
        .catch(() => undefined)
        .finally(() => {
            pendingPrompts.delete(state);
        });

    // Wrapped in an object: returning the promise itself from an async function would make callers wait for the answer.
    return { answered };
}
