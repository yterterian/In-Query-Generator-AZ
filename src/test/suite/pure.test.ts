import * as assert from 'assert';
import {
    parseText,
    parseSqlInClauseLiterals,
    parseSqlInClauseValues,
    formatSqlLiteral,
    formatValue,
    generateInStatement,
    FormatOptions,
    DataTypeMode,
    isNullLikeValue,
    isSafeSqlIdentifier,
    normalizeFormatOptions,
    quoteSqlIdentifier,
    SqlClauseParseError,
    toSafeSqlIdentifier
} from '../../pure';

describe('Pure Function Unit Tests', () => {
    describe('parseText', () => {
        it('splits newline-separated values', () => {
            const input = 'value1\nvalue2\nvalue3';
            const result = parseText(input, false);
            assert.deepStrictEqual(result, ['value1', 'value2', 'value3']);
        });

        it('handles empty input gracefully', () => {
            const result = parseText('', false);
            assert.deepStrictEqual(result, []);
        });

        it('trims whitespace from values', () => {
            const input = '  value1  \n  value2  ';
            const result = parseText(input, false);
            assert.deepStrictEqual(result, ['value1', 'value2']);
        });

        it('splits on whitespace if config enabled', () => {
            const input = 'a  b\tc\nd';
            const result = parseText(input, true);
            assert.deepStrictEqual(result, ['a', 'b', 'c', 'd']);
        });
    });

    describe('formatValue', () => {
        it('detects null-like input consistently', () => {
            assert.strictEqual(isNullLikeValue(''), true);
            assert.strictEqual(isNullLikeValue('   '), true);
            assert.strictEqual(isNullLikeValue(' null '), true);
            assert.strictEqual(isNullLikeValue('value'), false);
        });

        it('formats null and NULL as NULL', () => {
            assert.strictEqual(formatValue('NULL', DataTypeMode.Auto), 'NULL');
            assert.strictEqual(formatValue('null', DataTypeMode.Auto), 'NULL');
        });

        it('formats numbers as numbers', () => {
            assert.strictEqual(formatValue('123', DataTypeMode.Auto), '123');
            assert.strictEqual(formatValue('-123.45', DataTypeMode.Auto), '-123.45');
        });

        it('formats dates and timestamps', () => {
            assert.strictEqual(formatValue('2023-01-01', DataTypeMode.Auto), "'2023-01-01'");
            assert.strictEqual(formatValue('2023-01-01 12:34:56', DataTypeMode.Auto), "'2023-01-01 12:34:56'");
        });

        it('formats GUIDs', () => {
            assert.strictEqual(formatValue('550e8400-e29b-41d4-a716-446655440000', DataTypeMode.Auto), "'550e8400-e29b-41d4-a716-446655440000'");
        });

        it('escapes single quotes in strings', () => {
            assert.strictEqual(formatValue("O'Reilly", DataTypeMode.Auto), "'O''Reilly'");
        });

        it('formats as string if not matching any type', () => {
            assert.strictEqual(formatValue('foo', DataTypeMode.Auto), "'foo'");
        });

        it('respects detectDataTypes config', () => {
            assert.strictEqual(formatValue('2023-01-01', DataTypeMode.ForceText), "'2023-01-01'");
        });
    });

    describe('generateInStatement', () => {
        const defaultFormatOptions: FormatOptions = {
            oneValuePerLine: false,
            maxValuesPerLine: 5,
            indentSize: 4
        };

        it('returns empty string for empty array', () => {
            assert.strictEqual(generateInStatement([], {}), '');
        });

        it('generates IN statement for values', () => {
            const input = ['value1', 'value2', 'NULL', '123'];
            const expected = "IN ('value1', 'value2', NULL, 123)";
            assert.strictEqual(generateInStatement(input, {
                useNotIn: false,
                dataTypeMode: DataTypeMode.Auto,
                formatOptions: defaultFormatOptions
            }), expected);
        });

        it('generates NOT IN statement if config enabled', () => {
            const input = ['a', 'b'];
            assert.strictEqual(generateInStatement(input, {
                useNotIn: true,
                dataTypeMode: DataTypeMode.Auto,
                formatOptions: defaultFormatOptions
            }), "NOT IN ('a', 'b')");
        });

        it('uses column name if provided', () => {
            const input = ['x', 'y'];
            assert.strictEqual(generateInStatement(input, {
                columnName: 'col',
                useNotIn: false,
                dataTypeMode: DataTypeMode.Auto,
                formatOptions: defaultFormatOptions
            }), "col IN ('x', 'y')");
        });

        it('formats one value per line if config enabled', () => {
            const input = ['a', 'b', 'c'];
            const formatOptions: FormatOptions = {
                oneValuePerLine: true,
                maxValuesPerLine: 5,
                indentSize: 2
            };
            const expected = "IN (\n  'a',\n  'b',\n  'c'\n)";
            assert.strictEqual(generateInStatement(input, {
                useNotIn: false,
                dataTypeMode: DataTypeMode.Auto,
                formatOptions
            }), expected);
        });

        it('formats with max values per line if config enabled', () => {
            const input = ['a', 'b', 'c', 'd'];
            const formatOptions: FormatOptions = {
                oneValuePerLine: false,
                maxValuesPerLine: 2,
                indentSize: 2
            };
            const expected = "IN (\n  'a', 'b',\n  'c', 'd'\n)";
            assert.strictEqual(generateInStatement(input, {
                useNotIn: false,
                dataTypeMode: DataTypeMode.Auto,
                formatOptions
            }), expected);
        });
    });

    // --- Additional Edge Case and Real-World Scenario Tests ---

    describe('parseText - edge cases', () => {
        it('removes IN(...) wrapper', () => {
            const input = "IN ('a','b','c')";
            assert.deepStrictEqual(parseText(input, false), ['a', 'b', 'c']);
        });

        it('removes NOT IN(...) wrapper', () => {
            const input = "NOT IN ('x','y')";
            assert.deepStrictEqual(parseText(input, false), ['x', 'y']);
        });

        it('parses column-qualified SQL IN clauses', () => {
            const input = "customer_id IN (123, 456, NULL)";
            assert.deepStrictEqual(parseText(input, false), ['123', '456', 'NULL']);
        });

        it('parses quoted SQL values with commas and escaped quotes', () => {
            const input = "name IN ('Smith, John', 'O''Reilly')";
            assert.deepStrictEqual(parseText(input, false), ['Smith, John', "O'Reilly"]);
        });

        it('parses bracketed and dotted column-qualified clauses with trailing semicolons', () => {
            const input = "[dbo].[Customer Name] IN ('Alice', 'Bob');";
            assert.deepStrictEqual(parseText(input, false), ['Alice', 'Bob']);
        });

        it('preserves blank positions for delimiter-separated values', () => {
            const input = 'a,,b';
            assert.deepStrictEqual(parseText(input, false), ['a', '', 'b']);
        });

        it('preserves blank positions for empty lines inside copied lists', () => {
            const input = 'a\n\nb';
            assert.deepStrictEqual(parseText(input, false), ['a', '', 'b']);
        });

        it('strips only boundary line breaks and keeps empty fields and interior lines', () => {
            const input = '\r\n\n\r\tA\r\n\r\nB,\n\r\n';
            assert.deepStrictEqual(parseText(input), ['', 'A', '', 'B', '']);
            assert.deepStrictEqual(parseText('\r\n \nA\n \r'), ['', 'A', '']);
            assert.deepStrictEqual(parseText('\r\n\n\r'), []);
        });

        it('preserves long runs of interior blank lines in a pasted list', () => {
            const count = 10000;
            const result = parseText('A' + '\n'.repeat(count) + 'B\r\n');
            assert.strictEqual(result.length, count + 1);
            assert.strictEqual(result[0], 'A');
            assert.ok(result.slice(1, -1).every(value => value === ''));
            assert.strictEqual(result[count], 'B');
        });

        it('preserves explicit empty string literals in SQL IN clauses', () => {
            const input = "name IN ('Alice', '', 'Bob')";
            assert.deepStrictEqual(parseText(input, false), ['Alice', '', 'Bob']);
        });

        it('fails fast for malformed quoted SQL IN clauses', () => {
            const input = "name IN ('Alice', 'Bob)";
            assert.throws(() => parseText(input, false), /Malformed SQL IN clause/);
        });

        it('handles tab-separated values', () => {
            const input = 'foo\tbar\tbaz';
            assert.deepStrictEqual(parseText(input, false), ['foo','bar','baz']);
        });

        it('handles CRLF and mixed newlines', () => {
            const input = 'a\r\nb\nc\rd';
            assert.deepStrictEqual(parseText(input, false), ['a','b','c','d']);
        });

        it('handles CSV-style input', () => {
            const input = '1,John,john@test.com\n2,Jane,jane@test.com';
            const result = parseText(input, false);
            assert.deepStrictEqual(result, ['1','John','john@test.com','2','Jane','jane@test.com']);
        });

        it('handles whitespace-only input', () => {
            assert.deepStrictEqual(parseText('   \n\t  ', false), []);
        });

        it('handles unicode characters', () => {
            const input = 'α\nβ\nγ';
            assert.deepStrictEqual(parseText(input, false), ['α','β','γ']);
        });

        it('handles very long input', () => {
            const input = Array(1000).fill('x').join('\n');
            const result = parseText(input, false);
            assert.strictEqual(result.length, 1000);
            assert.ok(result.every(v => v === 'x'));
        });
    });

    describe('parseSqlInClauseValues', () => {
        it('returns null for non-SQL input', () => {
            assert.strictEqual(parseSqlInClauseValues('alpha\nbeta'), null);
        });

        it('extracts values from SQL IN and NOT IN clauses', () => {
            assert.deepStrictEqual(
                parseSqlInClauseValues("customer_id NOT IN (123, 'Smith, John', NULL)"),
                ['123', 'Smith, John', 'NULL']
            );
        });
    });

    describe('formatValue - edge cases', () => {
        it('formats empty string as NULL', () => {
            assert.strictEqual(formatValue('', DataTypeMode.Auto), 'NULL');
        });

        it('formats whitespace-only as NULL', () => {
            assert.strictEqual(formatValue('   ', DataTypeMode.Auto), 'NULL');
        });

        it('formats null-like values with surrounding whitespace as NULL', () => {
            assert.strictEqual(formatValue('  null  ', DataTypeMode.Auto), 'NULL');
        });

        it('formats boolean-like strings as string', () => {
            assert.strictEqual(formatValue('DataTypeMode.Auto', DataTypeMode.Auto), "'DataTypeMode.Auto'");
            assert.strictEqual(formatValue('DataTypeMode.ForceText', DataTypeMode.Auto), "'DataTypeMode.ForceText'");
        });

        it('formats integer values with leading zeros as text in auto mode', () => {
            assert.strictEqual(formatValue('00123', DataTypeMode.Auto), "'00123'");
            assert.strictEqual(formatValue(' 00123 ', DataTypeMode.Auto), "'00123'");
        });

        it('trims accidental whitespace before numeric detection in auto mode', () => {
            assert.strictEqual(formatValue(' 123 ', DataTypeMode.Auto), '123');
        });

        it('recognises valid T-separated datetimes', () => {
            assert.strictEqual(formatValue('2024-01-15T08:30:45', DataTypeMode.Auto), "'2024-01-15T08:30:45'");
        });

        it('formats malformed date as string', () => {
            assert.strictEqual(formatValue('2023-13-01', DataTypeMode.Auto), "'2023-13-01'");
            assert.strictEqual(formatValue('2024-02-30', DataTypeMode.Auto), "'2024-02-30'");
            assert.strictEqual(formatValue('2024-01-15 25:00:00', DataTypeMode.Auto), "'2024-01-15 25:00:00'");
        });

        it('formats unicode', () => {
            assert.strictEqual(formatValue('你好', DataTypeMode.Auto), "'你好'");
        });

        it('formats large value', () => {
            const big = 'x'.repeat(1000);
            assert.strictEqual(formatValue(big, DataTypeMode.Auto), `'${big}'`);
        });
    });

    describe('generateInStatement - real-world and edge cases', () => {
        it('handles Excel copy-paste (tab-separated with headers)', () => {
            const input = ['ID\tName\tEmail', '1\tJohn\tjohn@test.com', '2\tJane\tjane@test.com'];
            const parsed = input.flatMap(line => parseText(line, false));
            const stmt = generateInStatement(parsed, {});
            assert.ok(stmt.includes("'John'"));
            assert.ok(stmt.includes("'jane@test.com'"));
        });

        it('handles SQL Server fixed-width result sets', () => {
            // Simulate fixed-width: "ID  Name     Email"
            const input = ['1   John     john@test.com', '2   Jane     jane@test.com'];
            const parsed = input.map(line => line.trim().split(/\s{2,}/)).flat();
            const stmt = generateInStatement(parsed, {});
            assert.ok(stmt.includes("'John'"));
            assert.ok(stmt.includes("'jane@test.com'"));
        });

        it('handles MySQL pipe-separated data', () => {
            const input = ['1|John|john@test.com', '2|Jane|jane@test.com'];
            const parsed = input.flatMap(line => line.split('|').map(s => s.trim()));
            const stmt = generateInStatement(parsed, {});
            assert.ok(stmt.includes("'John'"));
            assert.ok(stmt.includes("'jane@test.com'"));
        });

        it('handles large datasets under 30 seconds', function () {
            this.timeout(30000);
            const input = Array.from({length: 1000}, (_, i) => `value${i}`);
            const stmt = generateInStatement(input, {});
            assert.ok(stmt.startsWith('IN ('));
            assert.ok(stmt.includes('value999'));
        });

        it('escapes single quotes in IN statement', () => {
            const input = ["O'Reilly", "D'Angelo"];
            const stmt = generateInStatement(input, {});
            assert.ok(stmt.includes("O''Reilly"));
            assert.ok(stmt.includes("D''Angelo"));
        });

        it('handles mixed data types', () => {
            const input = ['123', '2024-01-15', 'NULL', 'foo', '550e8400-e29b-41d4-a716-446655440000'];
            const stmt = generateInStatement(input, {});
            assert.ok(stmt.includes('123'));
            assert.ok(stmt.includes("'2024-01-15'"));
            assert.ok(stmt.includes('NULL'));
            assert.ok(stmt.includes("'foo'"));
            assert.ok(stmt.includes("'550e8400-e29b-41d4-a716-446655440000'"));
        });
    });

    // --- Additional edge cases for pure functions ---
    describe('parseText - more edge cases', () => {
        it('handles SQL injection attempts', () => {
            const input = "'; DROP TABLE users; --";
            const result = parseText(input, false);
            assert.deepStrictEqual(result, ["'; DROP TABLE users; --"]);
        });

        it('handles extremely long strings', () => {
            const longString = 'x'.repeat(100000);
            const result = parseText(longString, false);
            assert.deepStrictEqual(result, [longString]);
        });

        it('preserves blank positions across mixed separators', () => {
            const input = 'a\nb\tc\rd\n\re';
            const result = parseText(input, false);
            assert.deepStrictEqual(result, ['a', 'b', 'c', 'd', '', 'e']);
        });
    });

    // --- NEW: Data Type Mode Override Tests ---
    describe('formatValue - data type override', () => {
        it('forces text mode: quotes numbers', () => {
            assert.strictEqual(formatValue('123', DataTypeMode.ForceText), "'123'");
        });

        it('forces text mode: quotes dates', () => {
            assert.strictEqual(formatValue('2024-01-01', DataTypeMode.ForceText), "'2024-01-01'");
        });

        it('forces number mode: unquotes valid numbers', () => {
            assert.strictEqual(formatValue('123', DataTypeMode.ForceNumber), '123');
        });

        it('forces number mode: falls back to quoting text', () => {
            assert.strictEqual(formatValue('abc', DataTypeMode.ForceNumber), "'abc'");
        });

        it('respects NULL in text mode', () => {
            assert.strictEqual(formatValue('NULL', DataTypeMode.ForceText), 'NULL');
        });

        it('respects NULL in number mode', () => {
            assert.strictEqual(formatValue('null', DataTypeMode.ForceNumber), 'NULL');
        });

        it('auto mode behaves as before', () => {
            assert.strictEqual(formatValue('123', DataTypeMode.Auto), '123');
            assert.strictEqual(formatValue('abc', DataTypeMode.Auto), "'abc'");
        });

        it('force number mode preserves explicit numeric override for leading-zero integers', () => {
            assert.strictEqual(formatValue('00123', DataTypeMode.ForceNumber), '00123');
        });
    });

    describe('generateInStatement - data type override', () => {
        const formatOptions: FormatOptions = {
            oneValuePerLine: false,
            maxValuesPerLine: 5,
            indentSize: 4
        };

        it('generates IN statement with text override', () => {
            const input = ['123', '456'];
            const result = generateInStatement(input, {
                dataTypeMode: DataTypeMode.ForceText,
                formatOptions
            });
            assert.strictEqual(result, "IN ('123', '456')");
        });

        it('generates IN statement with number override', () => {
            const input = ['123', 'abc'];
            const result = generateInStatement(input, {
                dataTypeMode: DataTypeMode.ForceNumber,
                formatOptions
            });
            assert.strictEqual(result, "IN (123, 'abc')");
        });

        it('generates IN statement with auto override (default)', () => {
            const input = ['123', '2023-01-01', 'abc'];
            const result = generateInStatement(input, {
                dataTypeMode: DataTypeMode.Auto,
                formatOptions
            });
            assert.strictEqual(result, "IN (123, '2023-01-01', 'abc')");
        });
    });

    describe('SQL literal preservation (regenerating existing clauses)', () => {
        it('keeps quoted numbers, quoted NULL, empty strings and padded strings as text', () => {
            const literals = parseSqlInClauseLiterals("IN ('123', 'NULL', '', ' ABC ', NULL, 42, 'O''Reilly')");
            assert.ok(literals);
            const formatted = literals.map(literal => formatSqlLiteral(literal));
            assert.deepStrictEqual(formatted, ["'123'", "'NULL'", "''", "' ABC '", 'NULL', '42', "'O''Reilly'"]);
            assert.strictEqual(
                generateInStatement(formatted, {
                    preformatted: true,
                    formatOptions: { oneValuePerLine: false, maxValuesPerLine: 0, indentSize: 4 }
                }),
                "IN ('123', 'NULL', '', ' ABC ', NULL, 42, 'O''Reilly')"
            );
        });

        it('only unquoted NULL is NULL-like, so NOT IN safety keeps quoted text', () => {
            const literals = parseSqlInClauseLiterals("NOT IN ('NULL', '', NULL)");
            assert.ok(literals);
            const formatted = literals.map(literal => formatSqlLiteral(literal));
            assert.deepStrictEqual(formatted.map(isNullLikeValue), [false, false, true]);
        });

        it('honours explicit Force Text / Force Number overrides', () => {
            const literals = parseSqlInClauseLiterals("IN ('123', 456, NULL, 'abc')");
            assert.ok(literals);
            assert.deepStrictEqual(
                literals.map(literal => formatSqlLiteral(literal, DataTypeMode.ForceText)),
                ["'123'", "'456'", 'NULL', "'abc'"]
            );
            assert.deepStrictEqual(
                literals.map(literal => formatSqlLiteral(literal, DataTypeMode.ForceNumber)),
                ['123', '456', 'NULL', "'abc'"]
            );
        });

        it('returns null for non-SQL text, an empty list for IN (), and rejects empty items', () => {
            assert.strictEqual(parseSqlInClauseLiterals('alpha\nbeta'), null);
            assert.deepStrictEqual(parseSqlInClauseLiterals('IN ()'), []);
            assert.throws(() => parseSqlInClauseLiterals('IN (1,,2)'), /Malformed SQL IN clause/);
        });

        it('parses a multi-line clause previously generated by the extension', () => {
            const generated = generateInStatement(['1', '2', 'x'], {
                columnName: 'id',
                formatOptions: { oneValuePerLine: true, maxValuesPerLine: 5, indentSize: 4 }
            });
            assert.deepStrictEqual(parseSqlInClauseLiterals(generated), [
                { value: '1', quoted: false },
                { value: '2', quoted: false },
                { value: 'x', quoted: true }
            ]);
        });
    });

    describe('quote-aware list splitting', () => {
        it('keeps a CSV-quoted value with a comma together in a mixed list', () => {
            assert.deepStrictEqual(parseText('"Smith, Jane"\nBob'), ['Smith, Jane', 'Bob']);
        });

        it('unescapes doubled quotes and leaves mid-value quotes alone', () => {
            assert.deepStrictEqual(parseText('"say ""hi""",5" screen'), ['say "hi"', '5" screen']);
        });

        it('falls back to plain splitting for an unbalanced quote', () => {
            assert.deepStrictEqual(parseText('"open, b'), ['"open', 'b']);
        });
    });

    describe('isSafeSqlIdentifier', () => {
        it('accepts plain, qualified and quoted identifiers', () => {
            for (const name of ['customer_id', 'dbo.Customer.CustomerID', '[Product Name]', '"Product Name"', '`Product Name`', 't.[Order Id]']) {
                assert.strictEqual(isSafeSqlIdentifier(name), true, name);
            }
        });

        it('rejects names that need quoting or contain SQL syntax', () => {
            for (const name of ['Product Name', '1st_col', "x) OR 1=1 --", 'a;b']) {
                assert.strictEqual(isSafeSqlIdentifier(name), false, name);
            }
        });
    });

    describe('normalizeFormatOptions', () => {
        it('clamps out-of-range and non-integer values instead of throwing', () => {
            assert.deepStrictEqual(
                normalizeFormatOptions({ oneValuePerLine: false, maxValuesPerLine: 1e9, indentSize: -3 }),
                { oneValuePerLine: false, maxValuesPerLine: 1000, indentSize: 0 }
            );
            assert.deepStrictEqual(
                normalizeFormatOptions({ maxValuesPerLine: 2.7, indentSize: Number.NaN }),
                { oneValuePerLine: false, maxValuesPerLine: 2, indentSize: 4 }
            );
            assert.deepStrictEqual(normalizeFormatOptions(undefined), { oneValuePerLine: false, maxValuesPerLine: 5, indentSize: 4 });
        });

        it('generateInStatement survives a negative indent from settings', () => {
            const result = generateInStatement(['1', '2'], {
                formatOptions: { oneValuePerLine: true, maxValuesPerLine: 5, indentSize: -1 }
            });
            assert.strictEqual(result, 'IN (\n1,\n2\n)');
        });
    });

    describe('strict SQL IN clause parsing', () => {
        function expectUnsupported(text: string, reason: RegExp): void {
            assert.throws(
                () => parseSqlInClauseLiterals(text),
                (error: unknown) => error instanceof SqlClauseParseError && error.kind === 'unsupported' && reason.test(error.message)
            );
            // The explode path uses the same parser.
            assert.throws(() => parseSqlInClauseValues(text), SqlClauseParseError);
        }

        it('rejects compound predicates instead of reading them as one list', () => {
            expectUnsupported('IN (1,2) OR id IN (3,4)', /single IN/);
            expectUnsupported("status IN ('a') AND region = 'WA'", /single IN/);
            expectUnsupported('IN (1, 2) -- trailing comment', /single IN/);
        });

        it('rejects unquoted identifiers, expressions, functions and subqueries', () => {
            expectUnsupported('IN (abc, 2)', /abc is not a quoted string, number or NULL/);
            expectUnsupported('IN (1 + 1)', /not a quoted string, number or NULL/);
            expectUnsupported('IN (GETDATE())', /nested parentheses/);
            expectUnsupported('IN (SELECT id FROM t)', /not a quoted string, number or NULL/);
            expectUnsupported("IN (N'abc')", /not a quoted string, number or NULL/);
            expectUnsupported("IN ('a' 'b')", /not a quoted string, number or NULL/);
        });

        it('reports malformed clauses with a specific reason', () => {
            assert.throws(() => parseSqlInClauseLiterals("IN ('open"), /Malformed SQL IN clause: a quoted value is not closed/);
            assert.throws(() => parseSqlInClauseLiterals('IN (1, 2'), /Malformed SQL IN clause: the closing parenthesis is missing/);
            assert.throws(() => parseSqlInClauseLiterals('IN (1,,2)'), /Malformed SQL IN clause: the list contains an empty item/);
        });

        it('accepts supported literals, a trailing semicolon and a qualified or quoted column prefix', () => {
            assert.deepStrictEqual(
                parseSqlInClauseLiterals("dbo.[Order Lines].\"Line Id\" NOT IN (-1, 2.5, 1e3, .5, 'it''s', 'a)b', NULL);"),
                [
                    { value: '-1', quoted: false },
                    { value: '2.5', quoted: false },
                    { value: '1e3', quoted: false },
                    { value: '.5', quoted: false },
                    { value: "it's", quoted: true },
                    { value: 'a)b', quoted: true },
                    { value: 'NULL', quoted: false }
                ]
            );
        });

        it('handles long whitespace runs after the clause in linear time', () => {
            const padding = ' '.repeat(200000);
            const started = Date.now();
            assert.throws(() => parseSqlInClauseLiterals(`IN (1)${padding}x`), /single IN/);
            assert.deepStrictEqual(parseSqlInClauseLiterals(`IN (1)${padding};${padding}`), [{ value: '1', quoted: false }]);
            assert.ok(Date.now() - started < 1000, 'parsing should not backtrack on whitespace');
        });

        it('treats text that does not start like an IN clause as a plain list', () => {
            assert.strictEqual(parseSqlInClauseLiterals('WHERE id IN (1, 2)'), null);
            assert.deepStrictEqual(parseText('alpha, beta'), ['alpha', 'beta']);
        });
    });

    describe('column identifiers', () => {
        it('accepts escaped delimiters inside quoted identifiers', () => {
            for (const name of ['"Say ""hi"""', '[A]]B]', '`a``b`', '#temp.col', '@tableVar.col']) {
                assert.strictEqual(isSafeSqlIdentifier(name), true, name);
            }
        });

        it('quotes names for each dialect style, escaping the closing delimiter', () => {
            assert.strictEqual(quoteSqlIdentifier('Product Name'), '"Product Name"');
            assert.strictEqual(quoteSqlIdentifier('Product "Main" Name'), '"Product ""Main"" Name"');
            assert.strictEqual(quoteSqlIdentifier('Odd]Name', 'bracket'), '[Odd]]Name]');
            assert.strictEqual(quoteSqlIdentifier('back`tick', 'backtick'), '`back``tick`');
        });

        it('toSafeSqlIdentifier leaves valid names alone and quotes the rest so they validate', () => {
            assert.strictEqual(toSafeSqlIdentifier('dbo.Customer.CustomerID'), 'dbo.Customer.CustomerID');
            assert.strictEqual(toSafeSqlIdentifier('  customer_id  '), 'customer_id');
            assert.strictEqual(toSafeSqlIdentifier(''), '');
            for (const raw of ['Product Name', "x) OR 1=1 --", 'Odd]Name', 'a"b']) {
                for (const style of ['double', 'bracket', 'backtick'] as const) {
                    assert.strictEqual(isSafeSqlIdentifier(toSafeSqlIdentifier(raw, style)), true, `${raw} / ${style}`);
                }
            }
        });

        it('generateInStatement refuses an unvalidated column name', () => {
            assert.throws(() => generateInStatement(['1'], { columnName: 'Product Name' }), /not a valid SQL identifier/);
            assert.strictEqual(generateInStatement(['1'], { columnName: '"Product Name"' }), '"Product Name" IN (1)');
        });
    });
});
