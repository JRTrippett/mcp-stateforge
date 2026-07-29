import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { color } from './ui.js';

/**
 * Minimal prompt helpers built on `node:readline/promises`.
 *
 * Non-interactive callers (CI, piped stdin) never reach these: `cli.ts` falls
 * back to defaults whenever `stdin.isTTY` is false or `--yes` was passed.
 */

export async function text(question: string, fallback: string): Promise<string> {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
        const answer = await rl.question(`${color.cyan('?')} ${question} ${color.gray(`(${fallback})`)} `);
        return answer.trim() === '' ? fallback : answer.trim();
    } finally {
        rl.close();
    }
}

export async function confirm(question: string, fallback: boolean): Promise<boolean> {
    const hint = fallback ? 'Y/n' : 'y/N';
    const rl = createInterface({ input: stdin, output: stdout });
    try {
        for (;;) {
            const answer = (await rl.question(`${color.cyan('?')} ${question} ${color.gray(`(${hint})`)} `)).trim().toLowerCase();
            if (answer === '') return fallback;
            if (['y', 'yes'].includes(answer)) return true;
            if (['n', 'no'].includes(answer)) return false;
            console.log(color.yellow('  Please answer y or n.'));
        }
    } finally {
        rl.close();
    }
}

export async function select<T extends string>(
    question: string,
    choices: readonly { value: T; label: string; hint?: string }[],
    fallback: T
): Promise<T> {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
        console.log(`${color.cyan('?')} ${question}`);
        choices.forEach((choice, index) => {
            const marker = choice.value === fallback ? color.green('●') : color.gray('○');
            const hint = choice.hint ? ` ${color.gray(choice.hint)}` : '';
            console.log(`  ${marker} ${color.bold(String(index + 1))}. ${choice.label}${hint}`);
        });

        for (;;) {
            const answer = (await rl.question(`  ${color.gray(`1-${choices.length}, or Enter for ${fallback}`)} `)).trim();
            if (answer === '') return fallback;
            const index = Number.parseInt(answer, 10) - 1;
            const choice = choices[index];
            if (choice) return choice.value;
            console.log(color.yellow(`  Enter a number between 1 and ${choices.length}.`));
        }
    } finally {
        rl.close();
    }
}
