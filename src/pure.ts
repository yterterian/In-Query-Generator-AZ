/**
 * Pure logic for IN statement generation, parsing, and formatting.
 * No VS Code dependencies.
 */

export interface FormatOptions {
    oneValuePerLine: boolean;
    maxValuesPerLine: number;
    indentSize: number;
}

/**
 * Data type detection strategy for value formatting
 */
export enum DataTypeMode {
    /** Automatically detect numbers, dates, GUIDs (smart mode) */
    Auto = 'auto',
    /** Force all values to be treated as text (quoted) */
    ForceText = 'force_text',
    /** Force all values to be treated as numbers (unquoted, with fallback) */
    ForceNumber = 'force_number'
}

// Identifier grammar shared by IN-clause detection and column-name validation. Quoted forms allow their
// escaped closing character ("" inside "...", ]] inside [...], `` inside `...`).
const SQL_IDENTIFIER_PART = '(?:\\[(?:[^\\]]|\\]\\])+\\]|"(?:[^"]|"")+"|`(?:[^`]|``)+`|[A-Za-z_@#][\\w$@#]*)';
const SQL_IDENTIFIER_PATH = `${SQL_IDENTIFIER_PART}(?:\\s*\\.\\s*${SQL_IDENTIFIER_PART})*`;
const SQL_IN_CLAUSE_HEAD = new RegExp(`^(?:${SQL_IDENTIFIER_PATH}\\s+)?(?:NOT\\s+)?IN\\s*\\(`, 'i');
const SQL_STRING_LITERAL = /^'(?:[^']|'')*'$/;
const SQL_NUMERIC_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type SqlClauseParseErrorKind = 'malformed' | 'unsupported';

/**
 * Raised when text starts like an IN/NOT IN clause but cannot be rebuilt safely. Callers show the message
 * and leave the selection and clipboard untouched.
 */
export class SqlClauseParseError extends Error {
    constructor(readonly kind: SqlClauseParseErrorKind, readonly reason: string) {
        super(`${kind === 'malformed' ? 'Malformed' : 'Unsupported'} SQL IN clause: ${reason}.`);
        this.name = 'SqlClauseParseError';
    }
}

function isSupportedSqlLiteral(token: string): boolean {
    return SQL_STRING_LITERAL.test(token) || SQL_NUMERIC_LITERAL.test(token) || /^null$/i.test(token);
}

function describeToken(token: string): string {
    return token.length > 40 ? `${token.slice(0, 37)}...` : token;
}

/**
 * Splits a single `[column] [NOT] IN (...)` clause into raw literal tokens. Returns null when the text does
 * not start like an IN clause. Only quoted strings, numbers and NULL are accepted, and nothing but an
 * optional semicolon may follow the closing parenthesis, so `IN (1,2) OR id IN (3,4)` is rejected rather
 * than read as one list.
 */
function parseSqlValueList(text: string): string[] | null {
    const trimmed = text.trim();
    const head = trimmed.match(SQL_IN_CLAUSE_HEAD);
    if (!head) {
        return null;
    }

    const tokens: string[] = [];
    let current = '';
    let inQuotes = false;
    let closeIndex = -1;

    for (let index = head[0].length; index < trimmed.length; index++) {
        const char = trimmed[index];

        if (inQuotes) {
            current += char;
            if (char === '\'') {
                if (trimmed[index + 1] === '\'') {
                    current += '\'';
                    index++;
                } else {
                    inQuotes = false;
                }
            }
            continue;
        }

        if (char === '\'') {
            inQuotes = true;
            current += char;
            continue;
        }

        if (char === ',') {
            tokens.push(current.trim());
            current = '';
            continue;
        }

        if (char === ')') {
            closeIndex = index;
            break;
        }

        if (char === '(') {
            throw new SqlClauseParseError('unsupported', 'nested parentheses, subqueries and expressions are not supported');
        }

        current += char;
    }

    if (inQuotes) {
        throw new SqlClauseParseError('malformed', 'a quoted value is not closed');
    }

    if (closeIndex === -1) {
        throw new SqlClauseParseError('malformed', 'the closing parenthesis is missing');
    }

    // Plain string check rather than /^\s*;?\s*$/, whose adjacent \s* groups backtrack polynomially on long
    // whitespace runs (CodeQL js/polynomial-redos).
    const trailing = trimmed.slice(closeIndex + 1).trim();
    if (trailing !== '' && trailing !== ';') {
        throw new SqlClauseParseError(
            'unsupported',
            'only a single IN (...) list can be rebuilt, not a compound condition or anything after it'
        );
    }

    tokens.push(current.trim());

    if (tokens.length === 1 && tokens[0] === '') {
        return [];
    }

    for (const token of tokens) {
        if (token === '') {
            throw new SqlClauseParseError('malformed', 'the list contains an empty item');
        }

        if (!isSupportedSqlLiteral(token)) {
            throw new SqlClauseParseError(
                'unsupported',
                `${describeToken(token)} is not a quoted string, number or NULL`
            );
        }
    }

    return tokens;
}

/**
 * A value parsed from an existing SQL IN/NOT IN clause, keeping whether it was a quoted string literal
 * so regeneration never turns '123' into 123, 'NULL' into NULL, or '' into NULL.
 */
export interface SqlLiteral {
    value: string;
    quoted: boolean;
}

function toSqlLiteral(token: string): SqlLiteral {
    if (token.length >= 2 && token.startsWith('\'') && token.endsWith('\'')) {
        return { value: token.slice(1, -1).replace(/''/g, '\''), quoted: true };
    }

    if (/^null$/i.test(token)) {
        return { value: 'NULL', quoted: false };
    }

    return { value: token, quoted: false };
}

/**
 * Parses an SQL IN/NOT IN clause into typed literals. Returns null when the text is not an IN clause.
 * Throws SqlClauseParseError when it looks like one but is malformed or uses unsupported SQL.
 */
export function parseSqlInClauseLiterals(text: string): SqlLiteral[] | null {
    const tokens = parseSqlValueList(text);
    if (tokens === null) {
        return null;
    }

    return tokens.map(toSqlLiteral);
}

export function parseSqlInClauseValues(text: string): string[] | null {
    const tokens = parseSqlValueList(text);
    if (tokens === null) {
        return null;
    }

    return tokens.map(token => toSqlLiteral(token).value);
}

/**
 * Formats a literal parsed from an existing SQL clause, preserving its original type unless an explicit
 * Force Text / Force Number override asks otherwise. Unquoted NULL always stays NULL.
 */
export function formatSqlLiteral(literal: SqlLiteral, dataTypeMode: DataTypeMode = DataTypeMode.Auto): string {
    if (!literal.quoted) {
        if (literal.value === 'NULL') {
            return 'NULL';
        }

        return dataTypeMode === DataTypeMode.ForceText ? formatAsText(literal.value) : literal.value;
    }

    if (dataTypeMode === DataTypeMode.ForceNumber && isNumeric(literal.value)) {
        return literal.value;
    }

    return formatAsText(literal.value);
}

export function parseText(
    text: string,
    splitOnWhitespace: boolean = false
): string[] {
    if (text.trim() === '') {
        return [];
    }

    const sqlValues = parseSqlInClauseValues(text);
    if (sqlValues !== null) {
        return sqlValues;
    }

    let result: string[];

    if (splitOnWhitespace) {
        result = text.split(/\s+/)
            .map(item => item.trim())
            .filter(item => item !== '');
    } else {
        // Scan each boundary once. Tabs, commas and interior blank lines represent fields.
        let start = 0;
        let end = text.length;
        while (start < end && (text[start] === '\r' || text[start] === '\n')) {
            start++;
        }
        while (end > start && (text[end - 1] === '\r' || text[end - 1] === '\n')) {
            end--;
        }
        result = text.slice(start, end)
            .split(/\r\n|\n|\r/)
            .flatMap(splitDelimitedLine);
    }

    return result;
}

/**
 * Splits one line on tabs and commas, honouring CSV-style double-quoted fields so "Smith, Jane"
 * stays one value. A quote only opens a quoted field at the start of that field.
 */
function splitDelimitedLine(line: string): string[] {
    const fields: string[] = [];
    let current = '';
    let inQuotes = false;
    let fieldStart = true;

    for (let index = 0; index < line.length; index++) {
        const char = line[index];

        if (inQuotes) {
            if (char === '"' && line[index + 1] === '"') {
                current += '"';
                index++;
            } else if (char === '"') {
                inQuotes = false;
            } else {
                current += char;
            }
            continue;
        }

        if (char === '"' && fieldStart && current.trim() === '') {
            current = '';
            inQuotes = true;
            fieldStart = false;
            continue;
        }

        if (char === ',' || char === '\t') {
            fields.push(current.trim());
            current = '';
            fieldStart = true;
            continue;
        }

        current += char;
        if (char.trim() !== '') {
            fieldStart = false;
        }
    }

    if (inQuotes) {
        // Unbalanced quote: fall back to plain splitting rather than swallowing the rest of the line.
        return line.split(/\t|,/).map(item => item.trim());
    }

    fields.push(current.trim());
    return fields;
}

/**
 * True when the text is a plain or qualified SQL identifier (customer_id, dbo.Customer.CustomerID,
 * [Product Name], "Product Name", `Product Name`) that can be inserted before IN without quoting.
 */
export function isSafeSqlIdentifier(name: string): boolean {
    return new RegExp(`^${SQL_IDENTIFIER_PATH}$`).test(name.trim());
}

export type IdentifierQuoteStyle = 'double' | 'bracket' | 'backtick';

/** The delimited-identifier style to suggest for an editor language (see bucketSqlDialectFamily). */
export function identifierQuoteStyleForDialect(dialectFamily: string): IdentifierQuoteStyle {
    switch (dialectFamily) {
        case 'sqlserver':
            return 'bracket';
        case 'mysql':
        case 'bigquery':
        case 'databricks_spark':
            return 'backtick';
        default:
            // ANSI SQL: PostgreSQL, Oracle, SQLite, Snowflake, and SQL Server with QUOTED_IDENTIFIER ON.
            return 'double';
    }
}

/** Wraps one identifier part in delimiters, escaping the closing delimiter by doubling it. */
export function quoteSqlIdentifier(name: string, style: IdentifierQuoteStyle = 'double'): string {
    switch (style) {
        case 'bracket':
            return `[${name.replace(/\]/g, ']]')}]`;
        case 'backtick':
            return `\`${name.replace(/`/g, '``')}\``;
        default:
            return `"${name.replace(/"/g, '""')}"`;
    }
}

/**
 * A column name that is safe to put before IN: the name itself when it is already a valid (optionally
 * qualified or quoted) identifier, otherwise the whole text quoted as one identifier. Empty stays empty.
 */
export function toSafeSqlIdentifier(name: string, style: IdentifierQuoteStyle = 'double'): string {
    const trimmed = name.trim();
    if (trimmed === '' || isSafeSqlIdentifier(trimmed)) {
        return trimmed;
    }

    return quoteSqlIdentifier(trimmed, style);
}

/**
 * Type guard: checks if a string is a valid number
 */
function isNumeric(value: string): boolean {
    return /^-?\d+(\.\d+)?$/.test(value);
}

function hasLeadingZeroInteger(value: string): boolean {
    return /^-?0\d+$/.test(value);
}

function isValidDateParts(year: number, month: number, day: number): boolean {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
        return false;
    }

    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }

    const candidate = new Date(Date.UTC(year, month - 1, day));
    return candidate.getUTCFullYear() === year
        && candidate.getUTCMonth() === month - 1
        && candidate.getUTCDate() === day;
}

function isValidTimeParts(hour: number, minute: number, second: number): boolean {
    return Number.isInteger(hour)
        && Number.isInteger(minute)
        && Number.isInteger(second)
        && hour >= 0
        && hour <= 23
        && minute >= 0
        && minute <= 59
        && second >= 0
        && second <= 59;
}

/**
 * Type guard: checks if a string is a date
 */
function isDate(value: string): boolean {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) {
        return false;
    }

    const [, year, month, day] = match;
    return isValidDateParts(Number(year), Number(month), Number(day));
}

/**
 * Type guard: checks if a string is a datetime
 */
function isDateTime(value: string): boolean {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
    if (!match) {
        return false;
    }

    const [, year, month, day, hour, minute, second] = match;
    return isValidDateParts(Number(year), Number(month), Number(day))
        && isValidTimeParts(Number(hour), Number(minute), Number(second));
}

/**
 * Type guard: checks if a string is a GUID
 */
function isGuid(value: string): boolean {
    return /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(value);
}

/**
 * Escapes single quotes for SQL string literals
 */
function escapeSqlString(value: string): string {
    return value.replace(/'/g, "''");
}

/**
 * Formats a string value as a quoted SQL string
 */
function formatAsText(value: string): string {
    return `'${escapeSqlString(value)}'`;
}

/**
 * Attempts to format a value as a number, returns formatted value with fallback to text
 */
function tryFormatAsNumber(value: string): string {
    if (isNumeric(value)) {
        return value;
    }
    // Silent fallback: if not numeric, quote it
    return formatAsText(value);
}

/**
 * Formats a value based on auto-detection rules
 */
function formatAutoDetect(value: string): string {
    // Numbers stay unquoted
    if (isNumeric(value) && !hasLeadingZeroInteger(value)) {
        return value;
    }

    // Dates, datetimes, and GUIDs are quoted
    if (isDate(value) || isDateTime(value) || isGuid(value)) {
        return formatAsText(value);
    }

    // Everything else is quoted
    return formatAsText(value);
}

export function isNullLikeValue(item: string): boolean {
    const trimmedItem = item.trim();
    return !trimmedItem || trimmedItem.toLowerCase() === 'null';
}

/**
 * Formats a single value for SQL IN clause based on data type strategy.
 *
 * @param item - The value to format
 * @param dataTypeMode - The detection strategy to use
 * @returns Formatted SQL value (e.g., 'text', 123, NULL)
 *
 * @remarks
 * - Empty strings and 'null' (case-insensitive) are always formatted as NULL
 * - ForceNumber mode silently falls back to quoting non-numeric values
 * - All string values have single quotes escaped ('' in SQL)
 */
export function formatValue(
    item: string,
    dataTypeMode: DataTypeMode = DataTypeMode.Auto
): string {
    // NULL handling is universal - always takes precedence
    if (isNullLikeValue(item)) {
        return 'NULL';
    }

    const trimmedItem = item.trim();

    // Apply formatting strategy based on mode
    switch (dataTypeMode) {
        case DataTypeMode.Auto:
            return formatAutoDetect(trimmedItem);

        case DataTypeMode.ForceText:
            return formatAsText(item);

        case DataTypeMode.ForceNumber:
            return tryFormatAsNumber(trimmedItem);

        default: {
            // Exhaustive check - TypeScript will error if we miss a case
            const _exhaustive: never = dataTypeMode;
            throw new Error(`Unhandled DataTypeMode: ${_exhaustive}`);
        }
    }
}

export const FORMAT_LIMITS = {
    maxValuesPerLine: { min: 0, max: 1000, default: 5 },
    indentSize: { min: 0, max: 16, default: 4 }
} as const;

function clampInteger(value: unknown, limits: { min: number; max: number; default: number }): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return limits.default;
    }

    return Math.min(limits.max, Math.max(limits.min, Math.floor(value)));
}

/**
 * Coerces user-supplied formatting settings into safe bounds so bad values cannot throw
 * (e.g. ' '.repeat(-1)) or allocate huge strings in the extension host.
 */
export function normalizeFormatOptions(options?: Partial<FormatOptions>): FormatOptions {
    return {
        oneValuePerLine: options?.oneValuePerLine === true,
        maxValuesPerLine: clampInteger(options?.maxValuesPerLine, FORMAT_LIMITS.maxValuesPerLine),
        indentSize: clampInteger(options?.indentSize, FORMAT_LIMITS.indentSize)
    };
}

/**
 * Generates SQL IN/NOT IN statement from array of values.
 *
 * @param data - Array of string values to include in the IN clause
 * @param options - Configuration options
 * @returns Formatted SQL IN/NOT IN statement
 */
export function generateInStatement(
    data: string[],
    options?: {
        columnName?: string;
        useNotIn?: boolean;
        dataTypeMode?: DataTypeMode;
        formatOptions?: FormatOptions;
        /** Values are already SQL literals (from formatSqlLiteral) and must not be re-formatted. */
        preformatted?: boolean;
    }
): string {
    if (data.length === 0) {
        return '';
    }

    const {
        columnName = '',
        useNotIn = false,
        dataTypeMode = DataTypeMode.Auto,
        formatOptions: rawFormatOptions,
        preformatted = false
    } = options || {};
    const formatOptions = normalizeFormatOptions(rawFormatOptions);

    if (columnName.trim() !== '' && !isSafeSqlIdentifier(columnName)) {
        // Callers validate or quote names first; this guards against any path that forgets to.
        throw new Error(`Column name is not a valid SQL identifier: ${columnName}`);
    }

    const clauseType = useNotIn ? 'NOT IN' : 'IN';

    // Map values through formatValue with chosen data type mode
    const formattedData = preformatted ? data : data.map(item => formatValue(item, dataTypeMode));

    let valuesString: string;

    if (formatOptions.oneValuePerLine && data.length > 1) {
        const indent = ' '.repeat(formatOptions.indentSize);
        valuesString = '\n' + indent + formattedData.join(',\n' + indent) + '\n';
    } else if (!formatOptions.oneValuePerLine && formatOptions.maxValuesPerLine > 0 && data.length > formatOptions.maxValuesPerLine) {
        const chunks: string[][] = [];
        for (let i = 0; i < formattedData.length; i += formatOptions.maxValuesPerLine) {
            chunks.push(formattedData.slice(i, i + formatOptions.maxValuesPerLine));
        }

        const indent = ' '.repeat(formatOptions.indentSize);
        valuesString = '\n' + indent + chunks.map(chunk => chunk.join(', ')).join(',\n' + indent) + '\n';
    } else {
        valuesString = formattedData.join(', ');
    }

    const inStatement = columnName
        ? `${columnName.trim()} ${clauseType} (${valuesString})`
        : `${clauseType} (${valuesString})`;

    return inStatement;
}
