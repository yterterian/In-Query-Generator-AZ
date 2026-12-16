import * as assert from 'assert';
import {
    ColumnPromptItem,
    detectTableData,
    FIRST_ROW_IS_DATA_LABEL,
    FIRST_ROW_IS_HEADER_LABEL,
    prepareClipboardValuesForColumnPaste,
    prepareClipboardValuesForDirectPaste
} from '../../inputPreparation';
import { parseText } from '../../pure';

describe('Input Preparation Tests', () => {
    it('detectTableData preserves single-column comma values as non-header data', () => {
        const result = detectTableData('"Smith, John"\n"Doe, Jane"');

        assert.strictEqual(result.hasHeaders, false);
        assert.deepStrictEqual(result.data, [['Smith, John'], ['Doe, Jane']]);
    });

    it('detectTableData preserves inconsistent comma-rich rows verbatim when table parsing is ambiguous', () => {
        const result = detectTableData(
            'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02\n'
            + 'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02\n'
            + 'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05,Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03,Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01\n'
            + 'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04,Mobile plant and equipment - Loss of control over mobile plant - MPE-02'
        );

        assert.strictEqual(result.hasHeaders, false);
        assert.deepStrictEqual(result.data, [
            [
                'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03',
                'Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02'
            ],
            [
                'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03',
                'Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02'
            ],
            [
                'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05',
                'Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03',
                'Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01'
            ],
            [
                'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04',
                'Mobile plant and equipment - Loss of control over mobile plant - MPE-02'
            ]
        ]);
    });

    it('detectTableData treats wildly inconsistent comma rows as whole-line single-column data', () => {
        const result = detectTableData('a,b\nc,d,e,f,g\nh,i,j,k,l,m,n,o,p');

        assert.strictEqual(result.hasHeaders, false);
        assert.deepStrictEqual(result.data, [['a,b'], ['c,d,e,f,g'], ['h,i,j,k,l,m,n,o,p']]);
    });

    it('prepareClipboardValuesForDirectPaste selects a column from no-header tabular data', async () => {
        const result = await prepareClipboardValuesForDirectPaste(
            '1\tJohn\n2\tJane',
            () => {
                throw new Error('parseValues should not be used for detected tabular data.');
            },
            async items => items.find(item => item.label === 'Column 2')
        );

        assert.deepStrictEqual(result, {
            values: ['John', 'Jane'],
            suggestedColumnName: '',
            source: 'selected_column'
        });
    });

    it('prepareClipboardValuesForDirectPaste can flatten all values from no-header multi-column data', async () => {
        const result = await prepareClipboardValuesForDirectPaste(
            'A1,B1\nA2,B2',
            () => {
                throw new Error('parseValues should not be used for detected tabular data.');
            },
            async items => items.find(item => item.label === 'All values (flatten every field into the list)')
        );

        assert.deepStrictEqual(result, {
            values: ['A1', 'B1', 'A2', 'B2'],
            suggestedColumnName: '',
            source: 'flattened_values'
        });
    });

    it('prepareClipboardValuesForDirectPaste can treat each headerless line as one value and exposes counts in picker items', async () => {
        const clipboardText = '  Buildings and temporary structures - Contact with embedded or installed services - BT-04,Ground disturbance - GRD-05  \n'
            + 'Buildings and temporary structures - Failure of a permanent structure or fitting - BT-02,Working at height - WAH-02';
        let capturedItems: Array<{ label: string; description: string; detail?: string }> = [];

        const result = await prepareClipboardValuesForDirectPaste(
            clipboardText,
            () => {
                throw new Error('parseValues should not be used for detected tabular data.');
            },
            async items => {
                capturedItems = items.map(item => ({
                    label: item.label,
                    description: item.description,
                    detail: item.detail
                }));
                return items.find(item => item.label === 'Each line as one value');
            }
        );

        assert.deepStrictEqual(capturedItems.slice(0, 4), [
            { label: 'Column 1', description: '2 values', detail: undefined },
            { label: 'Column 2', description: '2 values', detail: undefined },
            {
                label: 'Each line as one value',
                description: '2 values',
                detail: 'Ignore commas and keep each original clipboard line as a single value.'
            },
            {
                label: 'All values (flatten every field into the list)',
                description: '4 values',
                detail: 'Flatten every parsed field into the list.'
            }
        ]);
        assert.strictEqual(capturedItems.length, 5);
        assert.strictEqual(capturedItems[4].label, FIRST_ROW_IS_DATA_LABEL);

        assert.deepStrictEqual(result, {
            values: [
                'Buildings and temporary structures - Contact with embedded or installed services - BT-04,Ground disturbance - GRD-05',
                'Buildings and temporary structures - Failure of a permanent structure or fitting - BT-02,Working at height - WAH-02'
            ],
            suggestedColumnName: '',
            source: 'selected_lines'
        });
    });

    it('prepareClipboardValuesForDirectPaste falls back to parseValues for plain text input', async () => {
        let parseCallCount = 0;
        const result = await prepareClipboardValuesForDirectPaste(
            'alpha\nbeta',
            text => {
                parseCallCount++;
                assert.strictEqual(text, 'alpha\nbeta');
                return ['alpha', 'beta'];
            },
            async () => {
                throw new Error('promptForColumn should not be called for plain text input.');
            }
        );

        assert.strictEqual(parseCallCount, 1);
        assert.deepStrictEqual(result, {
            values: ['alpha', 'beta'],
            suggestedColumnName: '',
            source: 'parsed_text'
        });
    });

    it('prepareClipboardValuesForDirectPaste can flatten inconsistent comma-rich rows when table parsing is ambiguous', async () => {
        const result = await prepareClipboardValuesForDirectPaste(
            'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02\n'
            + 'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02\n'
            + 'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05,Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03,Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01\n'
            + 'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04,Mobile plant and equipment - Loss of control over mobile plant - MPE-02',
            () => {
                throw new Error('parseValues should not be used for detected tabular data.');
            },
            async items => items.find(item => item.label === 'All values (flatten every field into the list)')
        );

        assert.deepStrictEqual(result, {
            values: [
                'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03',
                'Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02',
                'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03',
                'Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02',
                'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05',
                'Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03',
                'Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01',
                'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04',
                'Mobile plant and equipment - Loss of control over mobile plant - MPE-02'
            ],
            suggestedColumnName: '',
            source: 'flattened_values'
        });
    });

    it('prepareClipboardValuesForColumnPaste carries inferred single-column headers through', async () => {
        const result = await prepareClipboardValuesForColumnPaste(
            '"Product Name"\n"iPhone 13, 128GB"\n"Samsung Galaxy, S22"',
            async () => {
                throw new Error('promptForColumn should not be called for single-column data.');
            }
        );

        assert.deepStrictEqual(result, {
            values: ['iPhone 13, 128GB', 'Samsung Galaxy, S22'],
            suggestedColumnName: 'Product Name',
            source: 'detected_single_column',
            skippedHeader: 'Product Name'
        });
    });

    it('prepareClipboardValuesForColumnPaste does not offer line or flatten modes when headers are present', async () => {
        let capturedItems: Array<{ label: string; description: string }> = [];

        const result = await prepareClipboardValuesForColumnPaste(
            'product_id,product_name\n1,Electrical\n2,Mechanical',
            async items => {
                capturedItems = items.map(item => ({
                    label: item.label,
                    description: item.description
                }));
                return items[0];
            }
        );

        assert.deepStrictEqual(capturedItems, [
            { label: 'product_id', description: '2 values' },
            { label: 'product_name', description: '2 values' },
            { label: FIRST_ROW_IS_HEADER_LABEL, description: 'Select to include the first row as data' }
        ]);
        assert.deepStrictEqual(result, {
            values: ['1', '2'],
            suggestedColumnName: 'product_id',
            source: 'selected_column'
        });
    });

    it('prepareClipboardValuesForColumnPaste treats the first row of plain text as the header', async () => {
        const result = await prepareClipboardValuesForColumnPaste(
            'alpha\nbeta',
            async () => {
                throw new Error('promptForColumn should not be called for single-column text.');
            }
        );

        assert.deepStrictEqual(result, {
            values: ['beta'],
            suggestedColumnName: 'alpha',
            source: 'detected_single_column',
            skippedHeader: 'alpha'
        });
    });

    it('prepareClipboardValuesForColumnPaste keeps every line when the first row is overridden as data', async () => {
        const result = await prepareClipboardValuesForColumnPaste(
            'alpha\nbeta',
            async () => {
                throw new Error('promptForColumn should not be called for single-column text.');
            },
            { firstRowIsHeader: false }
        );

        assert.deepStrictEqual(result, {
            values: ['alpha', 'beta'],
            suggestedColumnName: '',
            source: 'raw_lines'
        });
    });

    describe('first-row header policy', () => {
        const noPrompt = async (): Promise<ColumnPromptItem | undefined> => {
            throw new Error('promptForColumn should not be called for single-column data.');
        };

        async function directPaste(text: string, firstRowIsHeader?: boolean) {
            return prepareClipboardValuesForDirectPaste(text, value => parseText(value), noPrompt, { firstRowIsHeader });
        }

        it('direct paste keeps A123 above numeric values (never guessed to be a header)', async () => {
            const result = await directPaste('A123\n456\n789');
            assert.deepStrictEqual(result?.values, ['A123', '456', '789']);
            assert.strictEqual(result?.skippedHeader, undefined);
        });

        it('direct paste keeps ID, WA, OR (a common header label is still data by default)', async () => {
            const result = await directPaste('ID\nWA\nOR');
            assert.deepStrictEqual(result?.values, ['ID', 'WA', 'OR']);
            assert.strictEqual(result?.skippedHeader, undefined);
        });

        it('OrderNumber, 123, 456 is kept by direct paste and treated as a header by column paste', async () => {
            const direct = await directPaste('OrderNumber\n123\n456');
            assert.deepStrictEqual(direct?.values, ['OrderNumber', '123', '456']);

            const column = await prepareClipboardValuesForColumnPaste('OrderNumber\n123\n456', noPrompt);
            assert.deepStrictEqual(column, {
                values: ['123', '456'],
                suggestedColumnName: 'OrderNumber',
                source: 'detected_single_column',
                skippedHeader: 'OrderNumber'
            });
        });

        it('SKU, ABC123, DEF456 is handled as a header by header-based operations', async () => {
            const column = await prepareClipboardValuesForColumnPaste('SKU\nABC123\nDEF456', noPrompt);
            assert.deepStrictEqual(column?.values, ['ABC123', 'DEF456']);
            assert.strictEqual(column?.suggestedColumnName, 'SKU');

            // Paste Special "First row: header" on a direct paste.
            const directWithHeader = await directPaste('SKU\nABC123\nDEF456', true);
            assert.deepStrictEqual(directWithHeader?.values, ['ABC123', 'DEF456']);
            assert.strictEqual(directWithHeader?.skippedHeader, 'SKU');
            assert.strictEqual(directWithHeader?.suggestedColumnName, '');

            // Default direct paste keeps SKU as a value.
            const direct = await directPaste('SKU\nABC123\nDEF456');
            assert.deepStrictEqual(direct?.values, ['SKU', 'ABC123', 'DEF456']);
        });

        it('direct paste treats the first row of headered multi-column data as data until toggled, and the hint says it looks like a header', async () => {
            const prompts: ColumnPromptItem[][] = [];
            const result = await prepareClipboardValuesForDirectPaste(
                'customer_id\tname\n1\tAnn\n2\tBob',
                () => {
                    throw new Error('parseValues should not be used for tabular data.');
                },
                async items => {
                    prompts.push(items);
                    return items.find(item => item.label === 'Column 1');
                }
            );

            assert.strictEqual(prompts.length, 1);
            assert.deepStrictEqual(prompts[0].slice(0, 2).map(item => [item.label, item.description]), [
                ['Column 1', '3 values'],
                ['Column 2', '3 values']
            ]);
            const toggle = prompts[0][prompts[0].length - 1];
            assert.strictEqual(toggle.label, FIRST_ROW_IS_DATA_LABEL);
            assert.ok(toggle.description.includes('looks like a header'));
            assert.deepStrictEqual(result?.values, ['customer_id', '1', '2']);
        });

        it('the column picker toggle switches to header mode and updates labels and counts', async () => {
            const prompts: ColumnPromptItem[][] = [];
            const result = await prepareClipboardValuesForDirectPaste(
                'customer_id\tname\n1\tAnn\n2\tBob',
                () => [],
                async items => {
                    prompts.push(items);
                    return prompts.length === 1
                        ? items.find(item => item.label === FIRST_ROW_IS_DATA_LABEL)
                        : items.find(item => item.label === 'name');
                }
            );

            assert.strictEqual(prompts.length, 2);
            assert.deepStrictEqual(prompts[1].map(item => [item.label, item.description]), [
                ['customer_id', '2 values'],
                ['name', '2 values'],
                [FIRST_ROW_IS_HEADER_LABEL, 'Select to include the first row as data']
            ]);
            assert.deepStrictEqual(result, {
                values: ['Ann', 'Bob'],
                suggestedColumnName: '',
                source: 'selected_column'
            });
        });

        it('column paste on headerless multi-column data can be toggled to treat the first row as data', async () => {
            let promptCount = 0;
            const result = await prepareClipboardValuesForColumnPaste(
                '1\tAnn\n2\tBob',
                async items => {
                    promptCount++;
                    return promptCount === 1
                        ? items.find(item => item.label === FIRST_ROW_IS_HEADER_LABEL)
                        : items.find(item => item.label === 'Column 2');
                }
            );

            assert.strictEqual(promptCount, 2);
            assert.deepStrictEqual(result, {
                values: ['Ann', 'Bob'],
                suggestedColumnName: '',
                source: 'selected_column'
            });
        });

        it('column paste on headered multi-column data excludes the header by default', async () => {
            const result = await prepareClipboardValuesForColumnPaste(
                'customer_id\tname\n1\tAnn\n2\tBob',
                async items => items.find(item => item.label === 'name')
            );

            assert.deepStrictEqual(result, {
                values: ['Ann', 'Bob'],
                suggestedColumnName: 'name',
                source: 'selected_column'
            });
        });

        it('cancelling the column picker returns undefined, including after toggling the header', async () => {
            let promptCount = 0;
            const direct = await prepareClipboardValuesForDirectPaste(
                'a\tb\n1\t2',
                () => [],
                async items => {
                    promptCount++;
                    return promptCount === 1 ? items.find(item => item.selection.kind === 'toggle_header') : undefined;
                }
            );
            const column = await prepareClipboardValuesForColumnPaste('a\tb\n1\t2', async () => undefined);

            assert.strictEqual(direct, undefined);
            assert.strictEqual(column, undefined);
        });

        it('an SQL IN clause is parsed as typed literals before any table or header detection', async () => {
            const result = await prepareClipboardValuesForColumnPaste(
                "id IN (\n    '123',\n    'NULL',\n    '',\n    ' ABC ',\n    NULL,\n    42\n)",
                noPrompt
            );

            assert.strictEqual(result?.source, 'sql_clause');
            assert.deepStrictEqual(result?.sqlLiterals, [
                { value: '123', quoted: true },
                { value: 'NULL', quoted: true },
                { value: '', quoted: true },
                { value: ' ABC ', quoted: true },
                { value: 'NULL', quoted: false },
                { value: '42', quoted: false }
            ]);
        });
    });
});
