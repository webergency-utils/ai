import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiInteractionsAdapter, createGeminiInteractionsModel } from '../../src/providers/gemini-interactions.js';
import { CancelledError, ProviderError } from '../../src/core/error.js';
import type { ModelStreamChunk } from '../../src/core/types.js';
import { chunkedStream, jsonResponse, partialResponse, sseResponse, streamResponse } from '../helpers/http.js';

function sse( event: string, data: unknown ): string
{
    return `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify( data )}\n\n`;
}

async function collectChunks( iterable: AsyncIterable<ModelStreamChunk> ): Promise<ModelStreamChunk[]>
{
    const chunks: ModelStreamChunk[] = [];

    for await ( const chunk of iterable )
    {
        chunks.push( chunk );
    }

    return chunks;
}

describe( 'GeminiInteractionsAdapter', () => 
{
    const originalFetch = globalThis.fetch;

    beforeEach( () => 
    {
        vi.stubGlobal( 'fetch', vi.fn() );
    } );

    afterEach( () => 
    {
        globalThis.fetch = originalFetch;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    } );

    it( 'exposes factory and expected default capabilities', () => 
    {
        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        expect( adapter ).toBeInstanceOf( GeminiInteractionsAdapter );
        expect( adapter.capabilities ).toEqual( {
            structuredOutput    : true,
            embeddings          : true,
            reasoningContent    : true,
            promptCacheControl  : false,
            requestCacheControl : true,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : true, video : true, document : true }
        } );
    } );

    it( 'generates an interaction with Api-Revision header and parses outputs/steps and usage', async () => 
    {
        vi.stubEnv( 'GEMINI_API_KEY', 'gm-env-key' );

        const rawData = {
            id           : 'int_123',
            model        : 'gemini-3-flash-preview',
            status       : 'completed',
            service_tier : 'priority',
            outputs      : [
                { type : 'thought', text : 'Considering options. ' },
                { type : 'text', text : 'Final answer.' }
            ],
            steps : [
                {
                    type    : 'user_input',
                    content : [ { type : 'text', text : 'Should be ignored' } ]
                },
                {
                    type    : 'function_result',
                    content : [ { type : 'text', text : 'Tool output ignored' } ]
                },
                {
                    type    : 'model_output',
                    content : [
                        { type : 'thought', summary : [ { text : 'Refining.' } ] }
                    ]
                }
            ],
            usage : {
                total_input_tokens   : 80,
                total_output_tokens  : 40,
                total_thought_tokens : 15,
                total_cached_tokens  : 25,
                total_tokens         : 120
            }
        };

        vi.mocked( fetch ).mockResolvedValue( jsonResponse( rawData ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash'
        } );

        const res = await adapter.generate( {
            messages : [ { role : 'user', content : 'Hi' } ]
        } );

        expect( res.content ).toBe( 'Final answer.' );
        expect( res.reasoningContent ).toBe( 'Considering options. Refining.' );
        expect( res.responseId ).toBe( 'int_123' );
        expect( res.model ).toBe( 'gemini-3-flash-preview' );
        expect( res.finishReason ).toBe( 'stop' );
        expect( res.usage ).toEqual( {
            promptTokens                      : 80,
            completionTokens                  : 40,
            totalTokens                       : 120,
            reasoningTokens                   : 15,
            cachedPromptReadTokens            : 25,
            serviceTier                       : 'priority',
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawData.usage
        } );

        expect( fetch ).toHaveBeenCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/interactions',
            expect.objectContaining( {
                method  : 'POST',
                headers : expect.objectContaining( {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : 'gm-env-key',
                    'Api-Revision'   : '2026-05-20'
                } )
            } )
        );
    } );

    it( 'builds full payload including chaining, cache off, thinking_level, deferred tools, multimodal, and function_result', async () => 
    {
        vi.mocked( fetch ).mockResolvedValue( jsonResponse( {
            id     : 'int_tools',
            status : 'completed',
            steps  : [
                {
                    outputs : [
                        { type : 'function_call', id : 'c1', name : 'search', arguments : { q : 'weather' } }
                    ]
                }
            ]
        } ) );

        const adapter = createGeminiInteractionsModel( {
            provider      : 'gemini',
            model         : 'gemini-3-flash',
            apiKey        : 'gm-test',
            baseUrl       : 'https://proxy.example.com/v1beta',
            temperature   : 0.2,
            maxTokens     : 512,
            topP          : 0.85,
            systemPrompt  : 'Base system',
            vendorOptions : { safety : 'default' }
        } );

        const res = await adapter.generate( {
            messages : [
                { role : 'system', content : 'Extra system' },
                {
                    role        : 'user',
                    content     : 'Analyze',
                    attachments : [
                        { type : 'image', mimeType : 'image/png', data : 'AQID' },
                        { type : 'video', mimeType : 'video/mp4', url : 'gs://bucket/v.mp4' }
                    ]
                },
                {
                    role      : 'assistant',
                    content   : 'Calling',
                    toolCalls : [ { id : 'call_prev', name : 'lookup', arguments : { id : 1 } } ]
                },
                { role : 'tool', toolCallId : 'call_prev', content : 'ok' }
            ],
            previousResponseId : 'int_0',
            background         : true,
            store              : false,
            promptCache        : { mode : 'off' },
            reasoningEffort    : 'xhigh',
            tools              : [
                {
                    name         : 'search',
                    description  : 'Search tool',
                    parameters   : { type : 'object', properties : { q : { type : 'string' } } },
                    deferLoading : true
                }
            ],
            rawOptions : { trace : 'on' }
        } );

        expect( res.finishReason ).toBe( 'tool_calls' );
        expect( res.toolCalls ).toEqual( [
            { id : 'c1', name : 'search', arguments : { q : 'weather' } }
        ] );
        expect( res.usage ).toBeUndefined();

        const [ url, init ] = vi.mocked( fetch ).mock.calls[0];
        const body = JSON.parse( ( init as RequestInit ).body as string );

        expect( url ).toBe( 'https://proxy.example.com/v1beta/interactions' );
        expect( body.system_instruction ).toBe( 'Base system\n\nExtra system' );
        expect( body.previous_interaction_id ).toBe( 'int_0' );
        expect( body.background ).toBe( true );
        expect( body.store ).toBe( false );
        expect( body.cache_control ).toEqual( { mode : 'off' } );
        expect( body.generation_config ).toEqual( {
            temperature       : 0.2,
            max_output_tokens : 512,
            top_p             : 0.85,
            thinking_level    : 'xhigh'
        } );
        expect( body.tools ).toEqual( [
            {
                type          : 'function',
                name          : 'search',
                description   : 'Search tool',
                parameters    : { type : 'object', properties : { q : { type : 'string' } } },
                defer_loading : true
            },
            { type : 'tool_search' }
        ] );
        expect( body.safety ).toBe( 'default' );
        expect( body.trace ).toBe( 'on' );
        expect( body.input ).toEqual( [
            {
                role    : 'user',
                content : [
                    { type : 'text', text : 'Analyze' },
                    { type : 'image', mime_type : 'image/png', data : 'AQID' },
                    { type : 'video', mime_type : 'video/mp4', uri : 'gs://bucket/v.mp4' }
                ]
            },
            {
                role    : 'model',
                content : [
                    { type : 'text', text : 'Calling' },
                    { type : 'function_call', id : 'call_prev', name : 'lookup', arguments : { id : 1 } }
                ]
            },
            {
                role    : 'user',
                content : [
                    { type : 'function_result', call_id : 'call_prev', name : 'lookup', result : 'ok' }
                ]
            }
        ] );
    } );

    it( 'handles thinking_level none, deferToolLoading without tools, structured output, and finish statuses', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                id      : 'int_schema',
                status  : 'completed',
                outputs : [ { type : 'text', text : '{"ok":true}' } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'incomplete', usage : { total_input_tokens : 2, total_output_tokens : 3 } } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'failed' } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'cancelled' } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'pending' } ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        const schemaRes = await adapter.generate( {
            messages         : [ { role : 'user', content : 'Check' } ],
            reasoningEffort  : 'off',
            deferToolLoading : true,
            outputSchema     : {
                type       : 'object',
                properties : { ok : { type : 'boolean' } },
                required   : [ 'ok' ]
            }
        } );

        expect( schemaRes.structured ).toEqual( { ok : true } );
        const firstBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );

        expect( firstBody.generation_config ).toEqual( { thinking_level : 'none' } );
        expect( firstBody.response_mime_type ).toBe( 'application/json' );
        expect( firstBody.response_format ).toEqual( {
            type      : 'text',
            mime_type : 'application/json',
            schema    : {
                type       : 'object',
                properties : { ok : { type : 'boolean' } },
                required   : [ 'ok' ]
            }
        } );
        expect( firstBody.tools ).toEqual( [ { type : 'tool_search' } ] );

        const inc = await adapter.generate( { messages : [ { role : 'user', content : '2' } ], outputMode : 'json', outputSchema : { type : 'object' } } ).catch( ( e ) => {return e;} );

        expect( inc ).toBeInstanceOf( ProviderError );
        const secondBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[1][1] as RequestInit ).body as string );

        expect( secondBody.response_format ).toEqual( {
            type      : 'text',
            mime_type : 'application/json'
        } );

        const failed = await adapter.generate( { messages : [ { role : 'user', content : '3' } ] } );
        const cancelled = await adapter.generate( { messages : [ { role : 'user', content : '4' } ] } );
        const pending = await adapter.generate( { messages : [ { role : 'user', content : '5' } ] } );

        expect( failed.finishReason ).toBe( 'error' );
        expect( cancelled.finishReason ).toBe( 'error' );
        expect( pending.finishReason ).toBe( 'other' );
    } );

    it( 'streams interaction.start, text/thought/function_call deltas, and interaction.complete', async () => 
    {
        const events = [
            sse( 'interaction.start', { interaction : { id : 'int_s1', model : 'gemini-3-flash' } } ),
            'data: \n\n',
            'data: not-json\n\n',
            sse( 'content.delta', { delta : { type : 'thought', text : 'Thinking...' } } ),
            sse( 'step.delta', { delta : { type : 'text', text : 'Hello ' } } ),
            sse( 'step.delta', { delta : { type : 'function_call', id : 'fc_1', name : 'ping', arguments : '{"a":' } } ),
            sse( 'step.delta', { delta : { type : 'function_call', id : 'fc_1', arguments : '1}' } } ),
            sse( 'step.delta', { index : 1, delta : { type : 'function_call', id : 'fc_2', name : 'pong', arguments : { b : 2 } } } ),
            sse( 'interaction.complete', {
                interaction : {
                    id    : 'int_s1',
                    model : 'gemini-3-flash',
                    usage : { total_input_tokens : 10, total_output_tokens : 5, total_tokens : 15 }
                }
            } )
        ];

        const payload = events.join( '' );

        vi.mocked( fetch ).mockResolvedValue( streamResponse( chunkedStream( payload, [ 21, 79 ] ) ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        const chunks = await collectChunks( adapter.stream( {
            messages : [ { role : 'user', content : 'run tools' } ]
        } ) );

        expect( vi.mocked( fetch ).mock.calls[0][0] ).toBe(
            'https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse'
        );
        expect( chunks[0].responseId ).toBe( 'int_s1' );
        expect( chunks[1].deltaReasoningContent ).toBe( 'Thinking...' );
        expect( chunks[2].deltaContent ).toBe( 'Hello ' );

        const terminal = chunks.find( ( c ) => {return c.finishReason !== undefined;} );

        expect( terminal?.finishReason ).toBe( 'tool_calls' );
        expect( terminal?.usage?.totalTokens ).toBe( 15 );

        const finalized = chunks[ chunks.length - 1 ];

        expect( finalized.toolCalls ).toEqual( [
            { id : 'fc_1', name : 'ping', arguments : { a : 1 } },
            { id : 'fc_2', name : 'pong', arguments : { b : 2 } }
        ] );
    } );

    it( 'handles interaction.incomplete, error events, missing body, and missing terminal event', async () => 
    {
        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'content.delta', { delta : { type : 'text', text : 'part' } } ),
            sse( 'interaction.incomplete', { interaction : { id : 'int_inc' } } )
        ] ) );

        const incChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( incChunks[ incChunks.length - 1 ].finishReason ).toBe( 'length' );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'interaction.error', { error : { message : 'boom', status : 500 } } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( ProviderError );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'error', { message : 'stream failed' } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'stream failed' );

        vi.mocked( fetch ).mockResolvedValueOnce( partialResponse( {
            ok     : true,
            status : 200,
            body   : null
        } ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Stream response had no body' );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'content.delta', { delta : { type : 'text', text : 'cut off' } } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Stream ended without a terminal interaction event' );
    } );

    it( 'supports retrieve, cancel, and abort signal cancellation', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                id      : 'int/abc',
                status  : 'completed',
                outputs : [ { type : 'text', text : 'ready' } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                id      : 'int/abc',
                status  : 'cancelled',
                outputs : []
            } ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        const retrieved = await adapter.retrieve( 'int/abc' );

        expect( retrieved.content ).toBe( 'ready' );
        expect( retrieved.responseId ).toBe( 'int/abc' );
        expect( vi.mocked( fetch ).mock.calls[0][0] ).toBe(
            'https://generativelanguage.googleapis.com/v1beta/interactions/int%2Fabc'
        );
        expect( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).method ).toBe( 'GET' );
        expect( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).headers ).toEqual( {
            'x-goog-api-key' : 'gm-test',
            'Api-Revision'   : '2026-05-20'
        } );

        const cancelled = await adapter.cancel( 'int/abc' );

        expect( cancelled.finishReason ).toBe( 'error' );
        expect( vi.mocked( fetch ).mock.calls[1][0] ).toBe(
            'https://generativelanguage.googleapis.com/v1beta/interactions/int%2Fabc/cancel'
        );
        expect( ( vi.mocked( fetch ).mock.calls[1][1] as RequestInit ).method ).toBe( 'POST' );

        const controller = new AbortController();

        controller.abort();

        await expect( adapter.cancel( 'int_aborted', { signal : controller.signal } ) )
            .rejects.toThrow( CancelledError );
    } );

    it( 'covers remaining edge branches in payload mapping, parsing, and streaming', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                status  : 'completed',
                outputs : [
                    { type : 'function_call', call_id : 'cid_1', args : { v : 1 } },
                    { type : 'function_call', name : 'gen', arguments : { v : 2 } }
                ],
                usage : {
                    total_input_tokens   : 4,
                    total_output_tokens  : 6,
                    total_thought_tokens : 0
                }
            } ) )
            .mockResolvedValueOnce( sseResponse( [
                `data: ${JSON.stringify( { type : 'interaction.start' } )}\n\n`,
                sse( 'step.delta', { delta : { type : 'thought', text : '' } } ),
                sse( 'step.delta', { delta : { type : 'text', text : 123 } } ),
                sse( 'step.delta', { delta : { type : 'function_call', call_id : 'c_no_args', name : 'f' } } ),
                sse( 'step.delta', { delta : { type : 'function_call', name : 'anon', arguments : '{"a":1}' } } ),
                sse( 'step.delta', { index : 2, delta : { type : 'function_call', name : 'idx_only', arguments : '{}' } } ),
                sse( 'interaction.complete', { id : 'int_flat', model : 'gemini-3-flash' } )
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                sse( 'content.delta', { delta : { type : 'text', text : 'ok' } } ),
                sse( 'interaction.complete', { interaction : {} } )
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                sse( 'interaction.error', {} )
            ] ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-3-flash',
            apiKey   : 'gm-test'
        } );

        const edgeRes = await adapter.generate( {
            messages : [
                { role : 'tool', toolCallId : 'tc_1', name : 'explicit', content : 'r1' },
                { role : 'tool', toolCallId : 'tc_2', content : 'r2' },
                { role : 'tool', content : 'r3' }
            ]
        } );

        expect( edgeRes.toolCalls?.[0] ).toEqual( { id : 'cid_1', name : '', arguments : { v : 1 } } );
        expect( edgeRes.toolCalls?.[1].name ).toBe( 'gen' );
        expect( edgeRes.toolCalls?.[1].id ).toMatch( /^gemini_interaction_call_/ );
        expect( edgeRes.usage?.totalTokens ).toBe( 10 );
        expect( edgeRes.usage?.reasoningTokens ).toBeUndefined();

        const body = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );

        expect( body.input ).toEqual( [
            { role : 'user', content : [ { type : 'function_result', call_id : 'tc_1', name : 'explicit', result : 'r1' } ] },
            { role : 'user', content : [ { type : 'function_result', call_id : 'tc_2', name : 'tc_2', result : 'r2' } ] },
            { role : 'user', content : [ { type : 'function_result', call_id : '', name : 'unknown', result : 'r3' } ] }
        ] );

        const flatChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( flatChunks.some( ( c ) => {return c.responseId === 'int_flat' && c.finishReason === 'tool_calls';} ) ).toBe( true );

        const stopChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( stopChunks[ stopChunks.length - 1 ].finishReason ).toBe( 'stop' );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Interaction stream failed' );
    } );

    it( 'handles official JSON event_type payloads without SSE event headers', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( sseResponse( [
                `data: ${JSON.stringify( { event_type : 'interaction.created', interaction : { id : 'int_ev1', model : 'gemini-4-hydrogen', status : 'in_progress' } } )}\n\n`,
                `data: ${JSON.stringify( { event_type : 'interaction.status_update', interaction_id : 'int_ev1', status : 'in_progress' } )}\n\n`,
                `data: ${JSON.stringify( { event_type : 'step.start', index : 0, step : { type : 'function_call', id : 'call_a', name : 'get_weather' } } )}\n\n`,
                `data: ${JSON.stringify( { event_type : 'step.delta', index : 0, delta : { type : 'arguments_delta', arguments : '{"city":' } } )}\n\n`,
                `data: ${JSON.stringify( { event_type : 'step.delta', index : 0, delta : { type : 'arguments_delta', arguments : '"Prague"}' } } )}\n\n`,
                `data: ${JSON.stringify( { event_type : 'interaction.completed', interaction : { id : 'int_ev1', model : 'gemini-4-hydrogen', status : 'requires_action', service_tier : 'standard', usage : { total_input_tokens : 10, total_output_tokens : 4, total_tokens : 14 } } } )}\n\n`
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                `data: ${JSON.stringify( { event_type : 'interaction.completed', interaction : { id : 'int_ev2', status : 'failed' } } )}\n\n`
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                `data: ${JSON.stringify( { event_type : 'interaction.completed', interaction : { id : 'int_ev3', status : 'incomplete' } } )}\n\n`
            ] ) );

        const adapter = createGeminiInteractionsModel( {
            provider : 'gemini',
            model    : 'gemini-4-hydrogen',
            apiKey   : 'gm-test'
        } );

        const chunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'weather?' } ] } ) );
        const terminal = chunks.find( ( c ) => {return c.finishReason !== undefined;} );

        expect( chunks[0].responseId ).toBe( 'int_ev1' );
        expect( terminal?.finishReason ).toBe( 'tool_calls' );
        expect( terminal?.usage?.serviceTier ).toBe( 'standard' );
        expect( chunks[ chunks.length - 1 ].toolCalls ).toEqual( [
            { id : 'call_a', name : 'get_weather', arguments : { city : 'Prague' } }
        ] );

        const failedChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'fail' } ] } ) );

        expect( failedChunks[ failedChunks.length - 1 ].finishReason ).toBe( 'error' );

        const incompleteChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'trunc' } ] } ) );

        expect( incompleteChunks[ incompleteChunks.length - 1 ].finishReason ).toBe( 'length' );
    } );
} );
