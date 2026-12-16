// File: src/test/suite/index.ts
import { readdirSync } from 'fs';
import * as path from 'path';
import { runTestFiles } from './testHarness';

function findTests(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        if (entry.name.startsWith('.')) {
            return [];
        }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            return findTests(file);
        }
        return entry.isFile() && entry.name.endsWith('.test.js') ? [file] : [];
    });
}

export async function run(): Promise<void> {
    const files = findTests(__dirname).sort();
    if (!files.length) {
        throw new Error(`No compiled tests found in ${__dirname}`);
    }
    console.log(`Found ${files.length} test files:`, files);
    await runTestFiles(files);
}
