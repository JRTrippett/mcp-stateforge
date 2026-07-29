import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, detectPackageManager, HELP_TEXT, type CliOptions, type PackageManager, type StoreChoice } from './args.js';
import { CliError } from './errors.js';
import { isDirectoryUsable } from './fsx.js';
import { confirm, select, text } from './prompt.js';
import { scaffold, MCP_PROTOCOL_VERSION } from './scaffold.js';
import { run, tryRun } from './exec.js';
import { assertProjectName, toProjectName, validateProjectName } from './validate.js';
import { banner, color, log } from './ui.js';

export async function main(argv: readonly string[]): Promise<void> {
    const options = parseArgs(argv);
    const version = await readVersion();

    if (options.help) {
        console.log(HELP_TEXT);
        return;
    }
    if (options.version) {
        console.log(version);
        return;
    }

    banner(version);

    // Anything non-interactive (CI, `| cat`, `--yes`) must never block on a prompt.
    const interactive = process.stdin.isTTY === true && !options.yes;
    const answers = await gather(options, interactive);

    const targetDirectory = resolve(process.cwd(), answers.directory);
    if (!(await isDirectoryUsable(targetDirectory))) {
        const overwrite =
            interactive && (await confirm(`${color.bold(answers.directory)} is not empty. Write into it anyway?`, false));
        if (!overwrite) {
            throw new CliError(`Refusing to scaffold into a non-empty directory: ${targetDirectory}`);
        }
    }

    log.plain();
    log.step(`Creating ${color.bold(answers.projectName)} in ${color.gray(targetDirectory)}`);

    const files = await scaffold({
        targetDirectory,
        projectName: answers.projectName,
        description: answers.description,
        store: answers.store,
        cliVersion: version
    });
    log.success(`Wrote ${files.length} files (MCP protocol ${MCP_PROTOCOL_VERSION})`);

    if (answers.git) {
        const initialized = await tryRun('git', ['init', '--quiet'], targetDirectory);
        if (initialized) log.success('Initialized a git repository');
        else log.warn('Skipped `git init` (git not available)');
    }

    if (answers.install) {
        log.step(`Installing dependencies with ${answers.packageManager}`);
        await run(answers.packageManager, ['install'], targetDirectory);
        log.success('Dependencies installed');
    }

    printNextSteps(answers, targetDirectory);
}

interface Answers {
    directory: string;
    projectName: string;
    description: string;
    store: StoreChoice;
    packageManager: PackageManager;
    install: boolean;
    git: boolean;
}

async function gather(options: CliOptions, interactive: boolean): Promise<Answers> {
    const directory =
        options.directory ?? (interactive ? await text('Where should the server live?', 'my-mcp-server') : 'my-mcp-server');

    const defaultName = options.projectName ?? toProjectName(directory);
    let projectName = defaultName;

    if (options.projectName === undefined && interactive) {
        for (;;) {
            projectName = await text('Package name?', defaultName);
            const reason = validateProjectName(projectName);
            if (!reason) break;
            log.warn(reason);
        }
    }
    assertProjectName(projectName);

    const store = interactive
        ? await select<StoreChoice>(
              'Which StateStore should the server start with?',
              [
                  { value: 'memory', label: 'In-memory', hint: '— zero setup, single process, resets on restart' },
                  { value: 'redis', label: 'Redis', hint: '— survives restarts, works on serverless' }
              ],
              options.store
          )
        : options.store;

    const packageManager = options.packageManager ?? detectPackageManager();
    const install = options.install && (!interactive || (await confirm(`Install dependencies with ${packageManager}?`, true)));
    const git = options.git && (!interactive || (await confirm('Initialize a git repository?', true)));

    return {
        directory,
        projectName,
        description: `A stateless MCP server built with StateForge`,
        store,
        packageManager,
        install,
        git
    };
}

function printNextSteps(answers: Answers, targetDirectory: string): void {
    const relative = answers.directory === '.' ? null : answers.directory;
    const pm = answers.packageManager;
    const runScript = pm === 'npm' ? 'npm run' : pm;

    log.plain();
    log.plain(color.bold('  Next steps'));
    log.plain();
    let step = 1;
    if (relative) log.plain(`    ${step++}. ${color.cyan(`cd ${relative}`)}`);
    log.plain(`    ${step++}. ${color.cyan('cp .env.example .env')}`);
    if (!answers.install) log.plain(`    ${step++}. ${color.cyan(`${pm} install`)}`);
    if (answers.store === 'redis') {
        log.plain(`    ${step++}. ${color.cyan('set REDIS_URL in .env')} ${color.gray('(docker run -p 6379:6379 redis:7-alpine)')}`);
    }
    log.plain(`    ${step++}. ${color.cyan(`${runScript} dev`)}`);
    log.plain();
    log.plain(`  ${color.gray('MCP endpoint')}  http://127.0.0.1:3000/mcp`);
    log.plain(`  ${color.gray('Inspector')}     http://127.0.0.1:3000/inspector`);
    log.plain();
    log.plain(`  ${color.gray(`Docs: ${targetDirectory}/README.md`)}`);
    log.plain();
}

async function readVersion(): Promise<string> {
    const manifestUrl = new URL('../package.json', import.meta.url);
    try {
        const manifest = JSON.parse(await readFile(fileURLToPath(manifestUrl), 'utf8')) as { version?: string };
        return manifest.version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
}
