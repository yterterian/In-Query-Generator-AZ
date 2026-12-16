import { detectAndParseTableData, extractSingleColumnValue, isSingleColumnWithCommas } from './utils/csvParser';
import { parseSqlInClauseLiterals, SqlLiteral } from './pure';

export interface DetectedTableData {
    /** Heuristic guess only. It may suggest a header to the user but must never by itself drop a row. */
    hasHeaders: boolean;
    data: string[][];
    debugInfo?: string;
}

export type ClipboardPreparationSource =
    | 'parsed_text'
    | 'selected_column'
    | 'selected_lines'
    | 'flattened_values'
    | 'detected_single_column'
    | 'sql_clause'
    | 'raw_lines';

export interface PreparedClipboardValues {
    values: string[];
    suggestedColumnName: string;
    source: ClipboardPreparationSource;
    /** Set when the input was an existing SQL IN/NOT IN clause; values then mirrors the literal values. */
    sqlLiterals?: SqlLiteral[];
    /** First-row value that was treated as a header and left out of values, so callers can say so. */
    skippedHeader?: string;
}

/**
 * Whether the first clipboard row is a header. Each command has a fixed default (direct paste: data,
 * Paste Column: header); Paste Special and the column picker let the user override it for one run.
 */
export interface FirstRowOptions {
    firstRowIsHeader?: boolean;
}

type ColumnSelection =
    | { kind: 'column'; index: number }
    | { kind: 'lines' }
    | { kind: 'flatten' }
    | { kind: 'toggle_header' };

export interface ColumnPromptItem {
    label: string;
    description: string;
    detail?: string;
    selection: ColumnSelection;
}

type PromptForColumn = (items: ColumnPromptItem[], placeHolder: string) => Promise<ColumnPromptItem | undefined>;

type ResolvedColumnSelection = {
    selection: Exclude<ColumnSelection, { kind: 'toggle_header' }>;
    firstRowIsHeader: boolean;
};

const EACH_LINE_AS_VALUE_LABEL = 'Each line as one value';
const FLATTEN_ALL_VALUES_LABEL = 'All values (flatten every field into the list)';
export const FIRST_ROW_IS_HEADER_LABEL = '$(check) First row is a header';
export const FIRST_ROW_IS_DATA_LABEL = '$(circle-large-outline) First row is data';

function prepareSqlClauseValues(clipboardText: string): PreparedClipboardValues | undefined {
    // SQL must be recognised before CSV detection: a multi-line IN clause (including this extension's own
    // output) otherwise looks like comma-delimited rows and gets split into fragments such as "id IN (".
    const literals = parseSqlInClauseLiterals(clipboardText);
    if (literals === null) {
        return undefined;
    }

    return {
        values: literals.map(literal => literal.value),
        suggestedColumnName: '',
        source: 'sql_clause',
        sqlLiterals: literals
    };
}

function hasMultipleColumns(data: string[][]): boolean {
    return data.length > 0 && data[0].length > 1;
}

function getDataRows(data: string[][], firstRowIsHeader: boolean): string[][] {
    return firstRowIsHeader ? data.slice(1) : data;
}

function getNonEmptyColumnValues(dataRows: string[][], columnIndex: number): string[] {
    return dataRows
        .map(row => row[columnIndex] || '')
        .filter(val => val !== '');
}

function getFlattenedNonEmptyValues(dataRows: string[][]): string[] {
    return dataRows
        .flatMap(row => row)
        .map(value => value || '')
        .filter(value => value !== '');
}

function getTrimmedNonEmptyLines(text: string): string[] {
    return text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0);
}

function formatValueCount(count: number): string {
    return `${count} value${count === 1 ? '' : 's'}`;
}

function buildColumnPromptItems(
    clipboardText: string,
    data: string[][],
    firstRowIsHeader: boolean,
    headerSuggested: boolean
): ColumnPromptItem[] {
    const firstRow = data[0] ?? [];
    const dataRows = getDataRows(data, firstRowIsHeader);
    const items: ColumnPromptItem[] = firstRow.map((header, index) => ({
        label: firstRowIsHeader && header ? header : `Column ${index + 1}`,
        description: formatValueCount(getNonEmptyColumnValues(dataRows, index).length),
        selection: { kind: 'column', index }
    }));

    if (!firstRowIsHeader) {
        // Raw-line and flatten options are only offered for headerless data because explicit
        // headers mean the user expects column semantics rather than alternate
        // interpretations of the clipboard payload.
        items.push({
            label: EACH_LINE_AS_VALUE_LABEL,
            description: formatValueCount(getTrimmedNonEmptyLines(clipboardText).length),
            detail: 'Ignore commas and keep each original clipboard line as a single value.',
            selection: { kind: 'lines' }
        });
        items.push({
            label: FLATTEN_ALL_VALUES_LABEL,
            description: formatValueCount(getFlattenedNonEmptyValues(dataRows).length),
            detail: 'Flatten every parsed field into the list.',
            selection: { kind: 'flatten' }
        });
    }

    // Last, so pressing Enter on the first item stays the fast path. The heuristic only adds a hint here.
    items.push(firstRowIsHeader
        ? {
            label: FIRST_ROW_IS_HEADER_LABEL,
            description: 'Select to include the first row as data',
            detail: `Header row: ${firstRow.join(', ')}`,
            selection: { kind: 'toggle_header' }
        }
        : {
            label: FIRST_ROW_IS_DATA_LABEL,
            description: headerSuggested
                ? 'The first row looks like a header. Select to treat it as one'
                : 'Select to treat the first row as a header',
            detail: `First row: ${firstRow.join(', ')}`,
            selection: { kind: 'toggle_header' }
        });

    return items;
}

async function promptForColumnSelection(
    clipboardText: string,
    data: string[][],
    initialFirstRowIsHeader: boolean,
    headerSuggested: boolean,
    promptForColumn: PromptForColumn
): Promise<ResolvedColumnSelection | undefined> {
    let firstRowIsHeader = initialFirstRowIsHeader;

    for (;;) {
        const selectedItem = await promptForColumn(
            buildColumnPromptItems(clipboardText, data, firstRowIsHeader, headerSuggested),
            firstRowIsHeader
                ? 'Multiple columns detected (first row is a header). Select the column for the IN clause.'
                : 'Multiple columns detected (first row is data). Select the column for the IN clause.'
        );

        if (!selectedItem) {
            return undefined;
        }

        if (selectedItem.selection.kind === 'toggle_header') {
            firstRowIsHeader = !firstRowIsHeader;
            continue;
        }

        return { selection: selectedItem.selection, firstRowIsHeader };
    }
}

function valuesFromColumnSelection(
    clipboardText: string,
    data: string[][],
    { selection, firstRowIsHeader }: ResolvedColumnSelection
): PreparedClipboardValues {
    if (selection.kind === 'lines') {
        return {
            values: getTrimmedNonEmptyLines(clipboardText),
            suggestedColumnName: '',
            source: 'selected_lines'
        };
    }

    if (selection.kind === 'flatten') {
        return {
            values: getFlattenedNonEmptyValues(getDataRows(data, firstRowIsHeader)),
            suggestedColumnName: '',
            source: 'flattened_values'
        };
    }

    return {
        values: getNonEmptyColumnValues(getDataRows(data, firstRowIsHeader), selection.index),
        suggestedColumnName: firstRowIsHeader ? data[0]?.[selection.index] ?? '' : '',
        source: 'selected_column'
    };
}

/** Rows of a single-column clipboard, keeping comma-containing lines whole. */
function getSingleColumnRows(clipboardText: string, data: string[][]): string[] {
    if (data.length > 0 && data[0].length === 1) {
        return data.map(row => row[0] ?? '');
    }

    return getTrimmedNonEmptyLines(clipboardText).map(extractSingleColumnValue);
}

function valuesWithHeaderRow(rows: string[]): PreparedClipboardValues {
    const [header = '', ...dataRows] = rows;
    return {
        values: dataRows.filter(value => value !== ''),
        suggestedColumnName: header,
        source: 'detected_single_column',
        skippedHeader: header
    };
}

export function detectTableData(text: string): DetectedTableData {
    const parseResult = detectAndParseTableData(text);

    // If parsing failed, preserve comma-delimited lines as a non-lossy single-column shape.
    // This keeps wildly inconsistent comma-rich clipboard rows intact instead of truncating
    // them at the first comma or discarding them as malformed table data.
    if (!parseResult.hasHeaders && parseResult.data.length === 0) {
        if (isSingleColumnWithCommas(text) || parseResult.delimiter === ',') {
            const lines = text.trim().split(/\r?\n/).filter(line => line.trim().length > 0);
            return {
                hasHeaders: false,
                data: lines.map(line => [extractSingleColumnValue(line)]),
                debugInfo: 'Detected single-column data with embedded commas'
            };
        }
    }

    return {
        hasHeaders: parseResult.hasHeaders,
        data: parseResult.data,
        debugInfo: parseResult.debugInfo
    };
}

/**
 * Direct Paste IN / NOT IN. Every value is kept by default: the first row is only treated as a header
 * when the caller says so (Paste Special override) or the user toggles it in the column picker.
 */
export async function prepareClipboardValuesForDirectPaste(
    clipboardText: string,
    parseValues: (text: string) => string[],
    promptForColumn: PromptForColumn,
    options: FirstRowOptions = {}
): Promise<PreparedClipboardValues | undefined> {
    const sqlClause = prepareSqlClauseValues(clipboardText);
    if (sqlClause) {
        return sqlClause;
    }

    const { hasHeaders: headerSuggested, data } = detectTableData(clipboardText);
    const firstRowIsHeader = options.firstRowIsHeader ?? false;

    if (hasMultipleColumns(data)) {
        const resolved = await promptForColumnSelection(
            clipboardText,
            data,
            firstRowIsHeader,
            headerSuggested,
            promptForColumn
        );

        if (!resolved) {
            return undefined;
        }

        // Direct paste never fills in a column name, even from a header.
        return { ...valuesFromColumnSelection(clipboardText, data, resolved), suggestedColumnName: '' };
    }

    if (firstRowIsHeader) {
        return { ...valuesWithHeaderRow(getSingleColumnRows(clipboardText, data)), suggestedColumnName: '' };
    }

    if (data.length > 0 && data[0].length === 1 && isSingleColumnWithCommas(clipboardText)) {
        return {
            values: getNonEmptyColumnValues(data, 0),
            suggestedColumnName: '',
            source: 'detected_single_column'
        };
    }

    return {
        values: parseValues(clipboardText),
        suggestedColumnName: '',
        source: 'parsed_text'
    };
}

/**
 * Paste Column + IN / NOT IN. The user chose a header-based operation, so the first row is a header
 * unless the caller (Paste Special) or the column picker toggle says otherwise.
 */
export async function prepareClipboardValuesForColumnPaste(
    clipboardText: string,
    promptForColumn: PromptForColumn,
    options: FirstRowOptions = {}
): Promise<PreparedClipboardValues | undefined> {
    const sqlClause = prepareSqlClauseValues(clipboardText);
    if (sqlClause) {
        return sqlClause;
    }

    const { hasHeaders: headerSuggested, data } = detectTableData(clipboardText);
    const firstRowIsHeader = options.firstRowIsHeader ?? true;

    if (hasMultipleColumns(data)) {
        const resolved = await promptForColumnSelection(
            clipboardText,
            data,
            firstRowIsHeader,
            headerSuggested,
            promptForColumn
        );

        return resolved ? valuesFromColumnSelection(clipboardText, data, resolved) : undefined;
    }

    const rows = getSingleColumnRows(clipboardText, data);
    if (firstRowIsHeader) {
        return valuesWithHeaderRow(rows);
    }

    return {
        values: rows.filter(value => value !== ''),
        suggestedColumnName: '',
        source: 'raw_lines'
    };
}
