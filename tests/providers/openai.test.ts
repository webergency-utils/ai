import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIProviderAdapter } from '../../src/providers/openai.js';
import { CapabilityError, RateLimitError, ProviderError } from '../../src/core/error.js';
import { DeepSeekProviderAdapter } from '../../src/providers/deepseek.js';
import { GroqProviderAdapter } from '../../src/providers/groq.js';
import { MistralProviderAdapter } from '../../src/providers/mistral.js';
import type { ModelRequest } from '../../src/core/types.js';
import { partialResponse } from '../helpers/http.js';

describe( 'OpenAIProviderAdapter', () => 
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

    it( 'should generate a standard completion with usage and raw payload', async () => 
    {
        const mockResponseData = 
            {
                id    : 'chatcmpl-test-123',
                model : 'gpt-4o-2024-08-06',
                choices : 
                    [
                        {
                            message : 
                                {
                                    role    : 'assistant',
                                    content : 'Hello there!'
                                },
                            finish_reason : 'stop'
                        }
                    ],
                usage : 
                    {
                        prompt_tokens             : 15,
                        completion_tokens         : 8,
                        total_tokens              : 23,
                        completion_tokens_details : { reasoning_tokens : 4 },
                        prompt_tokens_details     : { cached_tokens : 5 }
                    }
            };

        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => {return mockResponseData;}
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        const req: ModelRequest = 
            {
                messages : 
                    [
                        { role : 'user', content : 'Hi!' }
                    ]
            };

        const res = await adapter.generate( req );

        expect( res.content ).toBe( 'Hello there!' );
        expect( res.role ).toBe( 'assistant' );
        expect( res.model ).toBe( 'gpt-4o-2024-08-06' );
        expect( res.finishReason ).toBe( 'stop' );
        expect( res.raw ).toEqual( mockResponseData );
        expect( res.usage ).toEqual( {
            promptTokens                      : 15,
            completionTokens                  : 8,
            totalTokens                       : 23,
            reasoningTokens                   : 4,
            cachedPromptReadTokens            : 5,
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : mockResponseData.usage
        } );

        expect( globalThis.fetch ).toHaveBeenCalledWith(
            'https://api.openai.com/v1/chat/completions',
            expect.objectContaining( {
                method  : 'POST',
                headers : expect.objectContaining( {
                    Authorization : 'Bearer sk-mock-key'
                } )
            } )
        );
    } );

    it( 'should parse tool calls correctly from model response', async () => 
    {
        const mockResponseData = 
            {
                choices : 
                    [
                        {
                            message : 
                                {
                                    role    : 'assistant',
                                    content : null,
                                    tool_calls : 
                                        [
                                            {
                                                id   : 'call_abc123',
                                                type : 'function',
                                                function : 
                                                    {
                                                        name      : 'get_weather',
                                                        arguments : '{"city":"Prague"}'
                                                    }
                                            }
                                        ]
                                },
                            finish_reason : 'tool_calls'
                        }
                    ]
            };

        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => {return mockResponseData;}
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        const res = await adapter.generate( {
            messages : [ { role : 'user', content : 'Weather in Prague?' } ]
        } );

        expect( res.finishReason ).toBe( 'tool_calls' );
        expect( res.toolCalls ).toHaveLength( 1 );
        expect( res.toolCalls![0] ).toEqual( {
            id        : 'call_abc123',
            name      : 'get_weather',
            arguments : { city : 'Prague' }
        } );
    } );

    it( 'should handle rate limit 429 error and throw RateLimitError', async () => 
    {
        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok         : false,
            status     : 429,
            statusText : 'Too Many Requests',
            headers    : new Headers( { 'retry-after' : '10' } ),
            text       : async () => {return JSON.stringify( { error : { message : 'Quota exceeded' } } );}
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        await expect( adapter.generate( {
            messages : [ { role : 'user', content : 'test' } ],
            retry    : false
        } ) ).rejects.toThrow( RateLimitError );
    } );

    it( 'should handle provider 500 error and throw ProviderError', async () => 
    {
        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok         : false,
            status     : 500,
            statusText : 'Internal Server Error',
            headers    : new Headers(),
            text       : async () => {return JSON.stringify( { error : { message : 'Internal server failure' } } );}
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        await expect( adapter.generate( {
            messages : [ { role : 'user', content : 'test' } ],
            retry    : false
        } ) ).rejects.toThrow( ProviderError );
    } );

    it( 'should stream SSE chunks with content deltas and tool deltas', async () => 
    {
        const chunk1 = 'data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n';
        const chunk2 = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search","arguments":"{\\"q\\""}},{"index":1,"id":"call_2","function":{"name":"lookup","arguments":"{\\"id\\""}}]},"finish_reason":null}]}\n\n';
        const chunk2b = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"cats\\"}"}},{"index":1,"function":{"arguments":":7}"}}]},"finish_reason":null}]}\n\n';
        const chunk3 = 'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n';
        const chunkDone = 'data: [DONE]\n\n';

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>( {
            start( controller )
            {
                controller.enqueue( encoder.encode( chunk1 + chunk2 + chunk2b + chunk3 + chunkDone ) );
                controller.close();
            }
        } );

        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok     : true,
            status : 200,
            body   : stream
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        const chunks = [];

        for await ( const chunk of adapter.stream( { messages : [ { role : 'user', content : 'Hi' } ] } ) )
        {
            chunks.push( chunk );
        }

        expect( chunks ).toHaveLength( 7 );
        expect( chunks[0].deltaContent ).toBe( 'Hello' );
        expect( chunks[1].deltaToolCall ).toEqual( {
            index     : 0,
            id        : 'call_1',
            name      : 'search',
            arguments : '{"q"'
        } );
        expect( chunks[2].deltaToolCall ).toEqual( {
            index     : 1,
            id        : 'call_2',
            name      : 'lookup',
            arguments : '{"id"'
        } );
        expect( chunks[5].finishReason ).toBe( 'stop' );
        expect( chunks[5].usage?.totalTokens ).toBe( 15 );
        expect( chunks[6].toolCalls ).toEqual( [
            { id : 'call_1', name : 'search', arguments : { q : 'cats' } },
            { id : 'call_2', name : 'lookup', arguments : { id : 7 } }
        ] );
    } );

    it( 'throws when the stream ends without [DONE] (AE14)', async () => 
    {
        const chunk1 = 'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n';
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>( {
            start( controller )
            {
                controller.enqueue( encoder.encode( chunk1 ) );
                controller.close();
            }
        } );

        vi.mocked( fetch ).mockResolvedValue( partialResponse( {
            ok     : true,
            status : 200,
            body   : stream
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider : 'openai',
            model    : 'gpt-4o',
            apiKey   : 'sk-mock-key'
        } );

        await expect( ( async () => 
        {
            for await ( const _chunk of adapter.stream( { messages : [ { role : 'user', content : 'Hi' } ] } ) )
            {
                // consume
            }
        } )() ).rejects.toThrow( /without \[DONE\]/ );
    } );

    it( 'uses max_completion_tokens for o-series, gpt-5, and gpt-6 models and max_tokens otherwise', async () => 
    {
        const mockOk = (): Response => partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => ( { choices : [ { message : { content : 'ok' }, finish_reason : 'stop' } ] } )
        } );

        vi.mocked( fetch ).mockImplementation( async () => mockOk() );

        for( const model of [ 'o3-mini', 'gpt-5', 'gpt-6-luna' ] )
        {
            const adapter = new OpenAIProviderAdapter( { provider : 'openai', model, apiKey : 'k' } );

            await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ], maxTokens : 123 } );

            const body = JSON.parse( ( vi.mocked( fetch ).mock.calls.at( -1 )![1] as RequestInit ).body as string );

            expect( body.max_completion_tokens, model ).toBe( 123 );
            expect( body.max_tokens, model ).toBeUndefined();
        }

        const gpt4o = new OpenAIProviderAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'k' } );

        await gpt4o.generate( { messages : [ { role : 'user', content : 'hi' } ], maxTokens : 45 } );
        const gpt4oBody = JSON.parse( ( vi.mocked( fetch ).mock.calls.at( -1 )![1] as RequestInit ).body as string );

        expect( gpt4oBody.max_tokens ).toBe( 45 );
        expect( gpt4oBody.max_completion_tokens ).toBeUndefined();
    } );

    it( 'keeps max_tokens and disables requestCacheControl/reasoningEffort on OpenAI-compatible subclasses', async () => 
    {
        vi.mocked( fetch ).mockImplementation( async () => partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => ( { choices : [ { message : { content : 'ok' }, finish_reason : 'stop' } ] } )
        } ) );

        const subclasses = [
            new DeepSeekProviderAdapter( { provider : 'deepseek', model : 'gpt-5-alias', apiKey : 'k' } ),
            new GroqProviderAdapter( { provider : 'groq', model : 'o4-alias', apiKey : 'k' } ),
            new MistralProviderAdapter( { provider : 'mistral', model : 'gpt-6-alias', apiKey : 'k' } )
        ];

        for( const adapter of subclasses )
        {
            expect( adapter.capabilities.requestCacheControl, adapter.provider ).toBe( false );
            expect( adapter.capabilities.reasoningEffort, adapter.provider ).toBe( false );

            await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ], maxTokens : 32 } );
            const body = JSON.parse( ( vi.mocked( fetch ).mock.calls.at( -1 )![1] as RequestInit ).body as string );

            expect( body.max_tokens, adapter.provider ).toBe( 32 );
            expect( body.max_completion_tokens, adapter.provider ).toBeUndefined();

            await expect( adapter.generate( {
                messages    : [ { role : 'user', content : 'hi' } ],
                promptCache : { retention : '24h' }
            } ) ).rejects.toBeInstanceOf( CapabilityError );

            await expect( adapter.generate( {
                messages        : [ { role : 'user', content : 'hi' } ],
                reasoningEffort : 'high'
            } ) ).rejects.toBeInstanceOf( CapabilityError );
        }
    } );

    it( 'forwards promptCache key/retention, reasoningEffort, and store, and omits reasoning_effort when off', async () => 
    {
        vi.mocked( fetch ).mockImplementation( async () => partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => ( { choices : [ { message : { content : 'ok' }, finish_reason : 'stop' } ] } )
        } ) );

        const adapter = new OpenAIProviderAdapter( {
            provider        : 'openai',
            model           : 'gpt-5',
            apiKey          : 'k',
            promptCache     : { key : 'cfg-key', retention : '24h' },
            reasoningEffort : 'medium',
            store           : false
        } );

        await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ] } );
        const body1 = JSON.parse( ( vi.mocked( fetch ).mock.calls.at( -1 )![1] as RequestInit ).body as string );

        expect( body1.prompt_cache_key ).toBe( 'cfg-key' );
        expect( body1.prompt_cache_retention ).toBe( '24h' );
        expect( body1.reasoning_effort ).toBe( 'medium' );
        expect( body1.store ).toBe( false );

        await adapter.generate( {
            messages        : [ { role : 'user', content : 'hi' } ],
            promptCache     : { key : 'req-key', retention : '5m' },
            reasoningEffort : 'off',
            store           : true
        } );
        const body2 = JSON.parse( ( vi.mocked( fetch ).mock.calls.at( -1 )![1] as RequestInit ).body as string );

        expect( body2.prompt_cache_key ).toBe( 'req-key' );
        expect( body2.prompt_cache_retention ).toBe( '5m' );
        expect( body2.reasoning_effort ).toBeUndefined();
        expect( body2.store ).toBe( true );
    } );

    it( 'rejects promptCache mode off before fetch', async () => 
    {
        const adapter = new OpenAIProviderAdapter( { provider : 'openai', model : 'gpt-5', apiKey : 'k' } );

        await expect( adapter.generate( {
            messages    : [ { role : 'user', content : 'hi' } ],
            promptCache : 'off'
        } ) ).rejects.toBeInstanceOf( CapabilityError );

        await expect( adapter.generate( {
            messages    : [ { role : 'user', content : 'hi' } ],
            promptCache : { mode : 'off' }
        } ) ).rejects.toThrow( /mode 'off'/ );

        expect( fetch ).not.toHaveBeenCalled();
    } );

    it( 'parses cache_write_tokens, reportedCostUSD, and service_tier on generate and stream', async () => 
    {
        vi.mocked( fetch ).mockResolvedValueOnce( partialResponse( {
            ok     : true,
            status : 200,
            json   : async () => ( {
                model        : 'gpt-5',
                service_tier : 'priority',
                choices      : [ { message : { content : 'ok' }, finish_reason : 'stop' } ],
                usage        : {
                    prompt_tokens         : 100,
                    completion_tokens     : 20,
                    total_tokens          : 120,
                    cost                  : 0.0125,
                    prompt_tokens_details : { cached_tokens : 40, cache_write_tokens : 10 }
                }
            } )
        } ) );

        const adapter = new OpenAIProviderAdapter( { provider : 'openai', model : 'gpt-5', apiKey : 'k' } );
        const res = await adapter.generate( { messages : [ { role : 'user', content : 'hi' } ] } );

        expect( res.usage?.cachedPromptReadTokens ).toBe( 40 );
        expect( res.usage?.cachedPromptWriteTokens ).toBe( 10 );
        expect( res.usage?.reportedCostUSD ).toBe( 0.0125 );
        expect( res.usage?.serviceTier ).toBe( 'priority' );
        expect( res.usage?.promptTokensInclusiveOfCacheRead ).toBe( true );
        expect( res.usage?.promptTokensInclusiveOfCacheWrite ).toBe( true );

        const streamBody = [
            'data: {"model":"gpt-5","service_tier":"flex","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cost":-1,"prompt_tokens_details":{"cache_write_tokens":5}}}\n\n',
            'data: [DONE]\n\n'
        ].join( '' );
        const encoder = new TextEncoder();

        vi.mocked( fetch ).mockResolvedValueOnce( partialResponse( {
            ok     : true,
            status : 200,
            body   : new ReadableStream<Uint8Array>( {
                start( controller )
                {
                    controller.enqueue( encoder.encode( streamBody ) );
                    controller.close();
                }
            } )
        } ) );

        const chunks = [];

        for await ( const chunk of adapter.stream( { messages : [ { role : 'user', content : 'hi' } ] } ) )
        {
            chunks.push( chunk );
        }

        expect( chunks[0].usage?.serviceTier ).toBe( 'flex' );
        expect( chunks[0].usage?.cachedPromptWriteTokens ).toBe( 5 );
        expect( chunks[0].usage?.reportedCostUSD ).toBeUndefined();
    } );
} );
