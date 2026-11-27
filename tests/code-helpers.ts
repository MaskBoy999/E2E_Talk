// Shared helper for friend/invite codes.
//
// A code never travels: the client (and any spec creating fixtures) sends the
// deterministic token over the normalized code, and the server stores it with
// its first 8 chars as the indexed bucket. This MUST match `codeToken()` in
// static/crypto.js and `code_token()` in server/src/db.rs — one format, one
// code path, so all three use the same prefix and normalization.
import { createHash } from 'node:crypto';

export const CODE_TOKEN_PREFIX = 'E2Ecodev1|';

/** Deterministic token for a friend/invite code (lower-case hex, 64 chars). */
export function codeToken(code: string): string {
    return createHash('sha256')
        .update(CODE_TOKEN_PREFIX + String(code || '').trim().toUpperCase())
        .digest('hex');
}

/** The bucket a token is indexed under (its first 8 hex chars). */
export function codeBucket(token: string): string {
    return String(token || '').slice(0, 8);
}
