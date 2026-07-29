import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * A failed tool call is an ordinary result with `isError: true`, not a thrown
 * exception. The model reads the text and can correct itself; a thrown error
 * becomes a protocol-level failure it cannot act on.
 */
export function toolError(message: string, hint?: string): CallToolResult {
    return {
        content: [{ type: 'text', text: hint ? `${message}\n\n${hint}` : message }],
        isError: true
    };
}

export function toolText(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
    return structuredContent ? { content: [{ type: 'text', text }], structuredContent } : { content: [{ type: 'text', text }] };
}
