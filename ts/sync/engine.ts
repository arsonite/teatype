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

// Utility
import hash from './hash';

// Types
import type { iCollection, tServerRow } from './types';

// What the server had when an entity was last synced: the local content hash, the server's rev and the server's
// entry id. The key of the entity is the key of this record.
type tSynced = Record<string, { hash: string; id: string; rev: number }>;

// Hashes of the first-run placeholder entities (welcome note, default settings), see syncCollection()
type tSeed = Record<string, string>;

interface iCollectionResult<L> {
    items: L[];
    synced: tSynced;
    pushedKeys: string[]; // What was written to the server and what was deleted there, to keep that even if a later step fails
    removedKeys: string[];
    pushed: number;
    pulled: number;
    removed: number;
    overwritten: number;
    failed: number;
    lost: L[]; // Local changes that were not sent because the server row is newer, the server version took their place
    guarded: boolean; // The sync took many missing entities for a lost state: they were restored instead of deleted
}

// What the sync needs to know besides the data
interface iSyncOptions {
    // When the local change of an entity was made. A changed entity does not overwrite a server row that was written later
    changedAt?: (item: object) => number;
    // Deletions the user did on purpose: only those are sent when many entities are missing at once
    isIntentionalDelete?: (key: string) => boolean;
    // Entities that may be gone on the server without it being suspicious (e.g. the ones in a trash, they get deleted there)
    isExpendable?: (item: object) => boolean;
    // An earlier collection took its missing entities for a lost state, so the ones of the children are restored as well
    protect?: boolean;
    // A hash that differs says nothing without a recorded local edit (changedAt 0): app updates and normalizing on load change hashes of
    // untouched entities. Such an entity counts as unchanged, the server wins. Needs changedAt to be filled for real edits
    trustStamps?: boolean;
}

type tStep<L> = { key: string; item?: L; step: 'keep' | 'pull' | 'push' };

// 'server': the server is asked what it has, so changes made elsewhere are found.
// 'known': what the last sync left is taken as what the server has, nothing is asked. For pushing a few edits
// right away, a row that was changed or deleted elsewhere makes its write fail and is settled by the next full sync.
type tListing = 'known' | 'server';

type tPayload = Record<string, string | number | boolean | null>;

type tPush<L> = { kind: 'push'; key: string; item: L; row?: tServerRow; payload: tPayload; rev: number };
type tDelete = { kind: 'delete'; key: string; row: tServerRow };
type tOp<L> = tPush<L> | tDelete;

const PULL_ONE_BY_ONE_LIMIT = 5;
const REQUESTS_AT_ONCE = 16;
const BULK_SIZE = 200;
const BULK_REQUESTS_AT_ONCE = 4;

// Set once a server answered that it has no bulk route (older backend), from then on everything is sent one by one
let bulkMissing = false;

// Items are replaced, never mutated, so the hash only has to be computed once per object
const hashCache = new WeakMap<object, string>();

const hashOf = <L extends object>(collection: iCollection<L>, item: L): string => {
    let value = hashCache.get(item);
    if (value === undefined) {
        value = hash(JSON.stringify(collection.toRow(item)));
        hashCache.set(item, value);
    }
    return value;
};

// A sliding window: a slow request holds up only its own slot, not a whole batch
const inParallel = async <T, R>(list: T[], work: (entry: T) => Promise<R>, size = REQUESTS_AT_ONCE): Promise<R[]> => {
    const results = new Array<R>(list.length);
    let next = 0;
    const worker = async () => {
        while (next < list.length) {
            const index = next++;
            results[index] = await work(list[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(size, list.length) }, worker));
    return results;
};

const isNotFound = (error: unknown): boolean => (error as { status?: number }).status === 404;

const isMissingRoute = (error: unknown): boolean => [404, 405].includes((error as { status?: number }).status ?? 0);

// How many entities that vanish (from an empty server) or are deleted in one sync make the sync suspicious: at least 3, and a quarter of what is known for deletions
const GUARD_MIN = 3;
const GUARD_SHARE = 0.25;

// Local-only view of what a save would send: changed or never synced entities, and keys deleted since the last sync
const findDirty = <L extends object>(
    collection: iCollection<L>,
    items: L[],
    synced: tSynced,
    seed: tSeed,
    isUnedited?: (key: string) => boolean, // Synced entities without a recorded edit are clean whatever their hash says
): { dirty: Set<string>; deleted: string[] } => {
    const dirty = new Set<string>();
    const present = new Set<string>();
    for (const item of items) {
        const key = collection.key(item);
        const current = hashOf(collection, item);
        present.add(key);
        if (synced[key]?.hash !== current && seed[key] !== current && !(synced[key] && isUnedited?.(key))) {
            dirty.add(key);
        }
    }
    return { dirty, deleted: Object.keys(synced).filter((key) => !present.has(key)) };
};

/**
 * Compares the local items with the server rows of one model. Throws if the server cannot be reached.
 * `parents` holds the synced records of the collections saved before this one, to swap the keys in relation
 * fields for server ids and back.
 *
 * - local entity unchanged since the last sync: the server wins (changed or deleted elsewhere)
 * - local entity changed or never synced: pushed if `push`, otherwise kept as it is
 * - server row without local entity: new from elsewhere if never synced here, otherwise it was deleted locally
 * - local entity unchanged and gone from the server: deleted or replaced elsewhere, it is dropped (only a server without
 *   any row of the collection counts as lost data, then the entities are sent again)
 * - an unchanged first-run placeholder is dropped as soon as the server has data of its own
 *
 * With listing 'known' nothing is pulled and the server is only written to.
 *
 * Saving is last-write-wins: a changed local entity overwrites a row changed elsewhere (counted in `overwritten`).
 * The server creates the entry ids, the synced record is what ties a local key to its id.
 */
const syncCollection = async <L extends object>(
    collection: iCollection<L>,
    items: L[],
    synced: tSynced,
    seed: tSeed,
    push: boolean,
    parents: Record<string, tSynced>,
    listing: tListing = 'server',
    options: iSyncOptions = {},
): Promise<iCollectionResult<L>> => {
    const keyOfId = new Map(Object.entries(synced).map(([key, known]) => [known.id, key]));

    // Server rows by the key of the local entity they belong to, rows known from an earlier sync come first
    const remote = new Map<string, tServerRow>();
    if (listing === 'known') {
        for (const [key, known] of Object.entries(synced)) {
            remote.set(key, { id: known.id, rev: known.rev } as tServerRow);
        }
    } else {
        // Only ids and revs are listed, full rows are fetched for the entities that need pulling
        const rows = await collection.api.fetchAll<tServerRow>({ fields: ['rev', ...(collection.listFields ?? [])] });
        const knownFirst = [...rows.data].sort((a, b) => Number(keyOfId.has(b.id)) - Number(keyOfId.has(a.id)));
        for (const row of knownFirst) {
            const key = keyOfId.get(row.id) ?? collection.slot?.(row) ?? row.id;
            if (!remote.has(key)) {
                remote.set(key, row);
            }
        }
    }

    const relations = Object.entries(collection.relations ?? {});
    const parentKeys = new Map<string, Map<string, string>>();
    const toServerId = (parent: string, key: string): string => {
        // An entity of the own collection (folder in folder) is known as soon as it was saved in this run
        const id = (parent === collection.name ? nextSynced : parents[parent])?.[key]?.id;
        if (!id) {
            throw new Error(`${parent} "${key}" is not on the server`);
        }
        return id;
    };
    const toLocalKey = (parent: string, id: string): string => {
        if (!parentKeys.has(parent)) {
            parentKeys.set(
                parent,
                new Map(
                    Object.entries((parent === collection.name ? synced : parents[parent]) ?? {}).map(([key, known]) => [
                        known.id,
                        key,
                    ]),
                ),
            );
        }
        return parentKeys.get(parent)?.get(id) ?? id;
    };

    const nextSynced: tSynced = { ...synced };
    const plan: tStep<L>[] = [];
    const toDelete: [string, tServerRow][] = [];
    const localKeys = new Set<string>();
    const lost: L[] = [];
    let overwritten = 0;

    // Many entities that are gone on one side at once are not what a user does, it is a state that is lost or outdated:
    // - unchanged here, and the server has nothing of the collection at all: the server was wiped, they are sent again
    //   instead of dropped here. A server that has other rows is not wiped: entities missing there were deleted or
    //   replaced elsewhere, sending the old ones again would bring back what was removed (duplicates of old notes)
    // - on the server, missing here: this device is outdated, they are pulled instead of deleted there
    // Deletions the user did on purpose (isIntentionalDelete) are always sent
    const intentional = (key: string): boolean => options.isIntentionalDelete?.(key) ?? false;
    // Unchanged since the last sync, by hash or (with trustStamps) because no edit of it was ever recorded
    const unchangedSince = (item: L): boolean => {
        const known = synced[collection.key(item)];
        return !!known && (known.hash === hashOf(collection, item) || (!!options.trustStamps && (options.changedAt?.(item) ?? 0) === 0));
    };
    const itemKeys = new Set(items.map((item) => collection.key(item)));
    const vanished = listing === 'server'
        ? items.filter((item) => {
              return (
                  unchangedSince(item) &&
                  !remote.has(collection.key(item)) &&
                  !options.isExpendable?.(item)
              );
          }).length
        : 0;
    const missingHere = push
        ? [...remote.keys()].filter((key) => synced[key] && !itemKeys.has(key) && !intentional(key)).length
        : 0;
    const limit = Math.max(GUARD_MIN, Math.ceil(Object.keys(synced).length * GUARD_SHARE));
    const guarded =
        !!options.protect ||
        (!!collection.guard && ((remote.size === 0 && vanished >= GUARD_MIN) || missingHere >= limit));

    for (const item of items) {
        const key = collection.key(item);
        const current = hashOf(collection, item);
        const known = synced[key];
        const row = remote.get(key);
        localKeys.add(key);

        if (known && unchangedSince(item)) {
            if (!row) {
                if (guarded && !options.isExpendable?.(item)) {
                    delete nextSynced[key]; // Unknown to the server again: sent as new
                    plan.push({ key, item, step: push ? 'push' : 'keep' });
                } else {
                    delete nextSynced[key];
                }
            } else {
                if (row.rev === known.rev && known.hash !== current) {
                    nextSynced[key] = { ...known, hash: current }; // Nothing was edited, this is the baseline now
                }
                plan.push({ key, item, step: row.rev === known.rev ? 'keep' : 'pull' });
            }
        } else if (seed[key] === current && remote.size > 0) {
            localKeys.delete(key); // The server row for the same thing (settings, presets) is then pulled as new
            continue;
        } else if (push) {
            if (known && row && row.rev !== known.rev) {
                // Written elsewhere since the last sync: only a change that was made after that overwrites it
                if ((options.changedAt?.(item) ?? 0) <= row.rev) {
                    lost.push(item);
                    plan.push({ key, step: 'pull' });
                    continue;
                }
                overwritten++;
            }
            plan.push({ key, item, step: 'push' });
        } else {
            plan.push({ key, item, step: 'keep' });
        }
    }

    for (const [key, row] of remote) {
        if (localKeys.has(key)) {
            continue;
        }
        if (!synced[key]) {
            plan.push({ key, step: 'pull' });
        } else if (push) {
            if (guarded && !intentional(key)) {
                plan.push({ key, step: 'pull' }); // This device does not know it anymore, the server still has it
            } else {
                toDelete.push([key, row]);
            }
        }
    }

    // A child needs the server id of its parent: entities pointing to their own collection are saved parents first, one by one
    const selfFields = relations.filter(([, parent]) => parent === collection.name).map(([field]) => field);
    const relationFields = new Set(relations.map(([field]) => field));
    if (selfFields.length > 0) {
        const parentOf = new Map(plan.map(({ key, item }) => [key, item ? String(collection.toRow(item)[selfFields[0]] ?? '') : '']));
        const depthOf = (key: string): number => {
            let depth = 0;
            for (let up = parentOf.get(key); up && depth < 100; up = parentOf.get(up)) {
                depth++;
            }
            return depth;
        };
        plan.sort((a, b) => depthOf(a.key) - depthOf(b.key));
    }

    const pullIds = plan.filter((entry) => entry.step === 'pull').map((entry) => (remote.get(entry.key) as tServerRow).id);
    const pulledRows = new Map<string, tServerRow>();
    if (pullIds.length > 0) {
        const options = { includeRelations: true };
        const fetched =
            pullIds.length > PULL_ONE_BY_ONE_LIMIT
                ? (await collection.api.fetchAll<tServerRow>(options)).data
                : (
                    await inParallel(pullIds, async (id) => {
                        try {
                            return (await collection.api.fetchOne<tServerRow>(id, options)).data;
                        } catch (error) {
                            if (isNotFound(error)) {
                                return undefined; // Deleted on the server between listing and fetching
                            }
                            throw error;
                        }
                    })
                ).filter((row): row is tServerRow => row !== undefined);
        for (const row of fetched) {
            pulledRows.set(row.id, row);
        }
    }

    const ops: tOp<L>[] = [];
    const pushedKeys: string[] = [];
    const removedKeys: string[] = [];
    let pushed = 0;
    let pulled = 0;
    let removed = 0;
    let failed = 0;

    const work = async ({ key, item, step }: tStep<L>): Promise<L | undefined> => {
        if (step === 'keep') {
            return item;
        }

        if (step === 'pull') {
            const row = pulledRows.get((remote.get(key) as tServerRow).id);
            if (!row) {
                delete nextSynced[key];
                return undefined;
            }
            const local = { ...row };
            for (const [field, parent] of relations) {
                if (typeof local[field] === 'string') {
                    local[field] = toLocalKey(parent, local[field] as string);
                }
            }
            const pulledItem = collection.fromRow(local, key);
            const itemKey = collection.key(pulledItem);
            if (itemKey !== key) {
                delete nextSynced[key]; // Entities whose key is made of their content
            }
            nextSynced[itemKey] = { hash: hashOf(collection, pulledItem), id: row.id, rev: row.rev };
            localKeys.add(itemKey);
            pulled++;
            return pulledItem;
        }

        const localItem = item as L;
        const rev = Date.now();
        try {
            const payload: tPayload = { ...collection.toRow(localItem), rev };
            const row = remote.get(key);
            for (const [field, parent] of relations) {
                if (field in payload) {
                    payload[field] = toServerId(parent, String(payload[field]));
                } else if (row) {
                    payload[field] = null; // A relation that is left out is unset on the server
                }
            }
            const op: tPush<L> = { kind: 'push', key, item: localItem, row, payload, rev };
            if (selfFields.length > 0) {
                await sendOne(op); // Parents first, so no batching
            } else {
                ops.push(op);
            }
        } catch {
            failed++; // Stays dirty, the next save tries again
        }
        return localItem;
    };

    const settlePush = ({ key, item, payload, rev }: tPush<L>, stored: tServerRow): void => {
        // A server that runs older models drops the columns it does not know and still answers with success
        const dropped = Object.keys(payload).filter(
            (field) => payload[field] !== null && !relationFields.has(field) && !(field in stored),
        );
        nextSynced[key] = { hash: dropped.length > 0 ? '' : hashOf(collection, item), id: stored.id, rev };
        pushedKeys.push(key); // The row exists on the server now, it must stay known even if a later step fails, or the retry creates it again
        if (dropped.length > 0) {
            failed++;
            return;
        }
        pushed++;
    };

    const settleDelete = (key: string): void => {
        delete nextSynced[key];
        removedKeys.push(key);
        removed++;
    };

    const sendOne = async (op: tOp<L>): Promise<void> => {
        try {
            if (op.kind === 'delete') {
                await collection.api.delete(op.row.id);
                settleDelete(op.key);
            } else {
                const stored = (
                    op.row
                        ? await collection.api.update<tServerRow>(op.row.id, op.payload, { partial: true })
                        : await collection.api.create<tServerRow>(op.payload)
                ).data;
                settlePush(op, stored);
            }
        } catch {
            failed++;
        }
    };

    // Creates, updates and deletes of one chunk travel in one request, every item reports its own outcome
    const sendChunk = async (chunk: tOp<L>[]): Promise<void> => {
        if (!bulkMissing) {
            const creates = chunk.filter((op): op is tPush<L> => op.kind === 'push' && !op.row);
            const updates = chunk.filter((op): op is tPush<L> => op.kind === 'push' && !!op.row);
            const deletes = chunk.filter((op): op is tDelete => op.kind === 'delete');
            try {
                const { data } = await collection.api.bulk<tServerRow>({
                    create: creates.map((op) => op.payload),
                    update: updates.map((op) => ({ id: (op.row as tServerRow).id, data: op.payload })),
                    delete: deletes.map((op) => op.row.id),
                });
                const settle = <T extends tOp<L>>(list: T[], results: Array<{ ok: boolean; status?: number; data?: unknown }>, onOk: (op: T, data: unknown) => void) =>
                    list.forEach((op, index) => {
                        const result = results[index];
                        if (result?.ok) {
                            onOk(op, result.data);
                        } else if (op.kind === 'delete' && result?.status === 404) {
                            settleDelete(op.key); // Already gone
                        } else {
                            failed++;
                        }
                    });
                const pushOk = (op: tPush<L>, row: unknown) => settlePush(op, row as tServerRow);
                settle(creates, data.create, pushOk);
                settle(updates, data.update, pushOk);
                settle(deletes, data.delete, (op) => settleDelete(op.key));
                return;
            } catch (error) {
                if (!isMissingRoute(error)) {
                    failed += chunk.length; // Stays dirty, the next save tries again
                    return;
                }
                bulkMissing = true;
            }
        }
        await inParallel(chunk, sendOne);
    };

    const resolved = selfFields.length > 0 ? await inParallel(plan, work, 1) : await inParallel(plan, work);

    if (push) {
        ops.push(...toDelete.map(([key, row]): tDelete => ({ kind: 'delete', key, row })));
    }
    const chunks = Array.from({ length: Math.ceil(ops.length / BULK_SIZE) }, (_, index) => ops.slice(index * BULK_SIZE, (index + 1) * BULK_SIZE));
    await inParallel(chunks, sendChunk, BULK_REQUESTS_AT_ONCE);

    for (const key of Object.keys(nextSynced)) {
        if (!localKeys.has(key) && !remote.has(key)) {
            delete nextSynced[key];
        }
    }

    return {
        items: resolved.filter((item): item is L => item !== undefined),
        synced: nextSynced,
        pushedKeys,
        removedKeys,
        pushed,
        pulled,
        removed,
        overwritten,
        failed,
        lost,
        guarded,
    };
};

export type { iCollectionResult, iSyncOptions, tListing, tSeed, tSynced };

export { findDirty, hashOf, syncCollection };