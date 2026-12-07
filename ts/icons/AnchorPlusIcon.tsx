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

// A ship's anchor with a plus: link words to an anchor note
const AnchorPlusIcon = () => (
    <svg viewBox='0 0 24 24' width='1em' height='1em' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden='true'>
        <circle cx='11' cy='6' r='2.5' />
        <path d='M11 8.5V22' />
        <path d='M4 13H2a9 9 0 0 0 18 0h-2' />
        <path d='M20 1.5v5M17.5 4h5' />
    </svg>
);

export default AnchorPlusIcon;

export { AnchorPlusIcon };
