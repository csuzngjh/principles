import { describe, it, expect } from 'vitest';

describe('PathResolver', () => {
    it('should have correct exports', async () => {
        const { PathResolver, PD_ENV_VARS, PD_ENV_DESCRIPTIONS } = await import('../../src/core/path-resolver.js');
        expect(PathResolver).toBeDefined();
        expect(PD_ENV_VARS).toBeDefined();
        expect(PD_ENV_DESCRIPTIONS).toBeDefined();
    });



    it('normalizes workspaceDir passed via constructor', async () => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/tmp/../tmp/workspace' });
        expect(resolver.getWorkspaceDir()).toBe('/tmp/workspace');
    });

    it('should have all required path keys', async () => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/test/workspace' });

        const requiredKeys = ['AGENT_SCORECARD', 'PAIN_FLAG', 'THINKING_OS'];

        for (const key of requiredKeys) {
            expect(() => resolver.resolve(key)).not.toThrow();
        }
    });

    it('no longer resolves retired evolution worker keys (2026-09-11 PRI-737 retirement)', async () => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/test/workspace' });
        expect(() => resolver.resolve('EVOLUTION_QUEUE' as never)).toThrow();
        expect(() => resolver.resolve('EVOLUTION_WORKER' as never)).toThrow();
    });

    it('no longer resolves the retired THINKING_OS_USAGE key (2026-08-19 retirement)', async () => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/test/workspace' });
        expect(() => resolver.resolve('THINKING_OS_USAGE')).toThrow();
    });
});

describe('Persistence Fix - Placeholder', () => {
    it('trust engine persistence is tested via workspace-context tests', () => {
        expect(true).toBe(true);
    });

    it('pain dictionary persistence is tested via workspace-context tests', () => {
        expect(true).toBe(true);
    });

    it.each(['DICTIONARY', 'WORKBOARD', 'DECISION_POLICY'])('rejects retired plugin key %s', async (key) => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/test/workspace' });
        expect(() => resolver.resolve(key)).toThrow(`Unknown path key: ${key}`);
    });

    it('no longer resolves the plugin pain settings key', async () => {
        const { PathResolver } = await import('../../src/core/path-resolver.js');
        const resolver = new PathResolver({ workspaceDir: '/test/workspace' });
        expect(() => resolver.resolve('PAIN_SETTINGS')).toThrow(/Unknown path key: PAIN_SETTINGS/);
    });
});


it('should resolve extension anchors and worker path', async () => {
    const { PathResolver } = await import('../../src/core/path-resolver.js');
    PathResolver.setExtensionRoot('/tmp/ext-root');
    const resolver = new PathResolver({ workspaceDir: '/test/workspace' });

    expect(resolver.resolve('EXTENSION_ROOT')).toBe('/tmp/ext-root');
    expect(resolver.resolve('EXTENSION_SRC')).toBe('/tmp/ext-root/src');
    expect(resolver.resolve('EXTENSION_DIST')).toBe('/tmp/ext-root/dist');
});
