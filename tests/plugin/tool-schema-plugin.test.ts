import { describe, it, expect } from 'vitest';
import { createToolSchemaPlugin, transformToolSource } from '../../src/plugin/tool-schema-plugin.js';

describe( 'tool-schema-plugin', () =>
{
    it( 'extracts JSON Schema parameters from execute arrow, method, and local interfaces', async () =>
    {
        const source = `
interface ReadArgs
{
    /** Path to read */
    path      : string
    maxLines? : number
    mode      : 'raw' | 'lines'
    tags?     : string[]
    meta?     : Record<string, boolean>
}

export const readFile = createTool( {
    name        : 'read_file',
    description : 'Read a file',
    execute     : async ( args: ReadArgs ) => args.path
} );

export const ping = new Tool( {
    name        : 'ping',
    description : 'Ping host',
    async execute( args: { host : string, retries? : Array<number> } ) { return args.host; }
} );

export const alreadyHasSchema = createTool( {
    name        : 'skip',
    description : 'Skip me',
    parameters  : { type : 'object', properties : {} },
    execute     : async ( args: { a : string } ) => args.a
} );
`;

        const res = await transformToolSource( source, { fileName : 'tools.ts' } );

        expect( res.transformed ).toBe( true );
        expect( res.code ).toContain( '"description":"Path to read"' );
        expect( res.code ).toContain( '"enum":["raw","lines"]' );
        expect( res.code ).toContain( '"required":["path","mode"]' );
        expect( res.code ).toContain( '"host":{"type":"string"}' );
        expect( res.code ).toContain( '"retries":{"type":"array","items":{"type":"number"}}' );
        // Does not duplicate existing parameters property.
        expect( res.code.match( /parameters\s*:/g ) ).toHaveLength( 3 );
    } );

    it( 'skips files without tool calls and filters by extension in Vite/unplugin wrapper', async () =>
    {
        const unchanged = await transformToolSource( 'export const x = 1;', { fileName : 'a.ts' } );

        expect( unchanged.transformed ).toBe( false );
        expect( unchanged.code ).toBe( 'export const x = 1;' );

        const plugin = createToolSchemaPlugin();

        expect( await plugin.transform( 'const x = createTool({});', 'file.css' ) ).toBeNull();
        expect( await plugin.transform( 'const x = 1;', 'file.ts' ) ).toBeNull();
        const transformed = await plugin.transform(
            "type Level = 1 | 2; type MaybeFlag = (boolean | null); const t = createTool({ name: 'a', description: 'b', execute: async (args: { q: string, level: Level, flag: MaybeFlag, mixed: string | number }) => args.q });",
            'file.ts'
        );

        expect( transformed?.code ).toContain( '"q":{"type":"string"}' );
        expect( transformed?.code ).toContain( '"enum":[1,2]' );
        expect( transformed?.code ).toContain( '"anyOf":[{"type":"boolean"},{"type":"null"}]' );
    } );
} );
