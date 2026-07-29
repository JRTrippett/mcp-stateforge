/**
 * Tiny terminal helpers. Deliberately dependency-free: a `create-*` package is
 * the first thing a user runs, so every dependency is install latency they pay
 * before they see anything.
 */

const supportsColor =
    process.stdout.isTTY === true && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';

const wrap = (open: number, close: number) => (text: string) =>
    supportsColor ? `\u001b[${open}m${text}\u001b[${close}m` : text;

export const color = {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    blue: wrap(34, 39),
    magenta: wrap(35, 39),
    cyan: wrap(36, 39),
    gray: wrap(90, 39)
};

export const log = {
    plain: (message = '') => console.log(message),
    info: (message: string) => console.log(`${color.blue('·')} ${message}`),
    step: (message: string) => console.log(`${color.magenta('▸')} ${message}`),
    success: (message: string) => console.log(`${color.green('✓')} ${message}`),
    warn: (message: string) => console.warn(`${color.yellow('!')} ${message}`),
    error: (message: string) => console.error(`${color.red('✗')} ${message}`)
};

export function banner(version: string): void {
    log.plain();
    log.plain(`  ${color.bold(color.magenta('MCP StateForge'))} ${color.gray(`v${version}`)}`);
    log.plain(`  ${color.gray('stateless MCP servers, spec 2026-07-28')}`);
    log.plain();
}
