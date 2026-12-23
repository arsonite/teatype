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
import React from 'react';

// Components
import { TeaButton } from './input/TeaButton';

// Style
import './style/TeaModelRow.scss';

interface iTeaModelRowProps {
    label: string;
    /** For the button, e.g. "about 80 MB" */
    size?: string;
    /** null while it is not known yet */
    downloaded: boolean | null;
    /** Percent while a download runs, otherwise null */
    progress: number | null;
    onDownload: () => void;
    onRemove: () => void;
}

/**
 * One model that runs on the device in the settings of an app: the name, and a button to download it ahead of the first use
 * or to remove it again. The state comes from useModelDownload in @teatype/hooks.
 */
const TeaModelRow: React.FC<iTeaModelRowProps> = ({ label, size, downloaded, progress, onDownload, onRemove }) => (
    <div className='tea-model-row'>
        <span className='tea-model-row__label'>{label}</span>
        {progress !== null ? (
            <span className='tea-model-row__state'>{progress > 0 ? `Downloading ${progress}%` : 'Starting'}</span>
        ) : downloaded === null ? null : downloaded ? (
            <TeaButton onClick={onRemove}>Remove</TeaButton>
        ) : (
            <TeaButton onClick={onDownload}>{size ? `Download (${size})` : 'Download'}</TeaButton>
        )}
    </div>
);

export { TeaModelRow };
