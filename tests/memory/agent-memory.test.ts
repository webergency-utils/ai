import { describe, it, expect } from 'vitest';
import { AgentMemory } from '../../src/memory/agent-memory.js';
import { Agent } from '../../src/agent/agent.js';
import { MemoryVectorStore } from '../../src/storage/vector.js';
import { createMockModel } from '../../src/testing/index.js';
import { InvalidInputError } from '../../src/core/error.js';
import type { EmbeddingProtocol } from '../../src/core/embeddings.js';

describe( '@webergency-utils/ai/memory', () =>
{
    it( 'remembers, deduplicates, recalls with decay/tags, expires, and prunes memories', async () =>
    {
        let clock = 1_000_000;
        const memory = new AgentMemory( { namespace : 'proj', halfLifeMs : 1_000, now : () => clock } );

        await expect( memory.remember( { content : '   ' } ) ).rejects.toThrow( InvalidInputError );

        const m1 = await memory.remember( { content : 'Use Allman braces everywhere', kind : 'procedural', tags : [ 'style' ], importance : 0.9 } );
        const m1Dup = await memory.remember( { content : '  use allman   braces everywhere ', tags : [ 'lint' ] } );

        expect( m1Dup.id ).toBe( m1.id );
        expect( m1Dup.tags ).toEqual( [ 'style', 'lint' ] );
        expect( m1Dup.accessCount ).toBe( 1 );

        await memory.remember( { content : 'Temporary build failure on Node 22', kind : 'episodic', ttlMs : 500 } );

        const recalled = await memory.recall( 'Allman braces style', { tags : [ 'style' ] } );

        expect( recalled[ 0 ]?.entry.id ).toBe( m1.id );
        expect( await memory.recall( 'anything', { limit : 0 } ) ).toEqual( [] );

        // Advance past TTL -> episodic entry expires and is pruned.
        clock += 1_000;
        expect( await memory.pruneExpired() ).toBe( 1 );
        expect( await memory.get( m1.id ) ).not.toBeNull();

        await memory.clear();
        expect( await memory.list() ).toEqual( [] );
    } );

    it( 'distills lessons via extractor or LanguageModel and injects them through asHooks()', async () =>
    {
        const memory = new AgentMemory();

        const distilledFromModel = await memory.distill(
            [ { role : 'user', content : 'Remember we deploy with Bun and Node 22' } ],
            {
                model : createMockModel( {
                    provider  : 'openai',
                    model     : 'gpt-4o',
                    responses : [
                        {
                            role         : 'assistant',
                            content      : JSON.stringify( [ { content : 'Deploy targets Bun and Node 22', kind : 'semantic', importance : 0.8 } ] ),
                            finishReason : 'stop',
                            raw          : {}
                        }
                    ]
                } )
            }
        );

        expect( distilledFromModel ).toHaveLength( 1 );

        let seenSystemPrompt = '';
        const agent = new Agent( {
            model : createMockModel( {
                provider : 'openai',
                model    : 'gpt-4o',
                handler  : ( req ) =>
                {
                    seenSystemPrompt = req.systemPrompt ?? '';

                    return { role : 'assistant', content : 'ok', finishReason : 'stop', raw : {} };
                }
            } ),
            hooks : memory.asHooks( { recallLimit : 3 } )
        } );

        await agent.run( 'What runtime do we deploy with?' );
        expect( seenSystemPrompt ).toContain( 'Deploy targets Bun and Node 22' );
    } );

    it( 'supports vectorStore + embeddingModel recall, extractor distill, non-JSON model distill, and forget', async () =>
    {
        const embeddingModel: EmbeddingProtocol = {
            provider : 'mock',
            model    : 'embed-1',
            async embed( input )
            {
                const list = Array.isArray( input ) ? input : [ input ];

                return {
                    model   : 'embed-1',
                    vectors : list.map( ( s ) => [ s.includes( 'cache' ) ? 1 : 0, s.includes( 'bun' ) ? 1 : 0, 0.5 ] ),
                    raw     : {}
                };
            }
        };
        const vectorStore = new MemoryVectorStore();
        const memory = new AgentMemory( { vectorStore, embeddingModel } );

        const e1 = await memory.remember( { content : 'Prompt cache saves tokens', kind : 'semantic' } );
        const recalled = await memory.recall( 'cache savings', { limit : 2 } );

        expect( recalled[ 0 ]?.entry.id ).toBe( e1.id );
        expect( await memory.forget( e1.id ) ).toBe( true );
        expect( await memory.forget( 'nonexistent' ) ).toBe( false );

        const extracted = await memory.distill( [ { role : 'user', content : 'hi' } ], {
            extractor : () => [ { content : 'extracted lesson' }, { content : '   ' } ]
        } );

        expect( extracted ).toHaveLength( 1 );

        const nonJson = await memory.distill( [ { role : 'user', content : 'hi' } ], {
            model : createMockModel( { provider : 'openai', model : 'gpt-4o', responses : [ { role : 'assistant', content : 'not json', finishReason : 'stop', raw : {} } ] } )
        } );

        expect( nonJson ).toEqual( [] );
    } );
} );
