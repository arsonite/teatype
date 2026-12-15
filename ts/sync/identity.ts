/**
 * @license
 * Copyright (C) 2024-2026 Burak Günaydin
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 */

// Who is using this browser, so that the local copy of an app's data (IndexedDB) belongs to one user. Behind homepie's nginx
// the app asks /_homepie/me, which answers with the user id of the login. The owner of the data from before there were users
// (legacy_owner) keeps the names the apps always had, so nothing already on the device is lost; everybody else gets their id
// appended. Without that endpoint (plain dev server) nothing is scoped.

const IDENTITY_URL = '/_homepie/me';
const IDENTITY_TIMEOUT_MS = 3000;
// The last known identity: an app that starts offline can not ask, and must not fall back to the data of somebody else
const IDENTITY_CACHE_KEY = 'teatype-identity';

interface iIdentity {
    legacyOwner: boolean;
    userId: string;
}

let scope = '';

const apply = (identity: iIdentity | null): void => {
    // Only hex ids are accepted, they end up in database names
    scope = identity && !identity.legacyOwner && /^[0-9a-f]{8,64}$/i.test(identity.userId) ? identity.userId : '';
};

const readCached = (): iIdentity | null => {
    try {
        return JSON.parse(localStorage.getItem(IDENTITY_CACHE_KEY) ?? 'null') as iIdentity | null;
    } catch {
        return null;
    }
};

/**
 * Finds out who is logged in. Await it once before the app renders and before anything is read from the local store.
 * Never rejects: if the answer is not available the last known identity is used, or none.
 */
const loadIdentity = async (): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IDENTITY_TIMEOUT_MS);
    try {
        const response = await fetch(IDENTITY_URL, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: controller.signal });
        if (response.status === 404) {
            // No endpoint (plain dev server): unscoped, and nothing of an earlier identity applies
            localStorage.removeItem(IDENTITY_CACHE_KEY);
            apply(null);
            return;
        }
        if (!response.ok) {
            apply(readCached()); // The auth server is having trouble, which is no reason to look at another user's data
            return;
        }
        const body = (await response.json()) as { legacy_owner?: boolean; user_id?: string };
        const identity = body.user_id ? { legacyOwner: !!body.legacy_owner, userId: body.user_id } : null;
        localStorage.setItem(IDENTITY_CACHE_KEY, JSON.stringify(identity));
        apply(identity);
    } catch {
        apply(readCached());
    } finally {
        clearTimeout(timer);
    }
};

/** The name of an IndexedDB database or a localStorage key for the current user */
const scopedName = (name: string): string => (scope ? `${name}--${scope}` : name);

export type { iIdentity };
export { loadIdentity, scopedName };
