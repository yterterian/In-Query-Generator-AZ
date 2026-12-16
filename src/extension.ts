import * as vscode from 'vscode';
import { isTelemetryEnabled, SupabaseTelemetryCollector } from './telemetry/supabase-telemetry';
import { bucketSqlDialectFamily, generateUuidV7 } from './telemetry/privacy';
import {
    detectTableData,
    prepareClipboardValuesForColumnPaste,
    prepareClipboardValuesForDirectPaste
} from './inputPreparation';
import {
    parseText as pureParseText,
    parseSqlInClauseLiterals,
    parseSqlInClauseValues,
    DataTypeMode,
    identifierQuoteStyleForDialect,
    isSafeSqlIdentifier,
    SqlClauseParseError,
    toSafeSqlIdentifier
} from './pure';
import {
    applyClauseNullSafety,
    formatSqlLiteralsForStatement,
    formatValueWithConfig,
    getDataTypeModeFromConfig,
    generateStatement,
    generateStatementWithMode,
    prepareValuesForStatement
} from './statementPreparation';
import {
    buildClauseNullWarningMessage,
    buildDeduplicationMessage,
    buildPasteInsertedMessage,
    buildSelectionCopiedMessage,
    insertStatement,
    previewAndApplyStatement,
    recordSessionSqlGeneration,
    SessionTelemetryState
} from './commandEffects';
import { clearPendingSessionSummaries, sendPendingSessionSummaries, persistSessionSummary } from './telemetry/sessionSummary';
import { showKeybindingScopeNoticeOnce } from './migrationNotices';
import { RatingPromptHost, trackUsageAndPromptRating } from './ratingPrompt';
import { createStatusBarItem, updateStatusBarItem } from './statusBarManager';

let telemetryCollector: SupabaseTelemetryCollector | undefined;
let sessionTelemetry: SessionTelemetryState | undefined;
let statusBarItem: vscode.StatusBarItem;
let extensionContext: vscode.ExtensionContext | undefined;
const EXTENSION_ID = 'YakovT.sql-in-query-statement-generator';

const ratingPromptHost: RatingPromptHost = {
    showPrompt: (message, ...actions) => vscode.window.showInformationMessage(message, ...actions),
    showInformation: message => { void vscode.window.showInformationMessage(message); },
    openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
    writeClipboard: text => vscode.env.clipboard.writeText(text)
};

function isSqlClauseParseError(error: unknown): error is SqlClauseParseError {
    return error instanceof SqlClauseParseError;
}

/** Explains a rejected IN clause. Nothing has been written at this point, so the editor and clipboard are unchanged. */
function showSqlClauseParseWarning(where: 'Clipboard' | 'Selection', error: SqlClauseParseError): void {
    vscode.window.showWarningMessage(
        `${where} looks like an SQL IN/NOT IN clause that can't be rebuilt. ${error.message} `
        + 'Only quoted strings, numbers and NULL in a single IN (...) list are supported. Nothing was changed.'
    );
}

/** Session counters, or undefined while telemetry is off so nothing is collected or persisted. */
function activeSessionTelemetry(): SessionTelemetryState | undefined {
    return isTelemetryEnabled() ? sessionTelemetry : undefined;
}

function createSessionTelemetry(): SessionTelemetryState {
    return {
        session_id: generateUuidV7(),
        start_time: new Date().toISOString(),
        total_sql_generations: 0,
        by_command: {},
        by_clause_type: {},
        deduped_count: 0,
        duplicates_removed_total: 0,
        error_count: 0
    };
}

/** On opt-out, drop everything not yet sent: queued events, stored summaries and this session's counters. */
async function handleTelemetryPreferenceChange(context: vscode.ExtensionContext): Promise<void> {
    if (isTelemetryEnabled()) {
        return;
    }

    telemetryCollector?.clearQueue();
    sessionTelemetry = createSessionTelemetry();
    await clearPendingSessionSummaries(context);
}

/** Counts a successful command for the rating prompt. Never waits for the prompt's answer and never throws. */
async function recordSuccessfulUse(): Promise<void> {
    if (!extensionContext) {
        return;
    }

    try {
        await trackUsageAndPromptRating(extensionContext.globalState, EXTENSION_ID, ratingPromptHost);
    } catch {
        // The rating prompt must never turn a successful command into an error.
    }
}

function recordExtensionError(error: unknown, context: string): void {
    const session = activeSessionTelemetry();
    if (session) {
        session.error_count += 1;
    }

    if (extensionContext && session) {
        void persistSessionSummary(extensionContext, session);
    }

    if (!telemetryCollector) {
        return;
    }

    const normalizedError = error instanceof Error ? error : new Error(String(error));
    void telemetryCollector.logError(normalizedError, context);
}

function showClauseNullWarning(
    clauseType: 'IN' | 'NOT IN',
    nullLikeCount: number,
    removedNullsFromNotIn: boolean
): void {
    if (nullLikeCount === 0) {
        return;
    }

    vscode.window.showWarningMessage(
        buildClauseNullWarningMessage(clauseType, nullLikeCount, removedNullsFromNotIn)
    );
}

function resolveTelemetryDataTypeMode(dataTypeModeOverride?: DataTypeMode): DataTypeMode {
    if (dataTypeModeOverride) {
        return dataTypeModeOverride;
    }

    return getDataTypeModeFromConfig(vscode.workspace.getConfiguration('inQueryGenerator'));
}

function persistCurrentSessionSummary(): void {
    const session = activeSessionTelemetry();
    if (extensionContext && session) {
        void persistSessionSummary(extensionContext, session);
    }
}

/**
 * Asks for the column name. A header that is not a valid identifier (e.g. Product Name) is offered already
 * quoted for the editor's dialect; anything typed must be a valid plain, qualified or quoted identifier, or
 * empty for no column. Returns undefined when the user presses Escape.
 */
async function promptForColumnName(suggestedColumnName: string, languageId: string): Promise<string | undefined> {
    const quoteStyle = identifierQuoteStyleForDialect(bucketSqlDialectFamily(languageId));
    const value = await vscode.window.showInputBox({
        prompt: 'Enter column name to use in the IN clause (optional). Press Escape to cancel.',
        placeHolder: 'e.g., customer_id, dbo.Customer.CustomerID or "Product Name"',
        value: toSafeSqlIdentifier(suggestedColumnName, quoteStyle),
        validateInput: input => input.trim() === '' || isSafeSqlIdentifier(input)
            ? undefined
            : {
                message: `Not a valid SQL identifier. Quote it, for example ${toSafeSqlIdentifier(input, quoteStyle)}.`,
                severity: vscode.InputBoxValidationSeverity.Error
            }
    });

    return value === undefined ? undefined : value.trim();
}

function logSqlGenerationTelemetry(details: {
    command: string;
    clauseType: 'IN' | 'NOT IN';
    dataTypeMode: DataTypeMode;
    usedDistinct: boolean;
    duplicatesRemoved: number;
    uniqueValueCount: number;
    dialectFamily: string;
    origin: 'direct' | 'paste_special' | 'column' | 'batch' | 'copy';
    source?: string;
}): void {
    void telemetryCollector?.logSqlGeneration({
        command: details.command,
        clauseType: details.clauseType,
        dataTypeMode: details.dataTypeMode,
        usedDistinct: details.usedDistinct,
        duplicatesRemoved: details.duplicatesRemoved,
        uniqueValueCount: details.uniqueValueCount,
        dialectFamily: details.dialectFamily,
        origin: details.origin,
        source: details.source
    });
}

export async function activate(context: vscode.ExtensionContext) {
    extensionContext = context;
    // Initialize telemetry
    telemetryCollector = new SupabaseTelemetryCollector(context.extensionMode);
    await telemetryCollector.logEvent('extension_activated', {
        first_activation: !context.globalState.get('hasActivatedBefore', false),
        workspace_type: vscode.workspace.workspaceFolders ? 'workspace' : 'no-workspace'
    });
    await context.globalState.update('hasActivatedBefore', true);

    // Initialize session telemetry state
    sessionTelemetry = createSessionTelemetry();

    if (isTelemetryEnabled()) {
        void sendPendingSessionSummaries(context, telemetryCollector, sessionTelemetry.session_id);
    } else {
        void clearPendingSessionSummaries(context);
    }

    context.subscriptions.push(vscode.env.onDidChangeTelemetryEnabled(() => {
        void handleTelemetryPreferenceChange(context);
    }));

    // Register commands
    let copyDisposable = vscode.commands.registerCommand('extension.copyAsInStatement', async () => {
        await processSelection();
    });

    // Direct paste as IN
    let pasteInDisposable = vscode.commands.registerCommand('extension.pasteAsInStatementDirect', async () => {
        await processAndPasteClipboardDirect(false, undefined, undefined, context);
    });

    // Paste as IN Statement (for keybinding/alias)
    let pasteAsInStatementDisposable = vscode.commands.registerCommand('extension.pasteAsInStatement', async () => {
        await processAndPasteClipboardDirect(false, undefined, undefined, context);
    });

    // Direct paste as NOT IN
    let pasteNotInDisposable = vscode.commands.registerCommand('extension.pasteAsNotInStatementDirect', async () => {
        await processAndPasteClipboardDirect(true, undefined, undefined, context);
    });

    // Paste Special (dropdown)
    let pasteSpecialDisposable = vscode.commands.registerCommand('extension.pasteSpecialInStatement', async () => {
        await showPasteSpecialDropdown();
    });

    // Paste Column + IN
    let pasteColumnInDisposable = vscode.commands.registerCommand('extension.pasteColumnInStatement', async () => {
        await processColumnPaste(false, undefined, undefined);
    });

    // Paste Column + NOT IN
    let pasteColumnNotInDisposable = vscode.commands.registerCommand('extension.pasteColumnNotInStatement', async () => {
        await processColumnPaste(true, undefined, undefined);
    });

    let batchProcessDisposable = vscode.commands.registerCommand('extension.batchProcessInStatement', async () => {
        await processBatchData();
    });

    let explodeInClauseDisposable = vscode.commands.registerCommand('extension.explodeInClauseToLines', async () => {
        await explodeInClauseToLines();
    });

    let toggleSplitCommand = vscode.commands.registerCommand('inQueryGenerator.toggleSplitOnWhitespace', async () => {
        const config = vscode.workspace.getConfiguration('inQueryGenerator');
        const currentValue = config.get<boolean>('splitOnWhitespace', false);
        await config.update('splitOnWhitespace', !currentValue, true);
        updateStatusBarItem(statusBarItem);
        vscode.window.showInformationMessage(`Split on whitespace: ${!currentValue}`);
    });

    let toggleNotInCommand = vscode.commands.registerCommand('inQueryGenerator.toggleNotIn', async () => {
        const config = vscode.workspace.getConfiguration('inQueryGenerator');
        const currentValue = config.get<boolean>('useNotIn', false);
        await config.update('useNotIn', !currentValue, true);
        updateStatusBarItem(statusBarItem);
        vscode.window.showInformationMessage(`NOT IN clause: ${!currentValue ? 'enabled' : 'disabled'}`);
    });

    // Create status bar item
    statusBarItem = createStatusBarItem();
    context.subscriptions.push(statusBarItem);

    // Initial update of status bar
    updateStatusBarItem(statusBarItem);

    // Listen for configuration changes
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('inQueryGenerator')) {
            updateStatusBarItem(statusBarItem);
        }
        if (e.affectsConfiguration('inQueryGenerator.telemetry.enabled')) {
            void handleTelemetryPreferenceChange(context);
        }
    }));

    context.subscriptions.push(
        copyDisposable,
        pasteInDisposable,
        pasteAsInStatementDisposable,
        pasteNotInDisposable,
        pasteSpecialDisposable,
        pasteColumnInDisposable,
        pasteColumnNotInDisposable,
        batchProcessDisposable,
        explodeInClauseDisposable,
        toggleSplitCommand,
        toggleNotInCommand
    );

    showKeybindingScopeNoticeOnce(context);
}

// Direct paste as IN/NOT IN
async function processAndPasteClipboardDirect(
    forceNotIn: boolean,
    distinctOverride: boolean | undefined,
    dataTypeModeOverride: DataTypeMode | undefined,
    context: vscode.ExtensionContext,
    firstRowIsHeader?: boolean
) {
    try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('No active text editor.');
            return;
        }
        const dialectFamily = bucketSqlDialectFamily(editor.document.languageId);
        const clipboardText = await vscode.env.clipboard.readText();
        if (!clipboardText) {
            vscode.window.showWarningMessage('Clipboard is empty.');
            return;
        }

        const preparedValues = await prepareClipboardValuesForDirectPaste(
            clipboardText,
            parseText,
            async (items, placeHolder) => vscode.window.showQuickPick(items, { placeHolder }),
            { firstRowIsHeader }
        );

        if (!preparedValues) {
            return; // User cancelled the picker.
        }

        let parsedData = preparedValues.sqlLiterals
            ? formatSqlLiteralsForStatement(preparedValues.sqlLiterals, dataTypeModeOverride)
            : preparedValues.values;

        if (parsedData.length === 0) {
            vscode.window.showWarningMessage('No valid data found in clipboard.');
            return;
        }

        const preparedStatement = prepareValuesForStatement(parsedData, distinctOverride);
        parsedData = preparedStatement.values;
        const clauseSafety = applyClauseNullSafety(parsedData, forceNotIn);
        parsedData = clauseSafety.values;

        if (parsedData.length === 0) {
            vscode.window.showWarningMessage('No valid data remains after removing blank/NULL values from NOT IN.');
            return;
        }

        const inStatement = generateStatementWithMode(
            parsedData,
            undefined,
            forceNotIn,
            dataTypeModeOverride,
            preparedValues.sqlLiterals !== undefined
        );
        if (!await insertStatement(editor, inStatement)) {
            return;
        }
        recordSessionSqlGeneration(activeSessionTelemetry(), {
            commandName: 'pasteAs' + (forceNotIn ? 'NotIn' : 'In') + 'StatementDirect',
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            removed: preparedStatement.removed,
            useDistinct: preparedStatement.useDistinct
        });
        logSqlGenerationTelemetry({
            command: 'pasteAs' + (forceNotIn ? 'NotIn' : 'In') + 'StatementDirect',
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            dataTypeMode: resolveTelemetryDataTypeMode(dataTypeModeOverride),
            usedDistinct: preparedStatement.useDistinct,
            duplicatesRemoved: preparedStatement.removed,
            uniqueValueCount: parsedData.length,
            dialectFamily,
            origin: dataTypeModeOverride !== undefined || distinctOverride !== undefined ? 'paste_special' : 'direct',
            source: preparedValues.source
        });
        persistCurrentSessionSummary();
        vscode.window.showInformationMessage(buildPasteInsertedMessage({
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            removed: preparedStatement.removed,
            useDistinct: preparedStatement.useDistinct
        }) + (preparedValues.skippedHeader ? ` Header "${preparedValues.skippedHeader}" was not included.` : ''));
        showClauseNullWarning(
            forceNotIn ? 'NOT IN' : 'IN',
            clauseSafety.nullLikeCount,
            clauseSafety.removedNullsFromNotIn
        );
        await recordSuccessfulUse();
    } catch (error) {
        if (isSqlClauseParseError(error)) {
            showSqlClauseParseWarning('Clipboard', error);
            return;
        }
        recordExtensionError(error, 'processAndPasteClipboardDirect');
        vscode.window.showErrorMessage('Error processing clipboard.');
    }
}

// Paste Special dropdown
/**
 * Paste Special dropdown with a collapsed duplicate-handling toggle:
 * Stage 1: Choose action type (with an inline distinct/all modifier)
 * Stage 2: Choose data type override (Auto, Force Text, Force Number)
 */
async function showPasteSpecialDropdown() {
    let stageReached = 1;
    const initialDistinctOverride = vscode.workspace
        .getConfiguration('inQueryGenerator')
        .get<boolean>('distinctValues', true);
    const emitFunnel = (completed: boolean, distinctOverride: boolean) => {
        void telemetryCollector?.logEvent('paste_special_funnel', {
            stage_reached: stageReached,
            completed,
            flow_version: 2,
            used_distinct: distinctOverride
        });
    };

    type PasteSpecialActionOption = {
        itemType: 'action';
        label: string;
        command: 'extension.pasteAsInStatementDirect' | 'extension.pasteAsNotInStatementDirect' | 'extension.pasteColumnInStatement' | 'extension.pasteColumnNotInStatement';
        option: string;
    };
    type PasteSpecialModifierOption = {
        itemType: 'modifier';
        label: string;
        description: string;
        detail: string;
    };
    type PasteSpecialCancelOption = {
        itemType: 'cancel';
        label: string;
        option: 'cancel';
    };
    type PasteSpecialHeaderOption = {
        itemType: 'header_modifier';
        label: string;
        description: string;
        detail: string;
    };

    // 'default' = each action's own default (Paste IN/NOT IN: first row is data; Paste Column: header).
    type FirstRowMode = 'default' | 'header' | 'data';
    const nextFirstRowMode: Record<FirstRowMode, FirstRowMode> = { default: 'header', header: 'data', data: 'default' };
    const cycleDetail = 'Select to cycle: header, data, action default. Applies to this run only.';
    const firstRowModeItems: Record<FirstRowMode, PasteSpecialHeaderOption> = {
        default: {
            itemType: 'header_modifier',
            label: '$(list-ordered) First row: action default (current)',
            description: 'Modifier: Paste IN keeps the first row; Paste Column treats it as a header',
            detail: cycleDetail
        },
        header: {
            itemType: 'header_modifier',
            label: '$(check) First row: header (current)',
            description: 'Modifier: the first row is left out of the values',
            detail: cycleDetail
        },
        data: {
            itemType: 'header_modifier',
            label: '$(circle-large-outline) First row: data (current)',
            description: 'Modifier: every row, including the first, becomes a value',
            detail: cycleDetail
        }
    };

    let distinctOverride = initialDistinctOverride;
    let firstRowMode: FirstRowMode = 'default';

    let actionChoice: PasteSpecialActionOption | undefined;
    while (!actionChoice) {
        const modifierOption: PasteSpecialModifierOption = distinctOverride
            ? {
                itemType: 'modifier',
                label: '$(check) Distinct values (current)',
                description: 'Modifier: switch to all values for this run only',
                detail: 'Your saved setting will not change.'
            }
            : {
                itemType: 'modifier',
                label: '$(list-flat) All values (current)',
                description: 'Modifier: switch to distinct values for this run only',
                detail: 'Your saved setting will not change.'
            };

        const actionOptions: Array<PasteSpecialModifierOption | PasteSpecialHeaderOption | PasteSpecialActionOption | PasteSpecialCancelOption> = [
            modifierOption,
            firstRowModeItems[firstRowMode],
            { itemType: 'action', label: 'Paste IN Statement', command: 'extension.pasteAsInStatementDirect', option: 'paste_in_statement' },
            { itemType: 'action', label: 'Paste NOT IN Statement', command: 'extension.pasteAsNotInStatementDirect', option: 'paste_not_in_statement' },
            { itemType: 'action', label: 'Paste Column + IN Statement (use Copy with Header to select data)', command: 'extension.pasteColumnInStatement', option: 'paste_column_in_statement' },
            { itemType: 'action', label: 'Paste Column + NOT IN Statement (use Copy with Header to select data)', command: 'extension.pasteColumnNotInStatement', option: 'paste_column_not_in_statement' },
            { itemType: 'cancel', label: 'Cancel', option: 'cancel' }
        ];

        const selectedOption = await vscode.window.showQuickPick<PasteSpecialModifierOption | PasteSpecialHeaderOption | PasteSpecialActionOption | PasteSpecialCancelOption>(actionOptions, {
            placeHolder: 'Stage 1 of 2: Select paste action',
            ignoreFocusOut: true
        });

        if (!selectedOption || selectedOption.itemType === 'cancel') {
            emitFunnel(false, distinctOverride);
            return;
        }

        if (selectedOption.itemType === 'modifier') {
            distinctOverride = !distinctOverride;
            continue;
        }

        if (selectedOption.itemType === 'header_modifier') {
            firstRowMode = nextFirstRowMode[firstRowMode];
            continue;
        }

        actionChoice = selectedOption;
    }
    stageReached = 2;

    // STAGE 2: Data type override choice
    const dataTypeChoice = await vscode.window.showQuickPick(
        [
            {
                label: '$(symbol-misc) Auto-detect (Smart)',
                description: 'Automatically detect numbers, dates, GUIDs',
                value: DataTypeMode.Auto,
                detail: 'Default behavior - intelligently formats each value'
            },
            {
                label: '$(quote) Force Text (Quote All)',
                description: 'Treat all values as text (quoted)',
                value: DataTypeMode.ForceText,
                detail: 'Useful for IDs that look like numbers but should be text'
            },
            {
                label: '$(symbol-number) Force Number (Unquote All)',
                description: 'Treat all values as numbers (unquoted)',
                value: DataTypeMode.ForceNumber,
                detail: 'Non-numeric values will be quoted automatically (fallback)'
            }
        ],
        {
            placeHolder: 'Stage 2 of 2: Choose data type formatting',
            ignoreFocusOut: true
        }
    );
    if (!dataTypeChoice) {
        emitFunnel(false, distinctOverride);
        return;
    }
    const dataTypeModeOverride = dataTypeChoice.value;
    stageReached = 3;
    emitFunnel(true, distinctOverride);

    const firstRowIsHeader = firstRowMode === 'default' ? undefined : firstRowMode === 'header';

    // Execute the chosen action with all overrides
    switch (actionChoice.command) {
        case 'extension.pasteAsInStatementDirect':
            if (!extensionContext) {
                vscode.window.showErrorMessage('Extension context is not available.');
                return;
            }
            await processAndPasteClipboardDirect(false, distinctOverride, dataTypeModeOverride, extensionContext, firstRowIsHeader);
            break;
        case 'extension.pasteAsNotInStatementDirect':
            if (!extensionContext) {
                vscode.window.showErrorMessage('Extension context is not available.');
                return;
            }
            await processAndPasteClipboardDirect(true, distinctOverride, dataTypeModeOverride, extensionContext, firstRowIsHeader);
            break;
        case 'extension.pasteColumnInStatement':
            await processColumnPaste(false, distinctOverride, dataTypeModeOverride, firstRowIsHeader);
            break;
        case 'extension.pasteColumnNotInStatement':
            await processColumnPaste(true, distinctOverride, dataTypeModeOverride, firstRowIsHeader);
            break;
        default:
            break;
    }
}

// Paste Column + IN/NOT IN
async function processColumnPaste(
    forceNotIn: boolean,
    distinctOverride: boolean | undefined,
    dataTypeModeOverride: DataTypeMode | undefined,
    firstRowIsHeader?: boolean
) {
    try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('No active text editor.');
            return;
        }
        const dialectFamily = bucketSqlDialectFamily(editor.document.languageId);
        const clipboardText = await vscode.env.clipboard.readText();
        if (!clipboardText) {
            vscode.window.showWarningMessage('Clipboard is empty.');
            return;
        }

        const preparedValues = await prepareClipboardValuesForColumnPaste(
            clipboardText,
            async (items, placeHolder) => vscode.window.showQuickPick(items, { placeHolder }),
            { firstRowIsHeader }
        );

        if (!preparedValues) {
            return; // User cancelled
        }

        let values = preparedValues.sqlLiterals
            ? formatSqlLiteralsForStatement(preparedValues.sqlLiterals, dataTypeModeOverride)
            : preparedValues.values;
        if (values.length === 0) {
            vscode.window.showWarningMessage(preparedValues.skippedHeader !== undefined
                ? 'Paste Column treats the first row as a header, and there are no values below it. Use Paste IN for a plain list, or choose "First row: data" in Paste Special.'
                : 'No valid data found in selected column.');
            return;
        }

        const preparedStatement = prepareValuesForStatement(values, distinctOverride);
        values = preparedStatement.values;
        const clauseSafety = applyClauseNullSafety(values, forceNotIn);
        values = clauseSafety.values;

        if (values.length === 0) {
            vscode.window.showWarningMessage('No valid data remains after removing blank/NULL values from NOT IN.');
            return;
        }

        // Prompt for column name (suggest detected header if available). Escape cancels the whole command.
        const columnNameInput = await promptForColumnName(preparedValues.suggestedColumnName, editor.document.languageId);
        if (columnNameInput === undefined) {
            return;
        }

        const resolvedColumnName = columnNameInput;
        const inStatement = generateStatementWithMode(
            values,
            resolvedColumnName,
            forceNotIn,
            dataTypeModeOverride,
            preparedValues.sqlLiterals !== undefined
        );
        if (!await insertStatement(editor, inStatement)) {
            return;
        }
        recordSessionSqlGeneration(activeSessionTelemetry(), {
            commandName: 'pasteColumn' + (forceNotIn ? 'NotIn' : 'In') + 'Statement',
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            removed: preparedStatement.removed,
            useDistinct: preparedStatement.useDistinct
        });
        logSqlGenerationTelemetry({
            command: 'pasteColumn' + (forceNotIn ? 'NotIn' : 'In') + 'Statement',
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            dataTypeMode: resolveTelemetryDataTypeMode(dataTypeModeOverride),
            usedDistinct: preparedStatement.useDistinct,
            duplicatesRemoved: preparedStatement.removed,
            uniqueValueCount: values.length,
            dialectFamily,
            origin: dataTypeModeOverride !== undefined || distinctOverride !== undefined ? 'paste_special' : 'column',
            source: preparedValues.source
        });
        persistCurrentSessionSummary();
        vscode.window.showInformationMessage(buildPasteInsertedMessage({
            clauseType: forceNotIn ? 'NOT IN' : 'IN',
            removed: preparedStatement.removed,
            useDistinct: preparedStatement.useDistinct,
            columnName: resolvedColumnName
        }));
        showClauseNullWarning(
            forceNotIn ? 'NOT IN' : 'IN',
            clauseSafety.nullLikeCount,
            clauseSafety.removedNullsFromNotIn
        );
        await recordSuccessfulUse();
    } catch (error) {
        if (isSqlClauseParseError(error)) {
            showSqlClauseParseWarning('Clipboard', error);
            return;
        }
        recordExtensionError(error, 'processColumnPaste');
        vscode.window.showErrorMessage('Error processing column paste.');
    }
}

// Existing logic for selection, batch, and preview
async function processSelection() {
    try {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            const dialectFamily = bucketSqlDialectFamily(editor.document.languageId);
            const selection = editor.selection;
            const selectedText = editor.document.getText(selection);

            if (selectedText) {
                if (selectedText.length > 100000) {
                    vscode.window.showWarningMessage('Processing a large amount of data. This might take a moment.');
                }
                const sqlLiterals = parseSqlInClauseLiterals(selectedText);
                let data = sqlLiterals ? formatSqlLiteralsForStatement(sqlLiterals) : parseText(selectedText);
                if (data.length === 0) {
                    vscode.window.showWarningMessage('No valid data found in selection.');
                    return;
                }
                const preparedStatement = prepareValuesForStatement(data);
                data = preparedStatement.values;
                const useNotIn = vscode.workspace.getConfiguration('inQueryGenerator').get<boolean>('useNotIn', false);
                const clauseSafety = applyClauseNullSafety(data, useNotIn);
                data = clauseSafety.values;

                if (data.length === 0) {
                    vscode.window.showWarningMessage('No valid data remains after removing blank/NULL values from NOT IN.');
                    return;
                }

                const inStatement = generateInStatement(data, undefined, undefined, sqlLiterals !== null);
                const outcome = await previewAndApplyStatement({ inStatement, editor, isCopyCommand: true });
                if (outcome === 'cancelled' || outcome === 'edit_failed') {
                    return;
                }
                recordSessionSqlGeneration(activeSessionTelemetry(), {
                    commandName: 'copyAsInStatement',
                    clauseType: useNotIn ? 'NOT IN' : 'IN',
                    removed: preparedStatement.removed,
                    useDistinct: preparedStatement.useDistinct
                });
                logSqlGenerationTelemetry({
                    command: 'copyAsInStatement',
                    clauseType: useNotIn ? 'NOT IN' : 'IN',
                    dataTypeMode: resolveTelemetryDataTypeMode(),
                    usedDistinct: preparedStatement.useDistinct,
                    duplicatesRemoved: preparedStatement.removed,
                    uniqueValueCount: data.length,
                    dialectFamily,
                    origin: 'copy'
                });
                persistCurrentSessionSummary();
                if (preparedStatement.useDistinct) {
                    vscode.window.showInformationMessage(buildDeduplicationMessage('Selection', preparedStatement.removed));
                }
                showClauseNullWarning(
                    useNotIn ? 'NOT IN' : 'IN',
                    clauseSafety.nullLikeCount,
                    clauseSafety.removedNullsFromNotIn
                );
                if (outcome === 'copied') {
                    vscode.window.showInformationMessage(buildSelectionCopiedMessage(data.length));
                }
                await recordSuccessfulUse();
            } else {
                vscode.window.showWarningMessage('No text selected.');
            }
        } else {
            vscode.window.showWarningMessage('No active text editor.');
        }
    } catch (error) {
        if (isSqlClauseParseError(error)) {
            showSqlClauseParseWarning('Selection', error);
            return;
        }
        recordExtensionError(error, 'processSelection');
        vscode.window.showErrorMessage('Error processing selection.');
    }
}


async function processBatchData() {
    try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('No active text editor.');
            return;
        }

        const selection = editor.selection;
        const selectedText = editor.document.getText(selection);

        if (!selectedText) {
            vscode.window.showWarningMessage('No text selected.');
            return;
        }

        // Batch processing is header-based: the first row is always the header, whatever the heuristic says.
        const { data } = detectTableData(selectedText);

        if (data.length <= 1 || data[0].length < 2) {
            vscode.window.showWarningMessage('Select tabular data with a header row followed by at least one data row.');
            return;
        }

        await processBatchDataFromArray(data);
    } catch (error) {
        recordExtensionError(error, 'processBatchData');
        vscode.window.showErrorMessage('Error processing selection.');
    }
}

async function processBatchDataFromArray(data: string[][]) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const dialectFamily = bucketSqlDialectFamily(editor.document.languageId);

    const headers = data[0];
    // Carry the column index on each item: headers can repeat (two "ID" columns), so a label lookup
    // would return the first match.
    const columns = headers.map((header, index) => ({
        label: header || `Column ${index + 1}`,
        description: `column ${index + 1}`,
        index
    }));

    const selectedColumn = await vscode.window.showQuickPick(
        columns,
        { placeHolder: 'Select column for IN clause' }
    );

    if (selectedColumn) {
        const columnIndex = selectedColumn.index;
        let values = data.slice(1).map(row => row[columnIndex] || '').filter(val => val !== '');

        if (values.length === 0) {
            vscode.window.showWarningMessage('No valid data found in selected column.');
            return;
        }

        const preparedStatement = prepareValuesForStatement(values);
        values = preparedStatement.values;
        const clauseSafety = applyClauseNullSafety(values, false);
        values = clauseSafety.values;

        const columnNameInput = await promptForColumnName(headers[columnIndex] ?? '', editor.document.languageId);
        if (columnNameInput === undefined) {
            return;
        }

        const inStatement = generateInStatement(values, columnNameInput, false);
        const outcome = await previewAndApplyStatement({ inStatement, editor, isCopyCommand: false });
        if (outcome === 'cancelled' || outcome === 'edit_failed') {
            return;
        }
        recordSessionSqlGeneration(activeSessionTelemetry(), {
            commandName: 'batchProcessInStatement',
            clauseType: 'IN',
            removed: preparedStatement.removed,
            useDistinct: preparedStatement.useDistinct
        });
        logSqlGenerationTelemetry({
            command: 'batchProcessInStatement',
            clauseType: 'IN',
            dataTypeMode: resolveTelemetryDataTypeMode(),
            usedDistinct: preparedStatement.useDistinct,
            duplicatesRemoved: preparedStatement.removed,
            uniqueValueCount: values.length,
            dialectFamily,
            origin: 'batch'
        });
        persistCurrentSessionSummary();
        if (preparedStatement.useDistinct) {
            vscode.window.showInformationMessage(buildDeduplicationMessage('Batch', preparedStatement.removed));
        }
        showClauseNullWarning('IN', clauseSafety.nullLikeCount, clauseSafety.removedNullsFromNotIn);
        await recordSuccessfulUse();
    }
}

async function explodeInClauseToLines() {
    try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('No active text editor.');
            return;
        }

        const selection = editor.selection;
        const selectedText = editor.document.getText(selection);
        if (!selectedText) {
            vscode.window.showWarningMessage('No text selected.');
            return;
        }

        let values: string[] | null;
        try {
            values = parseSqlInClauseValues(selectedText);
        } catch (error) {
            if (isSqlClauseParseError(error)) {
                showSqlClauseParseWarning('Selection', error);
                return;
            }
            throw error;
        }

        if (values === null) {
            vscode.window.showWarningMessage('Selection is not a valid SQL IN/NOT IN clause.');
            return;
        }

        if (values.length === 0) {
            // Replacing the selection with nothing would silently delete it.
            vscode.window.showWarningMessage('The selected IN/NOT IN clause has no values to explode.');
            return;
        }

        const lineEnding = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
        if (!await insertStatement(editor, values.join(lineEnding))) {
            return;
        }
        vscode.window.showInformationMessage(`Exploded ${values.length} value${values.length === 1 ? '' : 's'} into lines.`);
        await recordSuccessfulUse();
    } catch (error) {
        recordExtensionError(error, 'explodeInClauseToLines');
        vscode.window.showErrorMessage('Error exploding SQL IN clause.');
    }
}

export function parseText(text: string): string[] {
    try {
        const config = vscode.workspace.getConfiguration('inQueryGenerator');
        const splitOnWhitespace = config.get<boolean>('splitOnWhitespace', false);
        return pureParseText(text, splitOnWhitespace);
    } catch (error) {
        recordExtensionError(error, 'parseText');
        vscode.window.showErrorMessage('Failed to parse input.');
        return [];
    }
}

export function generateInStatement(
    data: string[],
    columnName?: string,
    forceNotIn?: boolean,
    preformatted: boolean = false
): string {
    if (data.length === 0) {
        vscode.window.showWarningMessage('No data to generate IN statement.');
        return '';
    }

    return generateStatement(data, columnName, forceNotIn, preformatted);
}

export function formatValue(item: string): string {
    return formatValueWithConfig(item);
}

export async function deactivate() {
    if (statusBarItem) {
        statusBarItem.dispose();
    }
    if (telemetryCollector) {
        await telemetryCollector.dispose();
    }
}

// Export for use in other modules
export function getTelemetryCollector() {
    return telemetryCollector;
}
