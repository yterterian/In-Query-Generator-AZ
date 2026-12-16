import * as vscode from 'vscode';
import { showWarning } from './commandWarnings';
import {
    generateInStatement as pureGenerateInStatement,
    formatValue as pureFormatValue,
    formatSqlLiteral,
    FormatOptions,
    DataTypeMode,
    isNullLikeValue,
    isSafeSqlIdentifier,
    normalizeFormatOptions,
    SqlLiteral,
    toSafeSqlIdentifier
} from './pure';

export interface PreparedStatementValues {
    values: string[];
    removed: number;
    useDistinct: boolean;
}

export interface ClauseNullSafetyResult {
    values: string[];
    nullLikeCount: number;
    removedNullsFromNotIn: boolean;
}

function deduplicateValues(
    values: string[],
    caseSensitive: boolean,
    trimWhitespace: boolean
): { unique: string[], removed: number } {
    const seen = new Set<string>();
    const result: string[] = [];

    for (const val of values) {
        let norm = trimWhitespace ? val.trim() : val;
        if (!caseSensitive) {
            norm = norm.toLowerCase();
        }

        if (!seen.has(norm)) {
            seen.add(norm);
            result.push(val);
        }
    }

    return { unique: result, removed: values.length - result.length };
}

function getFormatOptions(config: vscode.WorkspaceConfiguration): FormatOptions {
    return normalizeFormatOptions(config.get<Partial<FormatOptions>>('formatOptions'));
}

export function getDataTypeModeFromConfig(config: vscode.WorkspaceConfiguration): DataTypeMode {
    const detectDataTypes = config.get<boolean>('detectDataTypes', true);
    return detectDataTypes ? DataTypeMode.Auto : DataTypeMode.ForceText;
}

export function prepareValuesForStatement(
    values: string[],
    distinctOverride?: boolean
): PreparedStatementValues {
    const config = vscode.workspace.getConfiguration('inQueryGenerator');
    const useDistinct = typeof distinctOverride === 'boolean'
        ? distinctOverride
        : config.get<boolean>('distinctValues', true);

    if (!useDistinct) {
        return {
            values,
            removed: 0,
            useDistinct: false
        };
    }

    const caseSensitive = config.get<boolean>('distinctCaseSensitive', true);
    const trimWhitespace = config.get<boolean>('distinctTrimWhitespace', true);
    const deduplicated = deduplicateValues(values, caseSensitive, trimWhitespace);

    return {
        values: deduplicated.unique,
        removed: deduplicated.removed,
        useDistinct: true
    };
}

export function applyClauseNullSafety(
    values: string[],
    useNotIn: boolean
): ClauseNullSafetyResult {
    const nullLikeCount = values.filter(isNullLikeValue).length;

    if (nullLikeCount === 0) {
        return {
            values,
            nullLikeCount,
            removedNullsFromNotIn: false
        };
    }

    if (!useNotIn) {
        return {
            values,
            nullLikeCount,
            removedNullsFromNotIn: false
        };
    }

    return {
        values: values.filter(value => !isNullLikeValue(value)),
        nullLikeCount,
        removedNullsFromNotIn: true
    };
}

/**
 * Converts literals parsed from an existing SQL clause into formatted SQL literals. An explicit
 * Force Text / Force Number override is honoured; otherwise each literal keeps its original type
 * (the detectDataTypes setting does not apply, because the types are already known).
 */
export function formatSqlLiteralsForStatement(
    literals: SqlLiteral[],
    dataTypeModeOverride?: DataTypeMode
): string[] {
    return literals.map(literal => formatSqlLiteral(literal, dataTypeModeOverride ?? DataTypeMode.Auto));
}

/**
 * The column name to use: an explicit one (already validated by the caller), else the configured
 * defaultColumnName if it is a valid SQL identifier. An invalid default is skipped with a warning rather
 * than inserted verbatim, because settings can come from a workspace and are not reviewed per paste.
 */
export function resolveColumnName(explicitColumnName: string | undefined, config: vscode.WorkspaceConfiguration): string {
    const explicit = explicitColumnName?.trim() ?? '';
    if (explicit !== '') {
        return explicit;
    }

    const configured = (config.get<string>('defaultColumnName', '') ?? '').trim();
    if (configured === '' || isSafeSqlIdentifier(configured)) {
        return configured;
    }

    showWarning(
        `The inQueryGenerator.defaultColumnName setting "${configured}" is not a valid SQL identifier, so it was not used. `
        + `Quote it in your settings, for example ${toSafeSqlIdentifier(configured)}.`
    );
    return '';
}

export function generateStatementWithMode(
    data: string[],
    columnName: string | undefined,
    forceNotIn: boolean,
    dataTypeModeOverride?: DataTypeMode,
    preformatted: boolean = false
): string {
    const config = vscode.workspace.getConfiguration('inQueryGenerator');
    const dataTypeMode = dataTypeModeOverride ?? getDataTypeModeFromConfig(config);

    return pureGenerateInStatement(data, {
        columnName: resolveColumnName(columnName, config),
        useNotIn: forceNotIn,
        dataTypeMode,
        formatOptions: getFormatOptions(config),
        preformatted
    });
}

export function generateStatement(
    data: string[],
    columnName?: string,
    forceNotIn?: boolean,
    preformatted: boolean = false
): string {
    const config = vscode.workspace.getConfiguration('inQueryGenerator');
    let useNotIn = config.get<boolean>('useNotIn', false);

    if (typeof forceNotIn === 'boolean') {
        useNotIn = forceNotIn;
    }

    return pureGenerateInStatement(data, {
        columnName: resolveColumnName(columnName, config),
        useNotIn,
        dataTypeMode: getDataTypeModeFromConfig(config),
        formatOptions: getFormatOptions(config),
        preformatted
    });
}

export function formatValueWithConfig(item: string): string {
    const config = vscode.workspace.getConfiguration('inQueryGenerator');
    return pureFormatValue(item, getDataTypeModeFromConfig(config));
}
