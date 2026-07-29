/** An error whose message is already user-facing: print it, do not stack-trace it. */
export class CliError extends Error {
    constructor(
        message: string,
        readonly hint?: string
    ) {
        super(message);
        this.name = 'CliError';
    }
}
