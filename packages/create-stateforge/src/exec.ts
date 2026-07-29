import { spawn } from 'node:child_process';

/**
 * Runs a command with stdio inherited so the user sees install output live.
 * Rejects with a readable message rather than an ExitStatus object.
 */
export function run(command: string, args: readonly string[], cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd,
            stdio: 'inherit',
            // Windows resolves `npm` to `npm.cmd`, which needs a shell.
            shell: process.platform === 'win32'
        });
        child.on('error', error => reject(new Error(`Failed to start \`${command}\`: ${error.message}`)));
        child.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`\`${command} ${args.join(' ')}\` exited with code ${code}.`));
        });
    });
}

export async function tryRun(command: string, args: readonly string[], cwd: string): Promise<boolean> {
    try {
        await run(command, args, cwd);
        return true;
    } catch {
        return false;
    }
}
