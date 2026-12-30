import { configure } from '@testing-library/react';

// The first test of a file warms jsdom up: more than a second on a busy machine.
configure({ asyncUtilTimeout: 5000 });
