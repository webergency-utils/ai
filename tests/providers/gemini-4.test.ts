import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiProviderAdapter } from '../../src/providers/gemini.js';
import { GeminiEmbeddingAdapter } from '../../src/providers/gemini-embeddings.js';
import { CapabilityError } from '../../src/core/error.js';
import type { ChatMessage, ReasoningEffort } from '../../src/core/types.js';
import { jsonResponse, sseResponse } from '../helpers/http.js';

function lastCallBody(): Record<string, any>
{
    const call = vi.mocked( fetch ).mock.calls.at( -1 )!;
    const init = call[ 1 ] as RequestInit;

    return JSON.parse( init.body as string );
}

describe( 'GeminiProviderAdapter (Gemini 4 modernization)', () => 
{
    const originalFetch = globalThis.fetch;

    beforeEach( () => 
    {
        vi.stubGlobal( 'fetch', vi.fn() );
    } );

    afterEach( () => 
    {
        globalThis.fetch = originalFetch;
        vi.restoreAllMocks();
    } );

    it( 'declares requestCacheControl, reasoningEffort, and reasoningContent while rejecting message cacheControl', async () => 
    {
        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-carbon',
            apiKey   : 'k'
        } );

        expect( adapter.capabilities.reasoningContent ).toBe( true );
        expect( adapter.capabilities.requestCacheControl ).toBe( true );
        expect( adapter.capabilities.reasoningEffort ).toBe( true );
        expect( adapter.capabilities.promptCacheControl ).toBe( false );

        await expect( adapter.generate( {
            messages : [ { role : 'user', content : 'hi', cacheControl : { type : 'ephemeral' } } ]
        } ) ).rejects.toThrow( CapabilityError );

        expect( fetch ).not.toHaveBeenCalled();
    } );

    it( 'maps promptCache off to cache_control { mode: "off" } and leaves auto unset', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ] } ) )
            .mockResolvedValueOnce( jsonResponse( { candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ] } ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-argon',
            apiKey   : 'k'
        } );

        await adapter.generate( {
            messages    : [ { role : 'user', content : 'one-shot' } ],
            promptCache : 'off'
        } );
        expect( lastCallBody().cache_control ).toEqual( { mode : 'off' } );

        await adapter.generate( {
            messages    : [ { role : 'user', content : 'cached' } ],
            promptCache : 'auto'
        } );
        expect( lastCallBody().cache_control ).toBeUndefined();
    } );

    it( 'maps reasoningEffort to generationConfig.thinkingConfig for all levels', async () => 
    {
        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-neon',
            apiKey   : 'k'
        } );

        const cases: Array<{ effort : ReasoningEffort, expected : Record<string, unknown> }> = [
            { effort : 'off', expected : { thinkingBudget : 0 } },
            { effort : 'low', expected : { thinkingLevel : 'LOW' } },
            { effort : 'medium', expected : { thinkingLevel : 'MEDIUM' } },
            { effort : 'high', expected : { thinkingLevel : 'HIGH' } },
            { effort : 'xhigh', expected : { thinkingLevel : 'XHIGH' } }
        ];

        for( const testCase of cases )
        {
            vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
                candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ]
            } ) );

            await adapter.generate( {
                messages        : [ { role : 'user', content : 'think' } ],
                reasoningEffort : testCase.effort
            } );

            expect( lastCallBody().generationConfig.thinkingConfig ).toEqual( testCase.expected );
        }
    } );

    it( 'forwards store from request and config', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ] } ) )
            .mockResolvedValueOnce( jsonResponse( { candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ] } ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-hydrogen',
            apiKey   : 'k',
            store    : false
        } );

        await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ] } );
        expect( lastCallBody().store ).toBe( false );

        await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ], store : true } );
        expect( lastCallBody().store ).toBe( true );
    } );

    it( 'routes part.thought to reasoningContent and captures/round-trips thoughtSignature in generate()', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                candidates : [
                    {
                        content : {
                            role  : 'model',
                            parts : [
                                { thought : true, text : 'step 1. ', thoughtSignature : 'sig_thought_1' },
                                { text : 'calling tool' },
                                {
                                    functionCall     : { name : 'lookup', args : { id : 1 } },
                                    thoughtSignature : 'sig_call_1'
                                }
                            ]
                        },
                        finishReason : 'STOP'
                    }
                ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                candidates : [ { content : { parts : [ { text : 'done' } ] }, finishReason : 'STOP' } ]
            } ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-carbon',
            apiKey   : 'k'
        } );

        const first = await adapter.generate( {
            messages : [ { role : 'user', content : 'find 1' } ]
        } );

        expect( first.reasoningContent ).toBe( 'step 1. ' );
        expect( first.content ).toBe( 'calling tool' );
        expect( first.finishReason ).toBe( 'tool_calls' );
        expect( first.toolCalls?.[0].providerMetadata ).toEqual( { gemini : { thoughtSignature : 'sig_call_1' } } );
        expect( first.providerMetadata ).toEqual( {
            gemini : {
                thoughtParts : [
                    { thought : true, text : 'step 1. ', thoughtSignature : 'sig_thought_1' }
                ]
            }
        } );

        const history: ChatMessage[] = [
            { role : 'user', content : 'find 1' },
            {
                role             : 'assistant',
                content          : first.content,
                toolCalls        : first.toolCalls,
                providerMetadata : {
                    gemini : {
                        thoughtParts : [
                            { thought : true, text : 'step 1. ', thoughtSignature : 'sig_thought_1', extraIgnored : 'nope' }
                        ]
                    }
                }
            },
            { role : 'tool', toolCallId : first.toolCalls![0].id, content : 'found' }
        ];

        await adapter.generate( { messages : history } );

        const body = lastCallBody();

        expect( body.contents[1].parts ).toEqual( [
            { thought : true, text : 'step 1. ', thoughtSignature : 'sig_thought_1' },
            { text : 'calling tool' },
            { functionCall : { name : 'lookup', args : { id : 1 } }, thoughtSignature : 'sig_call_1' }
        ] );
    } );

    it( 'routes thought deltas and captures thoughtSignatures in stream()', async () => 
    {
        const events = [
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"hmm ","thoughtSignature":"sig_t1"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"aha"},{"text":"answer"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"calc","args":{"x":2}},"thoughtSignature":"sig_fc2"}]},"finishReason":"STOP"}]}\n\n'
        ];

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( events ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-carbon',
            apiKey   : 'k'
        } );

        const chunks = [];

        for await ( const chunk of adapter.stream( { messages : [ { role : 'user', content : 'go' } ] } ) )
        {
            chunks.push( chunk );
        }

        const reasoningText = chunks.map( ( c ) => {return c.deltaReasoningContent ?? '';} ).join( '' );
        const visibleText = chunks.map( ( c ) => {return c.deltaContent;} ).join( '' );
        const deltaToolChunk = chunks.find( ( c ) => {return c.deltaToolCall;} );
        const finalChunk = chunks.at( -1 )!;

        expect( reasoningText ).toBe( 'hmm aha' );
        expect( visibleText ).toBe( 'answer' );
        expect( deltaToolChunk?.deltaToolCall?.providerMetadata ).toEqual( { gemini : { thoughtSignature : 'sig_fc2' } } );
        expect( finalChunk.toolCalls?.[0].providerMetadata ).toEqual( { gemini : { thoughtSignature : 'sig_fc2' } } );
        expect( finalChunk.providerMetadata ).toEqual( {
            gemini : {
                thoughtParts : [
                    { thought : true, text : 'hmm ', thoughtSignature : 'sig_t1' }
                ]
            }
        } );
    } );

    it( 'parses serviceTier, toolUsePromptTokenCount, cacheCreationTokenCount, and inclusive flags', async () => 
    {
        const usageMetadata = 
            {
                promptTokenCount        : 100,
                candidatesTokenCount    : 20,
                totalTokenCount         : 150,
                thoughtsTokenCount      : 30,
                cachedContentTokenCount : 40,
                cacheCreationTokenCount : 10,
                toolUsePromptTokenCount : 15,
                serviceTier             : 'priority'
            };

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
            candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ],
            usageMetadata
        } ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-carbon',
            apiKey   : 'k'
        } );

        const res = await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ] } );

        expect( res.usage ).toEqual( {
            promptTokens                      : 100,
            completionTokens                  : 20,
            totalTokens                       : 150,
            reasoningTokens                   : 30,
            cachedPromptReadTokens            : 40,
            cachedPromptWriteTokens           : 10,
            toolUsePromptTokens               : 15,
            serviceTier                       : 'priority',
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : usageMetadata
        } );
    } );

    it( 'falls back to cachedContentWriteTokenCount when cacheCreationTokenCount is absent', async () => 
    {
        const usageMetadata = 
            {
                promptTokenCount             : 80,
                candidatesTokenCount         : 10,
                totalTokenCount              : 90,
                cachedContentWriteTokenCount : 25
            };

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
            candidates : [ { content : { parts : [ { text : 'ok' } ] }, finishReason : 'STOP' } ],
            usageMetadata
        } ) );

        const adapter = new GeminiProviderAdapter( {
            provider : 'gemini',
            model    : 'gemini-4-carbon',
            apiKey   : 'k'
        } );

        const res = await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ] } );

        expect( res.usage?.cachedPromptWriteTokens ).toBe( 25 );
    } );
} );

describe( 'GeminiEmbeddingAdapter usageMetadata', () => 
{
    const originalFetch = globalThis.fetch;

    beforeEach( () => 
    {
        vi.stubGlobal( 'fetch', vi.fn() );
    } );

    afterEach( () => 
    {
        globalThis.fetch = originalFetch;
        vi.restoreAllMocks();
    } );

    it( 'returns usage and omits usageMissing when usageMetadata has token counts', async () => 
    {
        const usageMetadata = 
            {
                promptTokenCount       : 12,
                totalTokenCount        : 12,
                billableCharacterCount : 48
            };

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
            embeddings : [ { values : [ 0.1, 0.2 ] }, { values : [ 0.3, 0.4 ] } ],
            usageMetadata
        } ) );

        const adapter = new GeminiEmbeddingAdapter( {
            provider : 'gemini',
            model    : 'gemini-embedding-2',
            apiKey   : 'k'
        } );

        const res = await adapter.embed( [ 'hello', 'world' ] );

        expect( res.usageMissing ).toBeUndefined();
        expect( res.usage ).toEqual( {
            promptTokens     : 12,
            completionTokens : 0,
            totalTokens      : 12,
            raw              : usageMetadata
        } );
    } );

    it( 'keeps usageMissing true when usageMetadata has no finite token counts', async () => 
    {
        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
            embeddings    : [ { values : [ 0.1, 0.2 ] } ],
            usageMetadata : { billableCharacterCount : 10 }
        } ) );

        const adapter = new GeminiEmbeddingAdapter( {
            provider : 'gemini',
            model    : 'gemini-embedding-2',
            apiKey   : 'k'
        } );

        const res = await adapter.embed( [ 'hello' ] );

        expect( res.usage ).toBeUndefined();
        expect( res.usageMissing ).toBe( true );
    } );
} );
