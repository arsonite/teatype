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
import { useCallback, useMemo, useRef, useState } from 'react';

// Utility
import { mergeItems } from './merge';

// Types
import type { HSDBBaseAPI } from '../api';
import type { iCollection, tRow } from './types';

interface iRow {
    id: string;
}

interface iTable<T extends iRow> {
    rows: T[];
    add: (data: Omit<T, 'id'>) => T;
    addMany: (list: Omit<T, 'id'>[]) => T[];
    /** Rows that are always the latest, also inside a function that started before the last render */
    current: () => T[];
    /** Takes what a sync ended with, rows that were changed meanwhile stay as they are */
    merge: (snapshot: T[], result: T[]) => void;
    patch: (id: string, data: Partial<T>) => void;
    /** Swaps all rows for these, the rows keep their ids */
    replace: (list: T[]) => void;
    remove: (ids: string[]) => void;
}

/** Ids are made on the device, the server only gets to know them through the sync. Not randomUUID alone: it needs https. */
const newId = (): string => {
    if (typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/**
 * The rows of one table. They live here and on the device, useSync takes care of the server.
 * Rows are replaced when they change, never mutated, which is how the sync tells what changed.
 */
const useTable = <T extends iRow>(initial: T[]): iTable<T> => {
    const [rows, setRows] = useState<T[]>(initial);
    const latest = useRef<T[]>(initial);

    const update = useCallback((change: (rows: T[]) => T[]) => {
        latest.current = change(latest.current);
        setRows(latest.current);
    }, []);

    const addMany = useCallback(
        (list: Omit<T, 'id'>[]) => {
            const added = list.map((data) => ({ ...data, id: newId() }) as T);
            update((rows) => [...rows, ...added]);
            return added;
        },
        [update],
    );

    const add = useCallback((data: Omit<T, 'id'>) => addMany([data])[0], [addMany]);

    const patch = useCallback(
        (id: string, data: Partial<T>) => update((rows) => rows.map((row) => (row.id === id ? { ...row, ...data } : row))),
        [update],
    );

    const remove = useCallback((ids: string[]) => update((rows) => rows.filter((row) => !ids.includes(row.id))), [update]);

    const merge = useCallback(
        (snapshot: T[], result: T[]) => update((rows) => mergeItems((row) => row.id, rows, snapshot, result)),
        [update],
    );

    const replace = useCallback((list: T[]) => update(() => list), [update]);

    const current = useCallback(() => latest.current, []);

    return useMemo(() => ({ rows, add, addMany, current, merge, patch, remove, replace }), [rows, add, addMany, current, merge, patch, remove, replace]);
};

/**
 * `defaults` are the plain fields of the model in the order they are sent, a missing one is sent as its default.
 * `relations` point to the collection of the related rows, an unset one is left out.
 */
const defineCollection = <L extends iRow>(api: typeof HSDBBaseAPI, name: string, defaults: tRow, relations: Record<string, string> = {}): iCollection<L> => ({
    api,
    name,
    relations,
    key: (item) => item.id,
    fromRow: (row, key) => {
        const item: Record<string, unknown> = { id: key };
        for (const field of Object.keys(defaults)) {
            item[field] = row[field] ?? defaults[field];
        }
        for (const field of Object.keys(relations)) {
            if (typeof row[field] === 'string') {
                item[field] = row[field];
            }
        }
        return item as unknown as L;
    },
    toRow: (item) => {
        const source = item as unknown as Record<string, string | number | boolean | null | undefined>;
        const row: tRow = {};
        for (const field of Object.keys(defaults)) {
            row[field] = source[field] ?? defaults[field];
        }
        for (const field of Object.keys(relations)) {
            if (source[field]) {
                row[field] = source[field] as string;
            }
        }
        return row;
    },
});

export type { iRow, iTable };
export { defineCollection, newId, useTable };
