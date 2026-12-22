import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIResponsesAdapter, createOpenAIResponsesModel } from '../../src/providers/openai-responses.js';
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

describe( 'OpenAIResponsesAdapter', () => 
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
        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        expect( adapter ).toBeInstanceOf( OpenAIResponsesAdapter );
        expect( adapter.capabilities ).toEqual( {
            structuredOutput    : true,
            embeddings          : true,
            reasoningContent    : true,
            promptCacheControl  : true,
            requestCacheControl : true,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : true, video : false, document : true }
        } );
    } );

    it( 'generates a response and parses output items, usage, cost, and serviceTier', async () => 
    {
        vi.stubEnv( 'OPENAI_API_KEY', 'sk-env-key' );

        const rawData = {
            id           : 'resp_123',
            model        : 'gpt-5-2026',
            status       : 'completed',
            service_tier : 'priority',
            output       : [
                {
                    type    : 'reasoning',
                    summary : [ { type : 'summary_text', text : 'Thinking step 1. ' }, { text : 'Step 2.' } ]
                },
                {
                    type    : 'message',
                    content : [ { type : 'output_text', text : 'Hello ' }, { type : 'output_text', text : 'world!' } ]
                }
            ],
            usage : {
                input_tokens          : 100,
                output_tokens         : 50,
                total_tokens          : 150,
                cost                  : 0.0042,
                input_tokens_details  : { cached_tokens : 40, cache_write_tokens : 10 },
                output_tokens_details : { reasoning_tokens : 20 }
            }
        };

        vi.mocked( fetch ).mockResolvedValue( jsonResponse( rawData ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5'
        } );

        const res = await adapter.generate( {
            messages : [ { role : 'user', content : 'Hi' } ]
        } );

        expect( res.content ).toBe( 'Hello world!' );
        expect( res.reasoningContent ).toBe( 'Thinking step 1. Step 2.' );
        expect( res.responseId ).toBe( 'resp_123' );
        expect( res.model ).toBe( 'gpt-5-2026' );
        expect( res.finishReason ).toBe( 'stop' );
        expect( res.raw ).toEqual( rawData );
        expect( res.usage ).toEqual( {
            promptTokens                      : 100,
            completionTokens                  : 50,
            totalTokens                       : 150,
            reasoningTokens                   : 20,
            cachedPromptReadTokens            : 40,
            cachedPromptWriteTokens           : 10,
            reportedCostUSD                   : 0.0042,
            serviceTier                       : 'priority',
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawData.usage
        } );

        expect( fetch ).toHaveBeenCalledWith(
            'https://api.openai.com/v1/responses',
            expect.objectContaining( {
                method  : 'POST',
                headers : expect.objectContaining( {
                    'Content-Type'  : 'application/json',
                    'Authorization' : 'Bearer sk-env-key'
                } )
            } )
        );
    } );

    it( 'builds full payload including instructions, chaining, cache options, reasoning, tools, multimodal, and overrides', async () => 
    {
        vi.mocked( fetch ).mockResolvedValue( jsonResponse( {
            id     : 'resp_full',
            status : 'completed',
            output : [
                {
                    type      : 'function_call',
                    id        : 'fc_1',
                    call_id   : 'call_1',
                    name      : 'get_weather',
                    arguments : '{"city":"Prague"}'
                }
            ]
        } ) );

        const adapter = createOpenAIResponsesModel( {
            provider      : 'openai',
            model         : 'gpt-5',
            apiKey        : 'sk-test',
            baseUrl       : 'https://proxy.example.com/v1',
            temperature   : 0.3,
            maxTokens     : 256,
            topP          : 0.9,
            systemPrompt  : 'Config system',
            vendorOptions : { metadata : { env : 'test' } }
        } );

        const res = await adapter.generate( {
            messages : [
                { role : 'system', content : 'Message system' },
                {
                    role        : 'user',
                    content     : 'Inspect',
                    attachments : [
                        { type : 'image', mimeType : 'image/png', url : 'https://example.com/a.png' },
                        { type : 'document', mimeType : 'application/pdf', data : 'JVBERi0=', filename : 'doc.pdf' },
                        { type : 'audio', mimeType : 'audio/wav', data : 'UklGRg==' }
                    ]
                },
                {
                    role      : 'assistant',
                    content   : 'Checking',
                    toolCalls : [ { id : 'call_prev', name : 'lookup', arguments : { q : 'a' } } ]
                },
                { role : 'tool', toolCallId : 'call_prev', content : 'result' }
            ],
            previousResponseId : 'resp_0',
            background         : true,
            store              : true,
            reasoningEffort    : 'high',
            promptCache        : { mode : 'off', key : 'tenant-1', retention : '1h' },
            tools              : [
                {
                    name        : 'get_weather',
                    description : 'Gets weather',
                    parameters  : {
                        type       : 'object',
                        properties : { city : { type : 'string' } },
                        required   : [ 'city' ]
                    }
                }
            ],
            toolChoice : { name : 'get_weather' },
            rawOptions : { truncation : 'auto' }
        } );

        expect( res.finishReason ).toBe( 'tool_calls' );
        expect( res.toolCalls ).toEqual( [
            { id : 'call_1', name : 'get_weather', arguments : { city : 'Prague' } }
        ] );
        expect( res.usage ).toBeUndefined();

        const [ url, init ] = vi.mocked( fetch ).mock.calls[0];
        const body = JSON.parse( ( init as RequestInit ).body as string );

        expect( url ).toBe( 'https://proxy.example.com/v1/responses' );
        expect( body.instructions ).toBe( 'Config system\n\nMessage system' );
        expect( body.previous_response_id ).toBe( 'resp_0' );
        expect( body.background ).toBe( true );
        expect( body.store ).toBe( true );
        expect( body.temperature ).toBe( 0.3 );
        expect( body.max_output_tokens ).toBe( 256 );
        expect( body.top_p ).toBe( 0.9 );
        expect( body.reasoning ).toEqual( { effort : 'high' } );
        expect( body.prompt_cache_key ).toBe( 'tenant-1' );
        expect( body.prompt_cache_options ).toEqual( { mode : 'off', ttl : '1h' } );
        expect( body.tools ).toEqual( [
            {
                type        : 'function',
                name        : 'get_weather',
                description : 'Gets weather',
                parameters  : {
                    type       : 'object',
                    properties : { city : { type : 'string' } },
                    required   : [ 'city' ]
                }
            }
        ] );
        expect( body.tool_choice ).toEqual( { type : 'function', name : 'get_weather' } );
        expect( body.metadata ).toEqual( { env : 'test' } );
        expect( body.truncation ).toBe( 'auto' );
        expect( body.input ).toEqual( [
            {
                role    : 'user',
                content : [
                    { type : 'input_text', text : 'Inspect' },
                    { type : 'input_image', image_url : 'https://example.com/a.png' },
                    { type : 'input_file', filename : 'doc.pdf', file_data : 'data:application/pdf;base64,JVBERi0=' },
                    { type : 'input_audio', input_audio : { data : 'UklGRg==', format : 'wav' } }
                ]
            },
            { role : 'assistant', content : 'Checking' },
            { type : 'function_call', call_id : 'call_prev', name : 'lookup', arguments : '{"q":"a"}' },
            { type : 'function_call_output', call_id : 'call_prev', output : 'result' }
        ] );
    } );

    it( 'omits reasoning when off, supports string toolChoice and json/json_schema structured output', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                id     : 'resp_schema',
                status : 'completed',
                output : [
                    { type : 'message', content : [ { type : 'output_text', text : '{"answer":42}' } ] }
                ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                id     : 'resp_json',
                status : 'incomplete',
                output : []
            } ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        const schemaRes = await adapter.generate( {
            messages        : [ { role : 'user', content : 'Answer' } ],
            reasoningEffort : 'off',
            promptCache     : { mode : 'auto' },
            outputSchema    : {
                type                 : 'object',
                properties           : { answer : { type : 'number' } },
                required             : [ 'answer' ],
                additionalProperties : false
            },
            tools      : [ { name : 'noop', description : 'noop', parameters : { type : 'object' } } ],
            toolChoice : 'auto'
        } );

        expect( schemaRes.structured ).toEqual( { answer : 42 } );
        const firstBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );

        expect( firstBody.reasoning ).toBeUndefined();
        expect( firstBody.prompt_cache_options ).toEqual( { mode : 'auto' } );
        expect( firstBody.tool_choice ).toBe( 'auto' );
        expect( firstBody.text ).toEqual( {
            format : {
                type   : 'json_schema',
                name   : 'response',
                strict : true,
                schema : {
                    type                 : 'object',
                    properties           : { answer : { type : 'number' } },
                    required             : [ 'answer' ],
                    additionalProperties : false
                }
            }
        } );

        await expect( adapter.generate( {
            messages     : [ { role : 'user', content : 'Answer' } ],
            outputMode   : 'json',
            outputSchema : { type : 'object' }
        } ) ).rejects.toThrow( ProviderError );

        const secondBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[1][1] as RequestInit ).body as string );

        expect( secondBody.text ).toEqual( { format : { type : 'json_object' } } );
    } );

    it( 'maps failed, cancelled, incomplete, and unknown statuses and computes totalTokens fallback', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { status : 'failed', usage : { input_tokens : 3, output_tokens : 4 } } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'cancelled' } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'incomplete' } ) )
            .mockResolvedValueOnce( jsonResponse( { status : 'queued' } ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        const failed = await adapter.generate( { messages : [ { role : 'user', content : '1' } ] } );
        const cancelled = await adapter.generate( { messages : [ { role : 'user', content : '2' } ] } );
        const incomplete = await adapter.generate( { messages : [ { role : 'user', content : '3' } ] } );
        const queued = await adapter.generate( { messages : [ { role : 'user', content : '4' } ] } );

        expect( failed.finishReason ).toBe( 'error' );
        expect( failed.usage?.totalTokens ).toBe( 7 );
        expect( cancelled.finishReason ).toBe( 'error' );
        expect( incomplete.finishReason ).toBe( 'length' );
        expect( queued.finishReason ).toBe( 'other' );
    } );

    it( 'streams text, reasoning summary, function_call deltas, and completed usage', async () => 
    {
        const events = [
            sse( 'response.created', { response : { id : 'resp_s1', model : 'gpt-5' } } ),
            'data: not-json\n\n',
            sse( 'response.reasoning_summary_text.delta', { delta : 'Plan...' } ),
            sse( 'response.output_text.delta', { delta : 'Working ' } ),
            sse( 'response.output_item.added', { item : { type : 'function_call', id : 'fc_1', call_id : 'call_1', name : 'search', arguments : '' } } ),
            sse( 'response.function_call_arguments.delta', { item_id : 'fc_1', delta : '{"q":' } ),
            sse( 'response.function_call_arguments.delta', { output_index : 0, delta : '"ai"}' } ),
            sse( 'response.completed', {
                response : {
                    id     : 'resp_s1',
                    model  : 'gpt-5',
                    output : [ { type : 'function_call', call_id : 'call_1', name : 'search', arguments : '{"q":"ai"}' } ],
                    usage  : { input_tokens : 10, output_tokens : 5, total_tokens : 15 }
                }
            } ),
            'data: [DONE]\n\n'
        ];

        const payload = events.join( '' );

        vi.mocked( fetch ).mockResolvedValue( streamResponse( chunkedStream( payload, [ 17, 63 ] ) ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        const chunks = await collectChunks( adapter.stream( {
            messages : [ { role : 'user', content : 'search ai' } ]
        } ) );

        expect( chunks[0].responseId ).toBe( 'resp_s1' );
        expect( chunks[1].deltaReasoningContent ).toBe( 'Plan...' );
        expect( chunks[2].deltaContent ).toBe( 'Working ' );

        const terminal = chunks.find( ( c ) => {return c.finishReason !== undefined;} );

        expect( terminal?.finishReason ).toBe( 'tool_calls' );
        expect( terminal?.usage?.totalTokens ).toBe( 15 );
        expect( terminal?.responseId ).toBe( 'resp_s1' );

        const finalized = chunks[ chunks.length - 1 ];

        expect( finalized.toolCalls ).toEqual( [
            { id : 'call_1', name : 'search', arguments : { q : 'ai' } }
        ] );
    } );

    it( 'handles stream incomplete, stream error events, missing body, and missing terminal event', async () => 
    {
        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'response.output_text.delta', { delta : 'partial' } ),
            sse( 'response.incomplete', { response : { id : 'resp_inc', model : 'gpt-5' } } )
        ] ) );

        const incompleteChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( incompleteChunks[ incompleteChunks.length - 1 ].finishReason ).toBe( 'length' );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'response.failed', { response : { error : { message : 'boom', status : 500 } } } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( ProviderError );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'error', { message : 'stream error' } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'stream error' );

        vi.mocked( fetch ).mockResolvedValueOnce( partialResponse( {
            ok     : true,
            status : 200,
            body   : null
        } ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Stream response had no body' );

        vi.mocked( fetch ).mockResolvedValueOnce( sseResponse( [
            sse( 'response.output_text.delta', { delta : 'cut off' } )
        ] ) );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Stream ended without a terminal response event' );
    } );

    it( 'supports retrieve, cancel, and abort signal cancellation', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                id     : 'resp/abc',
                status : 'completed',
                output : [ { type : 'message', content : [ { type : 'output_text', text : 'done' } ] } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                id     : 'resp/abc',
                status : 'cancelled',
                output : []
            } ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        const retrieved = await adapter.retrieve( 'resp/abc' );

        expect( retrieved.content ).toBe( 'done' );
        expect( retrieved.responseId ).toBe( 'resp/abc' );
        expect( vi.mocked( fetch ).mock.calls[0][0] ).toBe( 'https://api.openai.com/v1/responses/resp%2Fabc' );
        expect( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).method ).toBe( 'GET' );

        const cancelled = await adapter.cancel( 'resp/abc' );

        expect( cancelled.finishReason ).toBe( 'error' );
        expect( vi.mocked( fetch ).mock.calls[1][0] ).toBe( 'https://api.openai.com/v1/responses/resp%2Fabc/cancel' );
        expect( ( vi.mocked( fetch ).mock.calls[1][1] as RequestInit ).method ).toBe( 'POST' );

        const controller = new AbortController();

        controller.abort();

        await expect( adapter.retrieve( 'resp_aborted', { signal : controller.signal } ) )
            .rejects.toThrow( CancelledError );
    } );

    it( 'covers remaining edge branches in payload mapping, parsing, and streaming', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                status       : 'completed',
                service_tier : '',
                output       : [
                    { type : 'function_call', id : 'fc_only_id', arguments : '{"k":1}' }
                ],
                usage : {
                    input_tokens  : 5,
                    output_tokens : 2,
                    cost          : -1
                }
            } ) )
            .mockResolvedValueOnce( sseResponse( [
                `data: ${JSON.stringify( { type : 'response.created' } )}\n\n`,
                sse( 'response.reasoning_summary_text.delta', { delta : '' } ),
                sse( 'response.output_text.delta', { delta : 123 } ),
                sse( 'response.output_item.added', { item : { type : 'message' } } ),
                sse( 'response.output_item.added', { item : { type : 'function_call', id : 'fc_no_call', name : 'fn' } } ),
                sse( 'response.function_call_arguments.delta', { delta : '{"x":1}' } ),
                sse( 'response.completed', { id : 'resp_flat', model : 'gpt-5' } )
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                sse( 'response.output_text.delta', { delta : 'hi' } ),
                sse( 'response.completed', { response : {} } )
            ] ) )
            .mockResolvedValueOnce( sseResponse( [
                sse( 'response.failed', {} )
            ] ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        const edgeRes = await adapter.generate( {
            messages : [
                { role : 'assistant', content : '', toolCalls : [ { id : 't1', name : 'a', arguments : '{"a":1}' as any } ] },
                { role : 'tool', content : 'no id' }
            ],
            promptCache : { retention : '5m' }
        } );

        expect( edgeRes.toolCalls ).toEqual( [ { id : 'fc_only_id', name : '', arguments : { k : 1 } } ] );
        expect( edgeRes.usage?.reportedCostUSD ).toBeUndefined();
        expect( edgeRes.usage?.serviceTier ).toBeUndefined();
        expect( edgeRes.usage?.totalTokens ).toBe( 7 );

        const body = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );

        expect( body.prompt_cache_options ).toEqual( { ttl : '5m' } );
        expect( body.input ).toEqual( [
            { type : 'function_call', call_id : 't1', name : 'a', arguments : '{"a":1}' },
            { type : 'function_call_output', call_id : '', output : 'no id' }
        ] );

        const flatChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( flatChunks.some( ( c ) => {return c.responseId === 'resp_flat' && c.finishReason === 'tool_calls';} ) ).toBe( true );

        const stopChunks = await collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) );

        expect( stopChunks[ stopChunks.length - 1 ].finishReason ).toBe( 'stop' );

        await expect( collectChunks( adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) ) )
            .rejects.toThrow( 'Responses stream failed' );
    } );

    it( 'maps top-level prompt_cache_retention for 24h while keeping other ttl values in prompt_cache_options', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'resp_r1', status : 'completed', output : [] } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'resp_r2', status : 'completed', output : [] } ) );

        const adapter = createOpenAIResponsesModel( {
            provider : 'openai',
            model    : 'gpt-5',
            apiKey   : 'sk-test'
        } );

        await adapter.generate( {
            messages    : [ { role : 'user', content : 'a' } ],
            promptCache : { retention : '24h' }
        } );
        await adapter.generate( {
            messages    : [ { role : 'user', content : 'b' } ],
            promptCache : { mode : 'auto', retention : '12h' }
        } );

        const firstBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );
        const secondBody = JSON.parse( ( vi.mocked( fetch ).mock.calls[1][1] as RequestInit ).body as string );

        expect( firstBody.prompt_cache_retention ).toBe( '24h' );
        expect( firstBody.prompt_cache_options ).toBeUndefined();
        expect( secondBody.prompt_cache_retention ).toBeUndefined();
        expect( secondBody.prompt_cache_options ).toEqual( { mode : 'auto', ttl : '12h' } );
    } );
} );
