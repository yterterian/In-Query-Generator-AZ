import * as vscode from 'vscode';

// Counts warnings shown to the user, so a command can tell whether it produced one
// (for example to hold back the rating prompt after a warning).
let warningCount = 0;

/** Shows a warning and records that one was shown. Use instead of vscode.window.showWarningMessage. */
export function showWarning(message: string): Thenable<string | undefined> {
    warningCount++;
    return vscode.window.showWarningMessage(message);
}

/** Take a mark when a command starts; pass it to warningShownSince when the command finishes. */
export function warningMark(): number {
    return warningCount;
}

export function warningShownSince(mark: number): boolean {
    return warningCount > mark;
}
