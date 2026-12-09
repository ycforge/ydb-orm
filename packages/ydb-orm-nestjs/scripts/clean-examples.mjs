import { rmSync } from 'node:fs';
rmSync('dist-examples', { recursive: true, force: true });
