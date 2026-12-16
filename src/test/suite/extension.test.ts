import * as assert from 'assert';
import * as vscode from 'vscode';

describe('Extension Host Tests', () => {
    const extensionId = 'YakovT.sql-in-query-statement-generator';
    const configSection = 'inQueryGenerator';

    async function activateExtension() {
        const extension = vscode.extensions.getExtension(extensionId);
        assert.ok(extension, `Extension ${extensionId} should be installed in the test host.`);
        await extension.activate();
        return extension;
    }

    async function openEditor(content: string = ''): Promise<vscode.TextEditor> {
        const document = await vscode.workspace.openTextDocument({ content });
        const editor = await vscode.window.showTextDocument(document);
        editor.selection = new vscode.Selection(0, 0, 0, 0);
        return editor;
    }

    async function waitForDocumentText(document: vscode.TextDocument, expectedText: string): Promise<void> {
        const timeoutAt = Date.now() + 5000;

        while (Date.now() < timeoutAt) {
            if (document.getText() === expectedText) {
                return;
            }

            await new Promise(resolve => setTimeout(resolve, 50));
        }

        assert.strictEqual(document.getText(), expectedText);
    }

    async function withConfigOverrides(
        overrides: Record<string, unknown>,
        run: () => Promise<void>
    ): Promise<void> {
        const config = vscode.workspace.getConfiguration(configSection);
        const originals = new Map<string, unknown>();

        try {
            for (const [key, value] of Object.entries(overrides)) {
                originals.set(key, config.get(key));
                await config.update(key, value, true);
            }

            await run();
        } finally {
            for (const [key, value] of originals.entries()) {
                await config.update(key, value, true);
            }
        }
    }

    async function withWindowMethodOverride<T>(
        methodName: 'showQuickPick' | 'showInputBox' | 'showWarningMessage' | 'showInformationMessage',
        replacement: T,
        run: () => Promise<void>
    ): Promise<void> {
        const original = (vscode.window as Record<string, unknown>)[methodName];

        Object.defineProperty(vscode.window, methodName, {
            value: replacement,
            configurable: true
        });

        try {
            await run();
        } finally {
            Object.defineProperty(vscode.window, methodName, {
                value: original,
                configurable: true
            });
        }
    }

    it('registers core commands after activation', async () => {
        await activateExtension();

        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes('extension.copyAsInStatement'));
        assert.ok(commands.includes('extension.pasteAsInStatementDirect'));
        assert.ok(commands.includes('extension.pasteSpecialInStatement'));
        assert.ok(commands.includes('extension.explodeInClauseToLines'));
        assert.ok(commands.includes('inQueryGenerator.toggleSplitOnWhitespace'));
    });

    it('toggle command updates the splitOnWhitespace setting', async () => {
        await activateExtension();

        const getCurrentValue = () =>
            vscode.workspace.getConfiguration(configSection).get<boolean>('splitOnWhitespace', false);
        const originalValue = getCurrentValue();

        try {
            const configChanged = new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(() => {
                    subscription.dispose();
                    reject(new Error('Timed out waiting for splitOnWhitespace to change.'));
                }, 5000);

                const subscription = vscode.workspace.onDidChangeConfiguration(event => {
                    if (!event.affectsConfiguration('inQueryGenerator.splitOnWhitespace')) {
                        return;
                    }

                    clearTimeout(timeout);
                    subscription.dispose();
                    resolve();
                });
            });

            await vscode.commands.executeCommand('inQueryGenerator.toggleSplitOnWhitespace');
            await configChanged;
            assert.strictEqual(getCurrentValue(), !originalValue);
        } finally {
            const config = vscode.workspace.getConfiguration(configSection);
            await config.update('splitOnWhitespace', originalValue, true);
        }
    });

    it('direct paste preserves single-column values with embedded commas', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('"Smith, John"\n"Doe, Jane"');

            await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
            await waitForDocumentText(editor.document, "IN ('Smith, John', 'Doe, Jane')");
        });
    });

    it('direct paste can flatten inconsistent comma-rich rows instead of truncating at the first comma', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText(
                'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02\n'
                + 'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03,Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02\n'
                + 'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05,Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03,Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01\n'
                + 'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04,Mobile plant and equipment - Loss of control over mobile plant - MPE-02'
            );

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    const options = items as Array<{ label?: string }>;
                    return options.find(option => option.label === 'All values (flatten every field into the list)');
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                }
            );

            await waitForDocumentText(
                editor.document,
                `IN (${editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'}    'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03', 'Use of tools and equipment - Tool or equipment failure/malfunction leading to injury - TOOL-02', 'Fixed plant and equipment - Uncontrolled energy release from fixed plant (electrical, mechanical, stored energy) - FPE-03', 'Working with energised systems - Uncontrolled release of energy (live electrical work) - WES-02', 'Ground disturbance (excavation, pits, slopes, underground services) - Contact with underground services - GRD-05',${editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'}    'Ground disturbance (excavation, pits, slopes, underground services) - Excavation flooding - GRD-03', 'Ground disturbance (excavation, pits, slopes, underground services) - Ground or slope failure\t- GRD-01', 'Ground disturbance (excavation, pits, slopes, underground services) - Fall of object from one level to another - GRD-04', 'Mobile plant and equipment - Loss of control over mobile plant - MPE-02'${editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'})`
            );
        });
    });

    it('direct paste can treat each headerless clipboard line as one value when commas are ambiguous', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText(
                'Buildings and temporary structures - Contact with embedded or installed services - BT-04,Ground disturbance - GRD-05\n'
                + 'Buildings and temporary structures - Failure of a permanent structure or fitting - BT-02,Working at height - WAH-02'
            );

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    const options = items as Array<{ label?: string }>;
                    return options.find(option => option.label === 'Each line as one value');
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                }
            );

            await waitForDocumentText(
                editor.document,
                "IN ('Buildings and temporary structures - Contact with embedded or installed services - BT-04,Ground disturbance - GRD-05', 'Buildings and temporary structures - Failure of a permanent structure or fitting - BT-02,Working at height - WAH-02')"
            );
        });
    });

    it('direct paste cancel does not warn when the column picker is dismissed', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('1\tJohn\n2\tJane');
            const warnings: string[] = [];

            await withWindowMethodOverride(
                'showQuickPick',
                async () => undefined,
                async () => {
                    await withWindowMethodOverride(
                        'showWarningMessage',
                        async (message: string) => {
                            warnings.push(message);
                            return undefined;
                        },
                        async () => {
                            await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                        }
                    );
                }
            );

            assert.strictEqual(editor.document.getText(), '');
            assert.deepStrictEqual(warnings, []);
        });
    });

    it('direct paste uses all rows for no-header multi-column tables', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('1\tJohn\n2\tJane');

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    const options = items as Array<{ label?: string }>;
                    return options.find(option => option.label === 'Column 2');
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                }
            );

            await waitForDocumentText(editor.document, "IN ('John', 'Jane')");
        });
    });

    it('direct NOT IN paste strips blank and NULL values before generating SQL', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('1336\n\nNULL\n8869');

            await withWindowMethodOverride(
                'showWarningMessage',
                async () => undefined,
                async () => {
                    await vscode.commands.executeCommand('extension.pasteAsNotInStatementDirect');
                }
            );

            await waitForDocumentText(editor.document, 'NOT IN (1336, 8869)');
        });
    });

    it('column paste uses inferred single-column headers as the default SQL column name', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('"Product Name"\n"iPhone 13, 128GB"\n"Samsung Galaxy, S22"');

            await withWindowMethodOverride(
                'showInputBox',
                // Accept the suggested name (Enter). Escape now cancels; see the cancellation tests.
                async (options?: vscode.InputBoxOptions) => options?.value,
                async () => {
                    await vscode.commands.executeCommand('extension.pasteColumnInStatement');
                }
            );

            await waitForDocumentText(
                editor.document,
                // The header is not a valid identifier, so the prompt offers it quoted.
                "\"Product Name\" IN ('iPhone 13, 128GB', 'Samsung Galaxy, S22')"
            );
        });
    });

    it('paste special keeps both quick picks open when focus changes', async () => {
        await activateExtension();

        const quickPickOptions: vscode.QuickPickOptions[] = [];

        await withWindowMethodOverride(
            'showQuickPick',
            async (_items: readonly unknown[], options?: vscode.QuickPickOptions) => {
                quickPickOptions.push(options ?? {});
                if (quickPickOptions.length === 1) {
                    return {
                        itemType: 'action',
                        label: 'Paste IN Statement',
                        command: 'extension.pasteAsInStatementDirect',
                        option: 'paste_in_statement'
                    };
                }

                return undefined;
            },
            async () => {
                await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
            }
        );

        assert.strictEqual(quickPickOptions[0]?.ignoreFocusOut, true);
        assert.strictEqual(quickPickOptions[1]?.ignoreFocusOut, true);
    });

    it('paste special defaults to the configured distinct setting without a separate duplicate stage', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: true
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('1336\n1336\n8869');

            const firstQuickPickLabels: string[] = [];

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    const options = items as Array<{ label?: string; itemType?: string; command?: string; value?: string }>;
                    if (firstQuickPickLabels.length === 0) {
                        firstQuickPickLabels.push(...options.map(option => option.label ?? ''));
                        return options.find(option => option.itemType === 'action' && option.command === 'extension.pasteAsInStatementDirect');
                    }

                    return {
                        label: '$(symbol-misc) Auto-detect (Smart)',
                        value: 'auto'
                    };
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
                }
            );

            await waitForDocumentText(editor.document, 'IN (1336, 8869)');
            assert.ok(firstQuickPickLabels[0]?.includes('Distinct values (current)'));
            assert.ok(!firstQuickPickLabels.includes('Distinct values (remove duplicates)'));
            assert.ok(!firstQuickPickLabels.includes('All values (keep duplicates)'));
        });
    });

    it('paste special modifier row toggles duplicate handling for one run only', async () => {
        await activateExtension();

        await withConfigOverrides({
            splitOnWhitespace: false,
            distinctValues: true
        }, async () => {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText('1336\n1336\n8869');

            let quickPickCall = 0;

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    quickPickCall += 1;
                    const options = items as Array<{ label?: string; itemType?: string; command?: string; value?: string }>;

                    if (quickPickCall === 1) {
                        return options.find(option => option.itemType === 'modifier');
                    }

                    if (quickPickCall === 2) {
                        assert.ok(options[0]?.label?.includes('All values (current)'));
                        return options.find(option => option.itemType === 'action' && option.command === 'extension.pasteAsInStatementDirect');
                    }

                    return {
                        label: '$(symbol-misc) Auto-detect (Smart)',
                        value: 'auto'
                    };
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
                }
            );

            await waitForDocumentText(editor.document, 'IN (1336, 1336, 8869)');
            assert.strictEqual(
                vscode.workspace.getConfiguration(configSection).get<boolean>('distinctValues', false),
                true
            );
        });
    });

    it('batch flow uses the typed column name without mutating the global defaultColumnName setting', async () => {
        await activateExtension();

        await withConfigOverrides({
            defaultColumnName: 'saved_default',
            alwaysShowPreview: false,
            distinctValues: false
        }, async () => {
            const editor = await openEditor('Asset_Number\tName\n1336\tOne\n8869\tTwo');
            editor.selection = new vscode.Selection(0, 0, editor.document.lineCount - 1, editor.document.lineAt(editor.document.lineCount - 1).text.length);

            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) =>
                    (items as Array<{ label?: string }>).find(item => item.label === 'Asset_Number'),
                async () => {
                    await withWindowMethodOverride(
                        'showInputBox',
                        async () => 'batch_once',
                        async () => {
                            await vscode.commands.executeCommand('extension.batchProcessInStatement');
                        }
                    );
                }
            );

            await waitForDocumentText(editor.document, 'batch_once IN (1336, 8869)');
            assert.strictEqual(
                vscode.workspace.getConfiguration(configSection).get<string>('defaultColumnName', ''),
                'saved_default'
            );
        });
    });

    it('explode IN clause to lines replaces the selected clause with one value per line', async () => {
        await activateExtension();

        const editor = await openEditor("customer_id IN (123, 'Smith, John', 'O''Reilly', NULL)");
        editor.selection = new vscode.Selection(0, 0, 0, editor.document.lineAt(0).text.length);
        const lineEnding = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

        await vscode.commands.executeCommand('extension.explodeInClauseToLines');

        await waitForDocumentText(editor.document, `123${lineEnding}Smith, John${lineEnding}O'Reilly${lineEnding}NULL`);
    });

    it('explode IN clause to lines warns when the selection is not a valid SQL clause', async () => {
        await activateExtension();

        const editor = await openEditor('alpha\nbeta');
        editor.selection = new vscode.Selection(0, 0, 1, editor.document.lineAt(1).text.length);

        const warnings: string[] = [];

        await withWindowMethodOverride(
            'showWarningMessage',
            async (message: string) => {
                warnings.push(message);
                return undefined;
            },
            async () => {
                await vscode.commands.executeCommand('extension.explodeInClauseToLines');
            }
        );

        assert.strictEqual(editor.document.getText(), 'alpha\nbeta');
        assert.deepStrictEqual(warnings, ['Selection is not a valid SQL IN/NOT IN clause.']);
    });

    describe('first-row header policy (end to end)', () => {
        async function pasteInto(command: string, clipboardText: string, acceptColumnName = true): Promise<vscode.TextEditor> {
            const editor = await openEditor();
            await vscode.env.clipboard.writeText(clipboardText);
            await withWindowMethodOverride(
                'showInputBox',
                async (options?: vscode.InputBoxOptions) => acceptColumnName ? options?.value : undefined,
                async () => {
                    await vscode.commands.executeCommand(command);
                }
            );
            return editor;
        }

        it('direct paste keeps A123 above numbers', async () => {
            await activateExtension();
            await withConfigOverrides({ splitOnWhitespace: false, distinctValues: false }, async () => {
                const editor = await pasteInto('extension.pasteAsInStatementDirect', 'A123\n456\n789');
                await waitForDocumentText(editor.document, "IN ('A123', 456, 789)");
            });
        });

        it('direct paste keeps ID, WA, OR', async () => {
            await activateExtension();
            await withConfigOverrides({ splitOnWhitespace: false, distinctValues: false }, async () => {
                const editor = await pasteInto('extension.pasteAsInStatementDirect', 'ID\nWA\nOR');
                await waitForDocumentText(editor.document, "IN ('ID', 'WA', 'OR')");
            });
        });

        it('OrderNumber is a value for direct paste and the column name for column paste', async () => {
            await activateExtension();
            await withConfigOverrides({ splitOnWhitespace: false, distinctValues: false }, async () => {
                const direct = await pasteInto('extension.pasteAsInStatementDirect', 'OrderNumber\n123\n456');
                await waitForDocumentText(direct.document, "IN ('OrderNumber', 123, 456)");

                const column = await pasteInto('extension.pasteColumnInStatement', 'OrderNumber\n123\n456');
                await waitForDocumentText(column.document, 'OrderNumber IN (123, 456)');
            });
        });

        it('SKU is the header for column paste and for Paste Special with "First row: header"', async () => {
            await activateExtension();
            await withConfigOverrides({ splitOnWhitespace: false, distinctValues: false }, async () => {
                const column = await pasteInto('extension.pasteColumnNotInStatement', 'SKU\nABC123\nDEF456');
                await waitForDocumentText(column.document, "SKU NOT IN ('ABC123', 'DEF456')");

                const editor = await openEditor();
                await vscode.env.clipboard.writeText('SKU\nABC123\nDEF456');
                let stageOnePrompts = 0;
                await withWindowMethodOverride(
                    'showQuickPick',
                    async (items: readonly unknown[]) => {
                        const options = items as Array<{ label?: string; itemType?: string; command?: string; value?: string }>;
                        if (options.some(option => option.itemType === 'header_modifier')) {
                            stageOnePrompts++;
                            // First pass: cycle "action default" -> "header". Second pass: choose Paste IN.
                            return stageOnePrompts === 1
                                ? options.find(option => option.itemType === 'header_modifier')
                                : options.find(option => option.command === 'extension.pasteAsInStatementDirect');
                        }
                        return options.find(option => option.value === 'auto');
                    },
                    async () => {
                        await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
                    }
                );
                await waitForDocumentText(editor.document, "IN ('ABC123', 'DEF456')");
            });
        });

        it('batch processing assumes a header row and resolves duplicate header names by position', async () => {
            await activateExtension();
            await withConfigOverrides({ alwaysShowPreview: false, distinctValues: false, defaultColumnName: '' }, async () => {
                const editor = await openEditor('ID\tID\n1\tA\n2\tB');
                editor.selection = new vscode.Selection(0, 0, 2, editor.document.lineAt(2).text.length);

                await withWindowMethodOverride(
                    'showQuickPick',
                    async (items: readonly unknown[]) => (items as Array<{ index?: number }>).find(item => item.index === 1),
                    async () => {
                        await withWindowMethodOverride(
                            'showInputBox',
                            async (options?: vscode.InputBoxOptions) => options?.value,
                            async () => {
                                await vscode.commands.executeCommand('extension.batchProcessInStatement');
                            }
                        );
                    }
                );

                await waitForDocumentText(editor.document, "ID IN ('A', 'B')");
            });
        });
    });

    describe('cancellation leaves the editor and clipboard untouched', () => {
        const originalText = 'keep me';
        const clipboardSentinel = 'customer_id\n1\n2';

        async function openSelectedEditor(): Promise<vscode.TextEditor> {
            const editor = await openEditor(originalText);
            editor.selection = new vscode.Selection(0, 0, 0, originalText.length);
            return editor;
        }

        async function assertUntouched(editor: vscode.TextEditor): Promise<void> {
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.strictEqual(editor.document.getText(), originalText);
            assert.strictEqual(await vscode.env.clipboard.readText(), clipboardSentinel);
        }

        it('Escape at the Paste Column name prompt does not replace the selection', async () => {
            await activateExtension();
            await withConfigOverrides({ distinctValues: false }, async () => {
                const editor = await openSelectedEditor();
                await vscode.env.clipboard.writeText(clipboardSentinel);
                await withWindowMethodOverride('showInputBox', async () => undefined, async () => {
                    await vscode.commands.executeCommand('extension.pasteColumnInStatement');
                });
                await assertUntouched(editor);
            });
        });

        it('dismissing the column picker in direct paste and column paste changes nothing', async () => {
            await activateExtension();
            await withConfigOverrides({ distinctValues: false }, async () => {
                const editor = await openSelectedEditor();
                const tabular = 'a\tb\n1\t2';
                await vscode.env.clipboard.writeText(tabular);
                await withWindowMethodOverride('showQuickPick', async () => undefined, async () => {
                    await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                    await vscode.commands.executeCommand('extension.pasteColumnInStatement');
                });
                await new Promise(resolve => setTimeout(resolve, 100));
                assert.strictEqual(editor.document.getText(), originalText);
                assert.strictEqual(await vscode.env.clipboard.readText(), tabular);
            });
        });

        it('cancelling Paste Special at either stage changes nothing', async () => {
            await activateExtension();
            const editor = await openSelectedEditor();
            await vscode.env.clipboard.writeText(clipboardSentinel);

            await withWindowMethodOverride('showQuickPick', async () => undefined, async () => {
                await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
            });
            await withWindowMethodOverride(
                'showQuickPick',
                async (items: readonly unknown[]) => {
                    const options = items as Array<{ itemType?: string; command?: string }>;
                    return options.find(option => option.command === 'extension.pasteAsInStatementDirect');
                },
                async () => {
                    await vscode.commands.executeCommand('extension.pasteSpecialInStatement');
                }
            );
            await assertUntouched(editor);
        });

        it('cancelling the Copy as IN preview neither copies nor reports success', async () => {
            await activateExtension();
            await withConfigOverrides({ alwaysShowPreview: true, distinctValues: false }, async () => {
                const editor = await openSelectedEditor();
                await vscode.env.clipboard.writeText(clipboardSentinel);
                const infoMessages: string[] = [];

                await withWindowMethodOverride('showQuickPick', async () => 'Cancel', async () => {
                    await withWindowMethodOverride(
                        'showInformationMessage',
                        async (message: string) => {
                            infoMessages.push(message);
                            return undefined;
                        },
                        async () => {
                            await vscode.commands.executeCommand('extension.copyAsInStatement');
                        }
                    );
                });

                await assertUntouched(editor);
                assert.deepStrictEqual(infoMessages, []);
            });
        });

        it('exploding an empty IN () warns instead of deleting the selection', async () => {
            await activateExtension();
            const editor = await openEditor('id IN ()');
            editor.selection = new vscode.Selection(0, 0, 0, 8);
            const warnings: string[] = [];

            await withWindowMethodOverride(
                'showWarningMessage',
                async (message: string) => {
                    warnings.push(message);
                    return undefined;
                },
                async () => {
                    await vscode.commands.executeCommand('extension.explodeInClauseToLines');
                }
            );

            assert.strictEqual(editor.document.getText(), 'id IN ()');
            assert.deepStrictEqual(warnings, ['The selected IN/NOT IN clause has no values to explode.']);
        });
    });

    describe('existing SQL clauses keep their literal types', () => {
        it('Copy as IN regenerates quoted numbers, quoted NULL and empty strings unchanged', async () => {
            await activateExtension();
            await withConfigOverrides({ alwaysShowPreview: false, distinctValues: false, useNotIn: false }, async () => {
                const sql = "IN ('123', 'NULL', '', ' ABC ', NULL)";
                const editor = await openEditor(sql);
                editor.selection = new vscode.Selection(0, 0, 0, sql.length);

                await vscode.commands.executeCommand('extension.copyAsInStatement');

                assert.strictEqual(await vscode.env.clipboard.readText(), sql);
            });
        });

        it('direct paste of a multi-line generated clause round-trips instead of being split as CSV', async () => {
            await activateExtension();
            await withConfigOverrides({ splitOnWhitespace: false, distinctValues: false }, async () => {
                const editor = await openEditor();
                await vscode.env.clipboard.writeText("id IN (\n    1,\n    2,\n    3,\n    4,\n    5,\n    6,\n    7,\n    8,\n    9,\n    '10'\n)");

                await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');

                const eol = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
                await waitForDocumentText(editor.document, `IN (${eol}    1, 2, 3, 4, 5,${eol}    6, 7, 8, 9, '10'${eol})`);
            });
        });
    });

    describe('unsupported SQL is rejected without changing anything', () => {
        const compound = 'IN (1,2) OR id IN (3,4)';
        const sentinel = 'clipboard sentinel';

        async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
            const warnings: string[] = [];
            await withWindowMethodOverride(
                'showWarningMessage',
                async (message: string) => {
                    warnings.push(message);
                    return undefined;
                },
                run
            );
            return warnings;
        }

        it('Copy as IN and Explode leave a compound predicate selection and the clipboard untouched', async () => {
            await activateExtension();
            await withConfigOverrides({ alwaysShowPreview: false }, async () => {
                const editor = await openEditor(compound);
                editor.selection = new vscode.Selection(0, 0, 0, compound.length);
                await vscode.env.clipboard.writeText(sentinel);

                const warnings = await captureWarnings(async () => {
                    await vscode.commands.executeCommand('extension.copyAsInStatement');
                    await vscode.commands.executeCommand('extension.explodeInClauseToLines');
                });

                assert.strictEqual(editor.document.getText(), compound);
                assert.strictEqual(await vscode.env.clipboard.readText(), sentinel);
                assert.strictEqual(warnings.length, 2);
                assert.ok(warnings.every(message => message.includes('only a single IN (...) list can be rebuilt')), warnings.join(' | '));
            });
        });

        it('direct paste and column paste of an unsupported clause insert nothing and keep the clipboard', async () => {
            await activateExtension();
            const unsupported = 'customer_id IN (abc, 2)';
            const editor = await openEditor('keep me');
            editor.selection = new vscode.Selection(0, 0, 0, 7);
            await vscode.env.clipboard.writeText(unsupported);

            const warnings = await captureWarnings(async () => {
                await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                await vscode.commands.executeCommand('extension.pasteColumnNotInStatement');
            });

            assert.strictEqual(editor.document.getText(), 'keep me');
            assert.strictEqual(await vscode.env.clipboard.readText(), unsupported);
            assert.strictEqual(warnings.length, 2);
            assert.ok(warnings.every(message => message.includes('abc is not a quoted string, number or NULL')), warnings.join(' | '));
        });
    });

    describe('column-name validation', () => {
        it('an invalid defaultColumnName is not inserted and the user is warned', async () => {
            await activateExtension();
            await withConfigOverrides({ defaultColumnName: 'Product Name', splitOnWhitespace: false, distinctValues: false }, async () => {
                const editor = await openEditor();
                await vscode.env.clipboard.writeText('1\n2');
                const warnings: string[] = [];

                await withWindowMethodOverride(
                    'showWarningMessage',
                    async (message: string) => {
                        warnings.push(message);
                        return undefined;
                    },
                    async () => {
                        await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                    }
                );

                await waitForDocumentText(editor.document, 'IN (1, 2)');
                assert.ok(warnings.some(message => message.includes('defaultColumnName') && message.includes('"Product Name"')), warnings.join(' | '));
            });
        });

        it('a valid qualified defaultColumnName is used', async () => {
            await activateExtension();
            await withConfigOverrides({ defaultColumnName: 'dbo.[Order Lines].LineId', splitOnWhitespace: false, distinctValues: false }, async () => {
                const editor = await openEditor();
                await vscode.env.clipboard.writeText('1\n2');
                await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                await waitForDocumentText(editor.document, 'dbo.[Order Lines].LineId IN (1, 2)');
            });
        });

        it('the column-name prompt blocks invalid names and accepts quoted or qualified ones', async () => {
            await activateExtension();
            await withConfigOverrides({ distinctValues: false }, async () => {
                const editor = await openEditor();
                await vscode.env.clipboard.writeText('SKU\nA1');
                let validationResults: Array<string | vscode.InputBoxValidationMessage | undefined | null> = [];

                await withWindowMethodOverride(
                    'showInputBox',
                    async (options?: vscode.InputBoxOptions) => {
                        const validate = options?.validateInput;
                        assert.ok(validate, 'the prompt should validate input');
                        validationResults = await Promise.all(
                            ['Product Name', "x) OR 1=1 --", '"Product Name"', 'dbo.Customer.CustomerID', ''].map(
                                async value => await validate(value)
                            )
                        );
                        return 'dbo.Product.SKU';
                    },
                    async () => {
                        await vscode.commands.executeCommand('extension.pasteColumnInStatement');
                    }
                );

                const [spaced, injected, quoted, qualified, empty] = validationResults;
                for (const blocked of [spaced, injected]) {
                    assert.ok(blocked && typeof blocked === 'object');
                    assert.strictEqual(blocked.severity, vscode.InputBoxValidationSeverity.Error);
                }
                assert.strictEqual(quoted, undefined);
                assert.strictEqual(qualified, undefined);
                assert.strictEqual(empty, undefined);
                await waitForDocumentText(editor.document, "dbo.Product.SKU IN ('A1')");
            });
        });
    });

    describe('deduplication default', () => {
        it('keeps values that differ only in case when distinctCaseSensitive is not set', async () => {
            await activateExtension();
            await withConfigOverrides({ distinctValues: true, distinctCaseSensitive: undefined, splitOnWhitespace: false }, async () => {
                const editor = await openEditor();
                await vscode.env.clipboard.writeText('ABC123\nabc123\nABC123');
                await vscode.commands.executeCommand('extension.pasteAsInStatementDirect');
                await waitForDocumentText(editor.document, "IN ('ABC123', 'abc123')");
            });
        });
    });
});
