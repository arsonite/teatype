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

// Speech to text on the device with Whisper models, in a worker. Import it as @teatype/toolkit/speech (it is not in the index
// on purpose: bundling it adds the worker to an app). In dev Vite serves the worker as a file of its own, so the folder of
// the toolkit has to be in server.fs.allow of the app (see lockkliye/vite.config.ts).
//
//     const engine = createSpeechEngine({ base: { label: 'Quality', repo: 'Xenova/whisper-base.en', size: 'about 80 MB' } });
//     await engine.load('base', setPercent);
//     const text = await engine.transcribe(samples, 'base'); // 16 kHz mono, see ./microphone

import { isModelCached, removeCachedModel, type iTeaModel } from './models';

interface iSpeechEngine<K extends string> {
    models: Record<K, iTeaModel>;
    /** Whether every one of the models is on the device already */
    isDownloaded: (ids: K | K[]) => Promise<boolean>;
    /** Downloads (if need be) and starts the models one after the other, progress in percent over all of them */
    load: (ids: K | K[], progress?: (percent: number) => void) => Promise<void>;
    /** 16 kHz mono samples to text */
    transcribe: (audio: Float32Array, id: K) => Promise<string>;
    /** Removes the files of one model from the device; the others stay */
    remove: (id: K) => Promise<void>;
}

interface iWorkerMessage<K extends string> {
    type: string;
    percent?: number;
    id?: number;
    text?: string;
    message?: string;
    model?: K;
}

const listOf = <K extends string>(ids: K | K[]): K[] => (Array.isArray(ids) ? ids : [ids]);

const createSpeechEngine = <K extends string>(models: Record<K, iTeaModel>): iSpeechEngine<K> => {
    let worker: Worker | null = null;
    const ready = new Set<K>();
    let nextId = 1;
    const pending = new Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>();
    const waiters = new Map<K, { resolve: () => void; reject: (error: Error) => void }>();
    let onProgress: ((percent: number) => void) | null = null;

    const ensureWorker = (): Worker => {
        if (worker) return worker;
        worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent) => {
            const message = event.data as iWorkerMessage<K>;
            if (message.type === 'progress') onProgress?.(message.percent ?? 0);
            else if (message.type === 'ready' && message.model) {
                ready.add(message.model);
                waiters.get(message.model)?.resolve();
                waiters.delete(message.model);
            } else if (message.type === 'result' && message.id !== undefined) {
                pending.get(message.id)?.resolve(message.text ?? '');
                pending.delete(message.id);
            } else if (message.type === 'error') {
                const error = new Error(message.message);
                if (message.id !== undefined) {
                    pending.get(message.id)?.reject(error);
                    pending.delete(message.id);
                } else if (message.model) {
                    waiters.get(message.model)?.reject(error);
                    waiters.delete(message.model);
                }
            }
        };
        return worker;
    };

    const loadOne = (id: K, progress?: (percent: number) => void): Promise<void> => {
        if (ready.has(id)) {
            progress?.(100);
            return Promise.resolve();
        }
        onProgress = progress ?? null;
        return new Promise((resolve, reject) => {
            waiters.set(id, { resolve, reject });
            ensureWorker().postMessage({ type: 'load', model: id, repo: models[id].repo });
        });
    };

    return {
        models,
        isDownloaded: async (ids) => {
            const results = await Promise.all(listOf(ids).map((id) => isModelCached(models[id].repo)));
            return results.every(Boolean);
        },
        load: async (ids, progress) => {
            const list = listOf(ids);
            for (let index = 0; index < list.length; index++) {
                await loadOne(list[index], (percent) => progress?.(Math.round((index * 100 + percent) / list.length)));
            }
        },
        transcribe: (audio, id) =>
            new Promise((resolve, reject) => {
                const requestId = nextId++;
                pending.set(requestId, { resolve, reject });
                ensureWorker().postMessage({ type: 'transcribe', id: requestId, model: id, repo: models[id].repo, audio }, [audio.buffer]);
            }),
        remove: async (id) => {
            // The worker may hold the model in memory, so it starts again when the next one is needed
            worker?.terminate();
            worker = null;
            ready.clear();
            const error = new Error('The model was removed');
            waiters.forEach(({ reject }) => reject(error));
            waiters.clear();
            pending.forEach(({ reject }) => reject(error));
            pending.clear();
            await removeCachedModel(models[id].repo);
        },
    };
};

export type { iSpeechEngine };
export { createSpeechEngine };
