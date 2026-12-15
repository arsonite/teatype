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

/*
 * Local-first sync of IndexedDB collections with an HSDB backend.
 * useSync({ mode: 'manual' }): pulls on open and reconnect, pushes only when save() is called.
 * useSync({ mode: 'auto' }): works offline, pushes every change by itself and syncs on reconnect (tickfit, and lockkliye
 *   once the editing paused). `auto` tunes it: pushDelay (idle time), maxPushDelay, listing and refreshOnVisible.
 * `consistency` asks the server for the revs of some collections from time to time: if another client changed them, a sync runs
 *   and `outOfSync` is true meanwhile (lockkliye blurs the app so nothing is edited on an outdated state).
 * Pair it with createLocalStore + usePersist for the device copy, mergeItems for applying results, TeaSyncStatus for the UI.
 */

export { findDirty, hashOf, syncCollection } from './engine';
export type { iCollectionResult, iSyncOptions, tListing, tSeed, tSynced } from './engine';
export { loadIdentity, scopedName } from './identity';
export type { iIdentity } from './identity';
export { createLocalStore } from './localStore';
export type { iLocalStore } from './localStore';
export { mergeItems } from './merge';
export type { iCollection, tAnyCollection, tRow, tServerRow } from './types';
export { default as useSync } from './useSync';
export type { iAutoOptions, iConsistencyOptions, iSyncInfo, iSyncMeta, iSyncReport, iTracked, iUseSyncOptions, tSyncMode, tSyncStatus } from './useSync';
export { usePersist } from './usePersist';
export { defineCollection, newId, useTable } from './table';
export type { iRow, iTable } from './table';
