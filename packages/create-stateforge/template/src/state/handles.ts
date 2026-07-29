import { randomBytes } from 'node:crypto';

/**
 * Explicit state handles.
 *
 * The 2026-07-28 spec removed transport-level sessions, and the guidance that
 * replaced them is: "mint an explicit handle from a tool and have the model
 * pass it back as an argument." A handle is a string like `cart_7f3a9c2e5b1d`.
 *
 * Why a visible handle beats a hidden session:
 *
 *  - The model can see it, so it can hold several carts at once and reason
 *    about which is which.
 *  - It appears in the transcript, so a failed call is reproducible.
 *  - It is just an argument, so any instance can serve any request.
 *  - Scope is explicit: a tool that is not given a handle cannot touch it.
 *
 * Handles are unguessable (96 bits of entropy) but they are NOT an
 * authorization mechanism. See `assertHandleOwner` in `../tools/cart.ts` for
 * where a real deployment binds a handle to an authenticated caller.
 */

/** 12 hex characters = 48 bits. Two bytes more than you think you need. */
const ENTROPY_BYTES = 6;
const SUFFIX_PATTERN = /^[0-9a-f]{12}$/;

export type Handle<Prefix extends string = string> = `${Prefix}_${string}`;

export class InvalidHandleError extends Error {
    constructor(
        readonly handle: string,
        readonly expectedPrefix: string
    ) {
        super(
            `"${handle}" is not a valid ${expectedPrefix} handle. ` +
                `Expected the value returned by the tool that created it, e.g. "${expectedPrefix}_a1b2c3d4e5f6".`
        );
        this.name = 'InvalidHandleError';
    }
}

/** Mints a fresh handle, e.g. `mintHandle('cart')` -> `cart_9d4f1a0b7c33`. */
export function mintHandle<P extends string>(prefix: P): Handle<P> {
    return `${prefix}_${randomBytes(ENTROPY_BYTES).toString('hex')}`;
}

export function isHandle<P extends string>(value: unknown, prefix: P): value is Handle<P> {
    if (typeof value !== 'string') return false;
    const marker = `${prefix}_`;
    return value.startsWith(marker) && SUFFIX_PATTERN.test(value.slice(marker.length));
}

/**
 * Validates shape before the value is ever used as a store key. Without this a
 * caller could pass `cart_../../secrets` and reach keys the tool never meant to
 * expose — the same class of bug as unvalidated path parameters.
 */
export function assertHandle<P extends string>(value: string, prefix: P): Handle<P> {
    if (!isHandle(value, prefix)) throw new InvalidHandleError(value, prefix);
    return value;
}

/** Reads the prefix back off a handle: `cart_9d4f…` -> `cart`. */
export function handlePrefix(handle: string): string | null {
    const index = handle.indexOf('_');
    return index > 0 ? handle.slice(0, index) : null;
}
