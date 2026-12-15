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

type tImageType = 'image/jpeg' | 'image/png' | 'image/webp';

interface iShrinkOptions {
    /** Longest side in pixels */
    maxSize: number;
    quality?: number;
    /** What the picture is encoded as, it has to be one of the types of the HSDBRawFile attribute that stores it */
    type?: tImageType;
}

const load = (source: Blob): Promise<{ image: HTMLImageElement; release: () => void }> =>
    new Promise((resolve, reject) => {
        const url = URL.createObjectURL(source);
        const image = new Image();
        const release = () => URL.revokeObjectURL(url);
        image.onload = () => resolve({ image, release });
        image.onerror = () => {
            release();
            reject(new Error('The picture cannot be read'));
        };
        image.src = url;
    });

/** The picture scaled down and encoded as a data URL, the HSDB server turns it into a raw file when the row is synced */
const shrink = async (source: Blob, { maxSize, quality = 0.82, type = 'image/jpeg' }: iShrinkOptions): Promise<string> => {
    const { image, release } = await load(source);
    try {
        const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) {
            throw new Error('The picture cannot be read');
        }
        if (type === 'image/jpeg') {
            // A transparent PNG would turn black as a JPEG
            context.fillStyle = '#fff';
            context.fillRect(0, 0, canvas.width, canvas.height);
        }
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL(type, quality);
    } finally {
        release();
    }
};

/**
 * Where a picture is loaded from: the path the server keeps in the row (rawfiles/<attribute>/<hash>.<ext>), or the
 * data URL it still is on this device. `root` is the url of the HSDB api (<origin><base>/hsdb).
 */
const fileUrl = (root: string, image: string): string => (image.startsWith('rawfiles/') ? `${root}/${image}` : image);

export { fileUrl, shrink };
export type { iShrinkOptions, tImageType };
