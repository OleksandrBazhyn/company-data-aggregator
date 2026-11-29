import { parseEnv } from './env.js';

describe('parseEnv', () => {
    it('uses defaults when variables are missing', () => {
        expect(parseEnv({})).toEqual({ NODE_ENV: 'production', PORT: 3000 });
    });

    it('coerces PORT from string to number', () => {
        expect(parseEnv({ PORT: '4000' }).PORT).toBe(4000);
    });

    it('accepts NODE_ENV=test', () => {
        expect(parseEnv({ NODE_ENV: 'test' }).NODE_ENV).toBe('test');
    });

    it('drops unknown variables', () => {
        expect(parseEnv({ PATH: '/usr/bin', SECRET: 'x' })).not.toHaveProperty('SECRET');
    });

    it('returns a frozen object', () => {
        expect(Object.isFrozen(parseEnv({}))).toBe(true);
    });

    it('throws on invalid NODE_ENV and names the variable', () => {
        expect(() => parseEnv({ NODE_ENV: 'invalid' })).toThrow(/NODE_ENV/);
    });

    it.each(['abc', '-1', '3.5', '0', '65536'])('throws on invalid PORT %p', (port) => {
        expect(() => parseEnv({ PORT: port })).toThrow(/PORT/);
    });

    it('does not leak the rejected value into the error message', () => {
        let error: Error | undefined;
        try {
            parseEnv({ NODE_ENV: 'super-secret-value' });
        } catch (e) {
            error = e as Error;
        }

        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toContain('NODE_ENV');
        expect(error?.message).not.toContain('super-secret-value');
    });
});
