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

// React imports
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// Sync
import { findDirty, hashOf, syncCollection } from './engine';
import type { iCollectionResult, iSyncOptions, tListing, tSeed, tSynced } from './engine';
import type { tAnyCollection, tServerRow } from './types';

const FAST_PUSH_DELAY_MS = 800;
const RETRY_INTERVAL_MS = 15_000;
const CHECK_INTERVAL_MS = 10_000;
const STARTUP_BLOCK_MS = 4_000;
// Coming back to the app after this long, it is blocked until the server was asked (it may have changed meanwhile)
const AWAY_BLOCK_AFTER_MS = 5_000;

type tSyncStatus = 'idle' | 'syncing' | 'offline';

/**
 * - manual: the server is asked on start and when the connection returns, changes are only sent by save()
 * - auto: changes are kept on the device and sent as soon as the server can be reached, again whenever something
 *   changes. Offline (no internet or no backend) it keeps trying, and once connected there is nothing to do
 */
type tSyncMode = 'auto' | 'manual';

/**
 * Auto mode: when and how changes are sent
 * - pushDelay: how long nothing may change before they go out
 * - maxPushDelay: they go out after this long at the latest, however busy the user is
 * - listing: 'known' only writes the rows this device knows, 'server' asks the server first and also pulls what changed elsewhere
 * - refreshOnVisible: a full sync whenever the app comes back to the foreground
 */
interface iAutoOptions {
    pushDelay?: number;
    maxPushDelay?: number;
    listing?: tListing;
    refreshOnVisible?: boolean;
}

/**
 * Finds out whether the server was changed by another client since the last sync, by comparing the ids and revs of the
 * rows (nothing else is asked of the server, so it is cheap). If so, a full sync runs and `outOfSync` is true meanwhile,
 * so the app can keep the user from editing a state that is already outdated.
 * - collections: the ones that are compared. Parents are enough when every change of a child also changes its parent
 * - interval: how often the server is asked while the app is visible, besides coming back to the foreground
 * - block: whether the app is kept from editing (outOfSync) while that happens. Without it the changes of other clients are
 *   still fetched in the background, nothing is locked
 */
interface iConsistencyOptions {
    enabled: boolean;
    collections: tAnyCollection[];
    interval?: number;
    block?: boolean;
}

interface iSyncMeta {
    version: number;
    synced: Record<string, tSynced>;
    seed: Record<string, tSeed>;
    // When the local change of a tracked entity was made (by its hash), so a sync can tell whether the server row is newer
    changed?: Record<string, Record<string, { hash: string; at: number }>>;
}

interface iSyncReport {
    ok: boolean;
    busy?: boolean; // Another sync was already running, it will be run again afterwards if it was a save
    pushed: number;
    pulled: number;
    removed: number;
    overwritten: number;
    failed: number;
    lost?: number; // Local changes that were dropped because the server row was newer (see onConflict)
    guarded?: boolean; // Many entities were missing on one side, they were restored instead of deleted
    error?: string;
}

interface iSyncInfo {
    recovered: boolean; // The sync worked after the app had been offline
}

type tResults = Record<string, iCollectionResult<object>>;

interface iTracked {
    collection: tAnyCollection;
    items: object[];
}

interface iUseSyncOptions<S> {
    mode: tSyncMode;
    /** Entries point to entries of the collections before them, this is also the order of saving */
    collections: tAnyCollection[];
    /** Bump when the row format changes: an older meta would make unchanged-looking entities count as deleted */
    version: number;
    /** The sync meta of the last session, as it was handed out by this hook */
    storedMeta?: unknown;
    /** Placeholders for a first run (the generated welcome content), they are replaced by the server's data */
    initialSeed?: () => Record<string, tSeed>;
    /** What the unsaved count and the automatic saving look at, nothing else counts as a change */
    tracked: iTracked[];
    /** Reads the items of every collection as they are right now, plus whatever apply needs to merge the result */
    read: () => { items: Record<string, object[]>; context: S };
    /** Merges the result into the app state, must keep everything that was changed after read() */
    apply: (results: tResults, context: S) => void;
    /** The change time of an entity of a collection that is not tracked, from the one of its parent (stampOf: collection, key) */
    changedAtOf?: (collection: string, item: object, stampOf: (collection: string, key: string) => number) => number;
    /** Deletions the user did on purpose: only these are sent when many entities are missing at once */
    isIntentionalDelete?: (collection: string, key: string) => boolean;
    /** Entities that may be gone on the server without it being suspicious, e.g. the ones in a trash */
    isExpendable?: (collection: string, item: object) => boolean;
    /** Local changes that lost against a newer server row: nothing is thrown away without a trace, keep them */
    onConflict?: (collection: string, items: object[]) => void;
    /**
     * A changed hash only counts as an edit if the time of that edit was recorded (see meta.changed). Without it, an app update that
     * changes the rows, or anything that rewrites untouched entities on load, would make the whole device look like one big unsaved
     * change that overwrites the server. A meta of another version is kept (ids and revs) instead of dropped, for the same reason
     */
    trustStamps?: boolean;
    auto?: iAutoOptions;
    consistency?: iConsistencyOptions;
    onSync?: (report: iSyncReport, info: iSyncInfo) => void;
}

const emptyMeta = (version: number, collections: tAnyCollection[]): iSyncMeta => ({
    version,
    synced: Object.fromEntries(collections.map(({ name }) => [name, {}])),
    seed: Object.fromEntries(collections.map(({ name }) => [name, {}])),
});

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine;

const useSync = <S,>(options: iUseSyncOptions<S>) => {
    const { mode, collections, version, tracked } = options;
    const [meta, setMeta] = useState<iSyncMeta>(() => {
        const stored = options.storedMeta as iSyncMeta | undefined;
        if (stored?.version === version) {
            return stored;
        }
        if (stored?.synced && options.trustStamps) {
            // The row format changed: what is known about the server stays, only the hashes are of the old format
            return {
                ...stored,
                version,
                synced: Object.fromEntries(
                    collections.map(({ name }) => [
                        name,
                        Object.fromEntries(Object.entries(stored.synced[name] ?? {}).map(([key, known]) => [key, { ...known, hash: '' }])),
                    ]),
                ),
                seed: Object.fromEntries(collections.map(({ name }) => [name, stored.seed?.[name] ?? {}])),
            };
        }
        const fresh = emptyMeta(version, collections);
        const seed = options.initialSeed?.();
        if (seed) {
            for (const { name } of collections) {
                fresh.seed[name] = seed[name] ?? {};
            }
        }
        return fresh;
    });
    const [status, setStatus] = useState<tSyncStatus>(() => (mode === 'auto' && !isOnline() ? 'offline' : 'idle'));

    const latest = useRef({ options, meta, status, unsaved: 0 });
    const running = useRef(false);
    const queued = useRef(false);
    // The result of a sync is applied to the state, but the app only reads that state after the next render. A sync that starts
    // before it would see the entities it just pulled as missing here and delete them on the server
    const rendered = useRef(true);
    // The changes the last failed attempt tried to send, they are not tried again until something changes
    const failedSignature = useRef<string | null>(null);
    // Since when changes are waiting, the delay of an automatic save is cut short by the maximum
    const waitingSince = useRef<number | null>(null);
    const { pushDelay = FAST_PUSH_DELAY_MS, maxPushDelay = Infinity, listing = 'known', refreshOnVisible = true } = options.auto ?? {};

    // Edits of children (blocks, sets) are expected to change their tracked parent as well, or be tracked themselves
    const rawDirty = useMemo(
        () =>
            Object.fromEntries(
                tracked.map(({ collection, items }) => [
                    collection.name,
                    findDirty(collection, items, meta.synced[collection.name] ?? {}, meta.seed[collection.name] ?? {}),
                ]),
            ),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [meta.synced, meta.seed, ...tracked.map(({ items }) => items)],
    );
    // What counts as unsaved: with trustStamps only the entities whose edit was recorded (or that were never synced)
    const dirty = useMemo(() => {
        if (!options.trustStamps) {
            return rawDirty;
        }
        return Object.fromEntries(
            Object.entries(rawDirty).map(([name, entry]) => [
                name,
                {
                    deleted: entry.deleted,
                    dirty: new Set([...entry.dirty].filter((key) => !meta.synced[name]?.[key] || (meta.changed?.[name]?.[key]?.at ?? 0) > 0)),
                },
            ]),
        );
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rawDirty, meta.changed]);
    const unsavedCount = Object.values(dirty).reduce((sum, entry) => sum + entry.dirty.size + entry.deleted.length, 0);
    latest.current = { options, meta, status, unsaved: unsavedCount };

    // Remembers when each unsaved entity was changed, it decides against newer server rows. The time stays with the meta
    const seenHashes = useRef<Record<string, Map<string, string>> | null>(null);
    useEffect(() => {
        const now = Date.now();
        const firstRun = seenHashes.current === null;
        const seen = seenHashes.current ?? {};
        const next: Record<string, Record<string, { hash: string; at: number }>> = {};
        for (const { collection, items } of tracked) {
            const before = meta.changed?.[collection.name] ?? {};
            const hashes = new Map<string, string>();
            const entries: Record<string, { hash: string; at: number }> = {};
            for (const item of items) {
                const key = collection.key(item);
                const current = hashOf(collection, item);
                hashes.set(key, current);
                if (!rawDirty[collection.name].dirty.has(key)) {
                    continue;
                }
                if (before[key]?.hash === current) {
                    entries[key] = before[key];
                } else if (firstRun) {
                    // Changed before this session and no time was kept: unknown, so it never beats a server row
                    entries[key] = { hash: current, at: before[key]?.at ?? 0 };
                } else {
                    entries[key] = { hash: current, at: seen[collection.name]?.get(key) === current ? before[key]?.at ?? 0 : now };
                }
            }
            seen[collection.name] = hashes;
            next[collection.name] = entries;
        }
        seenHashes.current = seen;
        if (JSON.stringify(next) !== JSON.stringify(meta.changed ?? {})) {
            setMeta((previous) => ({ ...previous, changed: next }));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rawDirty]);

    const signature = useMemo(() => {
        const parts: string[] = [];
        for (const { collection, items } of tracked) {
            const { dirty: keys, deleted } = dirty[collection.name];
            items.forEach((item) => keys.has(collection.key(item)) && parts.push(`${collection.name}:${collection.key(item)}:${hashOf(collection, item)}`));
            deleted.forEach((key) => parts.push(`${collection.name}:${key}:deleted`));
        }
        return parts.join('|');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [dirty]);

    const sync = useCallback(async (push: boolean, listing: tListing = 'server'): Promise<iSyncReport> => {
        const report: iSyncReport = { ok: false, pushed: 0, pulled: 0, removed: 0, overwritten: 0, failed: 0 };
        if (running.current || !rendered.current) {
            queued.current ||= push;
            return { ...report, busy: true };
        }
        running.current = true;
        const wasOffline = latest.current.status === 'offline';
        setStatus('syncing');

        const { options: current, meta: snapshotMeta } = latest.current;
        const { items, context } = current.read();
        // The collections that were synced, if a later one fails the writes of these must not be forgotten
        const finished: tResults = {};

        try {
            // What the collections saved so far ended up as, later ones look up the server ids of their relations here
            const done: Record<string, tSynced> = {};
            const results: tResults = {};
            const stampOf = (name: string, key: string) => snapshotMeta.changed?.[name]?.[key]?.at ?? 0;
            let protect = false;
            for (const collection of current.collections) {
                const syncOptions: iSyncOptions = {
                    changedAt: (item) => current.changedAtOf?.(collection.name, item, stampOf) || stampOf(collection.name, collection.key(item)),
                    isIntentionalDelete: (key) => current.isIntentionalDelete?.(collection.name, key) ?? false,
                    isExpendable: (item) => current.isExpendable?.(collection.name, item) ?? false,
                    trustStamps: current.trustStamps,
                    protect,
                };
                const result = await syncCollection(
                    collection,
                    items[collection.name] ?? [],
                    snapshotMeta.synced[collection.name] ?? {},
                    snapshotMeta.seed[collection.name] ?? {},
                    push,
                    done,
                    listing,
                    syncOptions,
                );
                protect ||= !!collection.guard && result.guarded;
                done[collection.name] = result.synced;
                finished[collection.name] = result;
                results[collection.name] = result;
                if (result.lost.length > 0) {
                    current.onConflict?.(collection.name, result.lost);
                }
            }

            current.apply(results, context);

            const nextMeta = emptyMeta(current.version, current.collections);
            nextMeta.changed = latest.current.meta.changed;
            for (const { name } of current.collections) {
                nextMeta.synced[name] = results[name].synced;
                // A placeholder that is synced (or gone) is no placeholder anymore
                nextMeta.seed[name] = Object.fromEntries(
                    Object.entries(snapshotMeta.seed[name] ?? {}).filter(([key]) => !(key in results[name].synced)),
                );
                report.pushed += results[name].pushed;
                report.pulled += results[name].pulled;
                report.removed += results[name].removed;
                report.overwritten += results[name].overwritten;
                report.failed += results[name].failed;
                report.lost = (report.lost ?? 0) + results[name].lost.length;
                report.guarded ||= results[name].guarded;
            }
            setMeta(nextMeta);
            // A sync that was queued starts before the next render, it must not begin with the meta this one began with
            latest.current.meta = nextMeta;
            rendered.current = false;
            setStatus('idle');

            const succeeded = { ...report, ok: true };
            current.onSync?.(succeeded, { recovered: wasOffline });
            return succeeded;
        } catch (error) {
            // Rows that were created or deleted on the server stay known, or they would come back as strangers
            // and rows deleted here would not be deleted there
            const partial = emptyMeta(current.version, current.collections);
            partial.seed = snapshotMeta.seed;
            partial.changed = latest.current.meta.changed;
            for (const { name } of current.collections) {
                const synced = { ...snapshotMeta.synced[name] };
                const result = finished[name];
                result?.pushedKeys.forEach((key) => (synced[key] = result.synced[key]));
                result?.removedKeys.forEach((key) => delete synced[key]);
                partial.synced[name] = synced;
            }
            setMeta(partial);
            latest.current.meta = partial;
            setStatus('offline');
            const failed = { ...report, error: error instanceof Error ? error.message : String(error) };
            current.onSync?.(failed, { recovered: false });
            return failed;
        } finally {
            running.current = false;
            // After a successful sync the effect below runs it, once the state is rendered
            if (queued.current && rendered.current) {
                queued.current = false;
                void sync(true);
            }
        }
    }, []);

    useEffect(() => {
        rendered.current = true;
        if (queued.current && !running.current) {
            queued.current = false;
            void sync(true);
        }
    });

    // On start and when the connection returns. Manual only pulls, nothing is sent without save()
    useEffect(() => {
        const full = () => void sync(mode === 'auto');
        let release: ReturnType<typeof setTimeout> | undefined;
        if (mode === 'manual' || isOnline()) {
            // What was stored on the device may be old: it is not usable before the first sync, but a server that does not answer must not lock it
            if (latest.current.options.consistency?.enabled && latest.current.options.consistency.block !== false) {
                setOutOfSync(true);
                release = setTimeout(() => setOutOfSync(false), STARTUP_BLOCK_MS);
                void sync(mode === 'auto').finally(() => {
                    clearTimeout(release);
                    setOutOfSync(false);
                });
            } else {
                full();
            }
        }
        const goOffline = () => mode === 'auto' && setStatus('offline');
        const onVisible = () => {
            if (mode !== 'auto') {
                return;
            }
            if (document.visibilityState === 'visible') {
                if (refreshOnVisible) full();
            } else {
                flush();
            }
        };
        // Timers of a page in the background are paused or killed, send what is waiting before it goes
        const flush = () => {
            if (mode === 'auto' && latest.current.unsaved > 0 && isOnline()) {
                waitingSince.current = null;
                void sync(true, listing);
            }
        };
        window.addEventListener('online', full);
        window.addEventListener('offline', goOffline);
        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('pagehide', flush);
        return () => {
            clearTimeout(release);
            window.removeEventListener('online', full);
            window.removeEventListener('offline', goOffline);
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('pagehide', flush);
            // The app is taken down while changes are waiting
            flush();
        };
    }, [mode, sync, listing, refreshOnVisible]);

    // Auto: changes go out shortly after they were made, without asking the server first
    useEffect(() => {
        if (!signature) {
            waitingSince.current = null;
        }
        if (mode !== 'auto' || !signature || status !== 'idle' || signature === failedSignature.current) {
            return;
        }
        waitingSince.current ??= Date.now();
        const delay = Math.min(pushDelay, Math.max(0, waitingSince.current + maxPushDelay - Date.now()));
        const timer = setTimeout(async () => {
            waitingSince.current = null;
            const report = await sync(true, listing);
            if (report.busy) {
                return;
            }
            failedSignature.current = report.ok && report.failed === 0 ? null : signature;
            // Rows that were changed or deleted elsewhere are settled by asking the server
            if (report.ok && report.failed > 0 && listing === 'known') {
                void sync(true);
            }
        }, delay);
        return () => clearTimeout(timer);
    }, [mode, signature, status, sync, pushDelay, maxPushDelay, listing]);

    // Auto: no internet or no backend, look again from time to time
    useEffect(() => {
        if (mode !== 'auto' || status !== 'offline') {
            return;
        }
        const timer = setInterval(() => isOnline() && void sync(true), RETRY_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [mode, status, sync]);

    const save = useCallback(() => sync(true), [sync]);

    // Another client wrote to the server: the sync that fetches it runs while outOfSync is true
    const [outOfSync, setOutOfSync] = useState(false);
    const checking = useRef(false);
    // What the server looked like when it last differed. The same state is not synced again and again, for the case
    // that rows exist on the server which a sync cannot take over
    const handledSignature = useRef<string | null>(null);

    // `blockAtOnce`: the app is blocked while the server is asked, not only once it is known to differ. For coming back
    // to the app, where what is on screen may be outdated and must not be edited meanwhile
    const check = useCallback(async (blockAtOnce = false) => {
        const { options: current, meta: known } = latest.current;
        const consistency = current.consistency;
        if (!consistency?.enabled || running.current || checking.current || !isOnline()) {
            return;
        }
        checking.current = true;
        let blocked = false;
        let release: ReturnType<typeof setTimeout> | undefined;
        const block = consistency.block !== false;
        if (blockAtOnce && block) {
            blocked = true;
            setOutOfSync(true);
            // A server that does not answer must not lock the app
            release = setTimeout(() => setOutOfSync(false), STARTUP_BLOCK_MS);
        }
        try {
            const lists = await Promise.all(
                consistency.collections.map((collection) => collection.api.fetchAll<tServerRow>({ fields: ['rev'] })),
            );
            // A sync that ran meanwhile has made the meta newer than what was listed
            if (running.current || latest.current.meta !== known) {
                return;
            }
            const signature: string[] = [];
            const differs = consistency.collections.some((collection, index) => {
                const revs = new Map(Object.values(known.synced[collection.name] ?? {}).map((entry) => [entry.id, entry.rev]));
                const rows = lists[index].data;
                signature.push(...rows.map((row) => `${collection.name}:${row.id}:${row.rev}`).sort());
                return rows.length !== revs.size || rows.some((row) => revs.get(row.id) !== row.rev);
            });
            const joined = signature.join('|');
            if (!differs) {
                handledSignature.current = null;
                return;
            }
            if (joined === handledSignature.current) {
                return;
            }
            handledSignature.current = joined;
            clearTimeout(release);
            if (block) {
                blocked = true;
                setOutOfSync(true);
            }
            // Only pulling: what another client changed is fetched, nothing of this device is sent or deleted from here. The
            // changes made here are saved by the automatic saving, which does not overwrite newer rows either
            await sync(false);
        } catch {
            // The server cannot be reached, the retry of the offline status takes over
        } finally {
            clearTimeout(release);
            if (blocked) {
                setOutOfSync(false);
            }
            checking.current = false;
        }
    }, [sync]);

    const consistencyEnabled = !!options.consistency?.enabled;
    const blocking = options.consistency?.block !== false;
    const checkInterval = options.consistency?.interval ?? CHECK_INTERVAL_MS;
    useEffect(() => {
        if (!consistencyEnabled || !blocking) {
            setOutOfSync(false);
        }
        if (!consistencyEnabled) {
            return;
        }
        // Since when the app was out of sight or out of focus
        let awaySince: number | null = document.visibilityState === 'visible' ? null : Date.now();
        const leave = () => (awaySince ??= Date.now());
        const whenVisible = () => {
            if (document.visibilityState !== 'visible') {
                leave();
                return;
            }
            const away = awaySince !== null && Date.now() - awaySince > AWAY_BLOCK_AFTER_MS;
            awaySince = null;
            void check(away);
        };
        const timer = setInterval(() => document.visibilityState === 'visible' && void check(), checkInterval);
        document.addEventListener('visibilitychange', whenVisible);
        window.addEventListener('focus', whenVisible);
        window.addEventListener('blur', leave);
        window.addEventListener('online', whenVisible);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', whenVisible);
            window.removeEventListener('focus', whenVisible);
            window.removeEventListener('blur', leave);
            window.removeEventListener('online', whenVisible);
        };
    }, [consistencyEnabled, blocking, checkInterval, check]);

    return { dirty, meta, outOfSync, save, status, unsavedCount };
};

export type { iAutoOptions, iConsistencyOptions, iSyncInfo, iSyncMeta, iSyncReport, iTracked, iUseSyncOptions, tSyncMode, tSyncStatus };

export default useSync;