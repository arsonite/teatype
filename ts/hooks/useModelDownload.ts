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
import { useCallback, useEffect, useState } from 'react';

/** What the hook needs of an engine, e.g. the one of createSpeechEngine in @teatype/toolkit/speech */
interface iModelEngine<K extends string> {
    isDownloaded: (ids: K | K[]) => Promise<boolean>;
    load: (ids: K | K[], progress?: (percent: number) => void) => Promise<void>;
    remove: (id: K) => Promise<void>;
}

interface iModelDownload {
    /** null until it is known */
    downloaded: boolean | null;
    /** Percent while a download runs, otherwise null */
    progress: number | null;
    /** Resolves with whether it worked */
    download: () => Promise<boolean>;
    remove: () => Promise<void>;
}

/**
 * The state of one model on this device, for a settings row (see TeaModelRow): whether it is downloaded, the progress of a
 * download, and the actions to download and to remove it.
 */
const useModelDownload = <K extends string>(engine: iModelEngine<K>, id: K): iModelDownload => {
    const [downloaded, setDownloaded] = useState<boolean | null>(null);
    const [progress, setProgress] = useState<number | null>(null);

    const refresh = useCallback(() => void engine.isDownloaded(id).then(setDownloaded), [engine, id]);
    useEffect(refresh, [refresh]);

    const download = useCallback(async () => {
        setProgress(0);
        let ok = true;
        try {
            await engine.load(id, setProgress);
        } catch {
            ok = false;
        }
        setProgress(null);
        refresh();
        return ok;
    }, [engine, id, refresh]);

    const remove = useCallback(async () => {
        await engine.remove(id);
        refresh();
    }, [engine, id, refresh]);

    return { downloaded, progress, download, remove };
};

export type { iModelDownload, iModelEngine };
export { useModelDownload };
export default useModelDownload;
