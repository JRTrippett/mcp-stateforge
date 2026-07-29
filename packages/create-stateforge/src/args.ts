import { CliError } from './errors.js';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export type StoreChoice = 'memory' | 'redis';

export interface CliOptions {
    /** Target directory, relative to cwd. `undefined` means "ask". */
    directory?: string;
    /** npm package name for the generated project. `undefined` means "derive from directory". */
    projectName?: string;
    store: StoreChoice;
    packageManager?: PackageManager;
    install: boolean;
    git: boolean;
    /** Skip every prompt and take the defaults. */
    yes: boolean;
    help: boolean;
    version: boolean;
}

const PACKAGE_MANAGERS: PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];
const STORES: StoreChoice[] = ['memory', 'redis'];

/**
 * Hand-rolled argv parser. `node:util`'s `parseArgs` would do most of this, but
 * it throws opaque errors on unknown flags and we want to point at the typo.
 */
export function parseArgs(argv: readonly string[]): CliOptions {
    const options: CliOptions = {
        store: 'memory',
        install: true,
        git: true,
        yes: false,
        help: false,
        version: false
    };

    const positionals: string[] = [];

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;

        // `--flag=value` and `--flag value` are both accepted.
        const eq = arg.indexOf('=');
        const [flag, inlineValue] = arg.startsWith('--') && eq !== -1 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined];

        const take = (name: string): string => {
            if (inlineValue !== undefined) return inlineValue;
            const next = argv[index + 1];
            if (next === undefined || next.startsWith('-')) {
                throw new CliError(`${name} expects a value.`);
            }
            index += 1;
            return next;
        };

        switch (flag) {
            case '-h':
            case '--help':
                options.help = true;
                break;
            case '-v':
            case '--version':
                options.version = true;
                break;
            case '-y':
            case '--yes':
                options.yes = true;
                break;
            case '--name':
                options.projectName = take('--name');
                break;
            case '--store': {
                const value = take('--store');
                if (!isStore(value)) {
                    throw new CliError(`Unknown --store "${value}".`, `Expected one of: ${STORES.join(', ')}`);
                }
                options.store = value;
                break;
            }
            case '--pm':
            case '--package-manager': {
                const value = take(flag);
                if (!isPackageManager(value)) {
                    throw new CliError(`Unknown package manager "${value}".`, `Expected one of: ${PACKAGE_MANAGERS.join(', ')}`);
                }
                options.packageManager = value;
                break;
            }
            case '--install':
                options.install = true;
                break;
            case '--no-install':
                options.install = false;
                break;
            case '--git':
                options.git = true;
                break;
            case '--no-git':
                options.git = false;
                break;
            default:
                if (arg.startsWith('-')) {
                    throw new CliError(`Unknown flag "${arg}".`, 'Run `create-stateforge --help` to see the supported flags.');
                }
                positionals.push(arg);
        }
    }

    if (positionals.length > 1) {
        throw new CliError(`Expected at most one directory, got ${positionals.length}.`);
    }
    if (positionals[0] !== undefined) {
        options.directory = positionals[0];
    }

    return options;
}

function isStore(value: string): value is StoreChoice {
    return (STORES as string[]).includes(value);
}

function isPackageManager(value: string): value is PackageManager {
    return (PACKAGE_MANAGERS as string[]).includes(value);
}

/**
 * npm exposes the launching package manager through `npm_config_user_agent`,
 * e.g. `pnpm/9.15.0 npm/? node/v22.11.0 linux x64`. Using it means
 * `pnpm create stateforge` installs with pnpm without anyone being asked.
 */
export function detectPackageManager(): PackageManager {
    const agent = process.env.npm_config_user_agent ?? '';
    const name = agent.split(' ')[0]?.split('/')[0];
    return isPackageManager(name ?? '') ? (name as PackageManager) : 'npm';
}

export const HELP_TEXT = `
Usage
  create-stateforge [directory] [options]

Options
  --name <name>          npm package name (default: the directory name)
  --store <memory|redis> State backend to configure (default: memory)
  --pm <npm|pnpm|yarn|bun>
                         Package manager to install with (default: detected)
  --no-install           Skip dependency installation
  --no-git               Skip \`git init\`
  -y, --yes              Accept every default, ask nothing
  -v, --version          Print the version
  -h, --help             Print this help

Examples
  npm create stateforge@latest my-server
  create-stateforge shop --store redis --no-install
  create-stateforge . --yes
`.trim();
