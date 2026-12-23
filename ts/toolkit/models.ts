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

// The models that run on the device (transformers.js, onnxruntime-web): what the browser has of them already, and how to take
// them away again. Import it as @teatype/toolkit/models.

interface iTeaModel {
    /** Shown to the user */
    label: string;
    /** The repository on huggingface.co, e.g. Xenova/whisper-base.en */
    repo: string;
    /** Download size for the user, e.g. "about 80 MB" */
    size: string;
}

/** The Cache API storage where transformers.js keeps the files of the models */
const MODEL_CACHE = 'transformers-cache';

// The files of a repository are below .../<repo>/resolve/..., the slash keeps whisper-base from matching whisper-base.en
const belongsTo = (url: string, repo: string) => url.includes(`${repo}/`);

/** Whether the weights of the model are in the storage of the browser already (so no download is needed) */
const isModelCached = async (repo: string): Promise<boolean> => {
    try {
        if (!('caches' in window) || !(await caches.has(MODEL_CACHE))) return false;
        const keys = await (await caches.open(MODEL_CACHE)).keys();
        return keys.some((request) => belongsTo(request.url, repo) && request.url.endsWith('.onnx'));
    } catch {
        return false;
    }
};

/** Removes the files of one model from the browser; the others stay */
const removeCachedModel = async (repo: string): Promise<void> => {
    if (!('caches' in window)) return;
    const cache = await caches.open(MODEL_CACHE);
    const keys = await cache.keys();
    await Promise.all(keys.filter((request) => belongsTo(request.url, repo)).map((request) => cache.delete(request)));
};

export type { iTeaModel };
export { MODEL_CACHE, isModelCached, removeCachedModel };
