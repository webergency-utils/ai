import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    AnthropicBatchAdapter,
    BatchRegistry,
    GeminiBatchAdapter,
    MeteredBatchModel,
    OpenAIBatchAdapter,
    createAnthropicBatchModel,
    createBatchModel,
    createGeminiBatchModel,
    createMeteredBatchModel,
    createOpenAIBatchModel,
    isTerminalBatchStatus,
    type BatchJob,
    type BatchProtocol,
    type BatchResultItem
} from '../../src/batch/index.js';
import { BudgetRefusedError, CancelledError, InvalidInputError, ProviderError, TimeoutError } from '../../src/core/error.js';
import { SpendTracker } from '../../src/spend/tracker.js';
import { chunkedStream, jsonResponse, streamResponse, textResponse } from '../helpers/http.js';

async function collect<T>( iterable: AsyncIterable<T> ): Promise<T[]>
{
    const items: T[] = [];

    for await ( const item of iterable )
    {
        items.push( item );
    }

    return items;
}

describe( 'BaseBatchAdapter wait() and NDJSON helpers', () =>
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

    it( 'identifies terminal batch statuses', () =>
    {
        expect( isTerminalBatchStatus( 'completed' ) ).toBe( true );
        expect( isTerminalBatchStatus( 'failed' ) ).toBe( true );
        expect( isTerminalBatchStatus( 'cancelled' ) ).toBe( true );
        expect( isTerminalBatchStatus( 'expired' ) ).toBe( true );
        expect( isTerminalBatchStatus( 'pending' ) ).toBe( false );
        expect( isTerminalBatchStatus( 'running' ) ).toBe( false );
    } );

    it( 'polls until terminal status and invokes onStatus', async () =>
    {
        // Arrange
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'validating' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'in_progress' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'completed', output_file_id : 'f1' } ) );
        const adapter = new OpenAIBatchAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test' } );
        const statuses: string[] = [];

        // Act
        const job = await adapter.wait( 'b1', {
            pollIntervalMs : 1,
            onStatus       : ( j ) => {statuses.push( j.status );}
        } );

        // Assert
        expect( job.status ).toBe( 'completed' );
        expect( statuses ).toEqual( [ 'pending', 'running', 'completed' ] );
    } );

    it( 'throws CancelledError when signal is aborted before or during wait()', async () =>
    {
        // Arrange
        const adapter = new OpenAIBatchAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test' } );
        const preAborted = new AbortController();
        preAborted.abort();

        // Assert pre-aborted
        await expect( adapter.wait( 'b1', { signal : preAborted.signal } ) ).rejects.toBeInstanceOf( CancelledError );

        // Abort during sleep
        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'in_progress' } ) );
        const midController = new AbortController();
        setTimeout( () => {midController.abort();}, 5 );

        await expect( adapter.wait( 'b1', { pollIntervalMs : 5_000, signal : midController.signal } ) ).rejects.toBeInstanceOf( CancelledError );
    } );

    it( 'throws TimeoutError when wait() exceeds timeoutMs', async () =>
    {
        // Arrange
        vi.mocked( fetch ).mockResolvedValue( jsonResponse( { id : 'b1', status : 'in_progress' } ) );
        const adapter = new OpenAIBatchAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test' } );

        // Act & Assert
        await expect( adapter.wait( 'b1', { pollIntervalMs : 50, timeoutMs : 15 } ) ).rejects.toBeInstanceOf( TimeoutError );
        await expect( adapter.wait( 'b1', { pollIntervalMs : 0, timeoutMs : 0 } ) ).rejects.toBeInstanceOf( TimeoutError );
    } );
} );

describe( 'OpenAIBatchAdapter', () =>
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

    it( 'validates non-empty submit and missing upload file id', async () =>
    {
        const adapter = new OpenAIBatchAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test' } );

        await expect( adapter.submit( [] ) ).rejects.toBeInstanceOf( InvalidInputError );

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {} ) );
        await expect( adapter.submit( [ { customId : '1', request : { messages : [ { role : 'user', content : 'hi' } ] } } ] ) )
            .rejects.toBeInstanceOf( ProviderError );
    } );

    it( 'submits JSONL via FormData /files and creates batch via /batches', async () =>
    {
        // Arrange
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'file-123' } ) )
            .mockResolvedValueOnce( jsonResponse( {
                id             : 'batch-1',
                status         : 'validating',
                created_at     : 1_700_000_000,
                request_counts : { total : 2, completed : 0, failed : 0 }
            } ) );
        const adapter = new OpenAIBatchAdapter( {
            provider      : 'openai',
            model         : 'gpt-5-mini',
            apiKey        : 'sk-test',
            baseUrl       : 'https://mock.openai/v1',
            temperature   : 0.2,
            topP          : 0.9,
            maxTokens     : 128,
            vendorOptions : { seed : 7 }
        } );

        // Act
        const job = await adapter.submit(
            [
                {
                    customId : 'req-1',
                    request :
                        {
                            systemPrompt : 'be brief',
                            messages :
                                [
                                    { role : 'user', name : 'alice', content : 'hi' },
                                    { role : 'assistant', content : '', toolCalls : [ { id : 'tc1', name : 'lookup', arguments : { q : 'x' } } ] },
                                    { role : 'tool', toolCallId : 'tc1', content : '{"ok":true}' },
                                    { role : 'user', content : 'look', attachments : [ { type : 'image', mimeType : 'image/png', url : 'https://example.com/a.png' } ] }
                                ],
                            tools      : [ { name : 'lookup', description : 'lookup fn', parameters : { type : 'object' } } ],
                            toolChoice : { name : 'lookup' },
                            rawOptions : { user : 'u1' }
                        }
                }
            ],
            { metadata : { tag : 'nightly' } }
        );

        // Assert
        expect( job.id ).toBe( 'batch-1' );
        expect( job.status ).toBe( 'pending' );
        expect( job.requestCounts ).toEqual( { total : 2, completed : 0, failed : 0 } );

        const [ uploadUrl, uploadInit ] = vi.mocked( fetch ).mock.calls[0];
        expect( uploadUrl ).toBe( 'https://mock.openai/v1/files' );
        const form = uploadInit?.body as FormData;
        expect( form.get( 'purpose' ) ).toBe( 'batch' );
        const fileText = await ( form.get( 'file' ) as Blob ).text();
        const line = JSON.parse( fileText );
        expect( line.custom_id ).toBe( 'req-1' );
        expect( line.url ).toBe( '/v1/chat/completions' );
        expect( line.body.max_completion_tokens ).toBe( 128 );
        expect( line.body.seed ).toBe( 7 );
        expect( line.body.user ).toBe( 'u1' );
        expect( line.body.tool_choice ).toEqual( { type : 'function', function : { name : 'lookup' } } );

        const [ batchUrl, batchInit ] = vi.mocked( fetch ).mock.calls[1];
        expect( batchUrl ).toBe( 'https://mock.openai/v1/batches' );
        expect( JSON.parse( batchInit?.body as string ) ).toEqual( {
            input_file_id     : 'file-123',
            endpoint          : '/v1/chat/completions',
            completion_window : '24h',
            metadata          : { tag : 'nightly' }
        } );
    } );

    it( 'maps statuses, parses chunked NDJSON results, error items, and cancels', async () =>
    {
        // Arrange
        const adapter = new OpenAIBatchAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test' } );
        const ndjson =
            [
                JSON.stringify( {
                    custom_id : 'ok-1',
                    response :
                        {
                            status_code : 200,
                            body :
                                {
                                    model        : 'gpt-4o-2024-08-06',
                                    service_tier : 'batch',
                                    choices :
                                        [
                                            {
                                                message :
                                                    {
                                                        content           : 'hi',
                                                        reasoning_content : 'thought',
                                                        tool_calls        : [ { id : 't1', type : 'function', function : { name : 'fn', arguments : '{"a":1}' } } ]
                                                    },
                                                finish_reason : 'tool_calls'
                                            }
                                        ],
                                    usage : { prompt_tokens : 10, completion_tokens : 5, total_tokens : 15, cost : 0.01 }
                                }
                        }
                } ),
                JSON.stringify( {
                    custom_id : 'err-1',
                    error     : { code : 'rate_limit', message : 'too many' }
                } ),
                JSON.stringify( {
                    custom_id : 'http-err',
                    response  : { status_code : 400, body : { error : { code : 'bad_req', message : 'invalid' } } }
                } ),
                JSON.stringify( {
                    custom_id : 'no-usage',
                    response  : { status_code : 200, body : { choices : [ { message : { content : 'x' }, finish_reason : 'length' } ] } }
                } )
            ].join( '\n' );

        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'completed', output_file_id : 'out-1', completed_at : 1_700_000_100 } ) )
            .mockResolvedValueOnce( streamResponse( chunkedStream( ndjson, [ 15, 120, 240 ] ), { contentType : 'application/jsonl' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b1', status : 'cancelled' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b2', status : 'failed' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b3', status : 'expired' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b4', status : 'unknown_state' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b5', status : 'completed' } ) );

        // Act
        const items = await collect( adapter.results( 'b1' ) );
        const cancelled = await adapter.cancel( 'b1' );
        const failed = await adapter.status( 'b2' );
        const expired = await adapter.status( 'b3' );
        const unknown = await adapter.status( 'b4' );

        // Assert
        expect( items ).toHaveLength( 4 );
        expect( items[0].response?.content ).toBe( 'hi' );
        expect( items[0].response?.reasoningContent ).toBe( 'thought' );
        expect( items[0].response?.finishReason ).toBe( 'tool_calls' );
        expect( items[0].response?.usage?.reportedCostUSD ).toBe( 0.01 );
        expect( items[0].response?.usage?.serviceTier ).toBe( 'batch' );
        expect( items[0].response?.usage?.promptTokensInclusiveOfCacheRead ).toBe( true );
        expect( items[1].error?.code ).toBe( 'rate_limit' );
        expect( items[2].error?.code ).toBe( 'bad_req' );
        expect( items[3].response?.usageMissing ).toBe( true );
        expect( items[3].response?.finishReason ).toBe( 'length' );
        expect( cancelled.status ).toBe( 'cancelled' );
        expect( failed.status ).toBe( 'failed' );
        expect( expired.status ).toBe( 'expired' );
        expect( unknown.status ).toBe( 'running' );

        await expect( collect( adapter.results( 'b5' ) ) ).rejects.toBeInstanceOf( ProviderError );

        // Invalid NDJSON line throws ProviderError
        vi.mocked( fetch ).mockResolvedValueOnce( textResponse( '{not json' ) );
        await expect( collect( adapter.results( { id : 'b1', provider : 'openai', model : 'gpt-4o', status : 'completed', outputFileId : 'out-1' } ) ) )
            .rejects.toBeInstanceOf( ProviderError );

        // Null body throws ProviderError
        vi.mocked( fetch ).mockResolvedValueOnce( new Response( null, { status : 200 } ) );
        await expect( collect( adapter.results( { id : 'b1', provider : 'openai', model : 'gpt-4o', status : 'completed', outputFileId : 'out-1' } ) ) )
            .rejects.toBeInstanceOf( ProviderError );
    } );

    it( 'covers non-reasoning max_tokens, string toolChoice, fallback finish reasons, and factory', async () =>
    {
        const adapter = createOpenAIBatchModel( { provider : 'openai', model : 'gpt-4o', apiKey : 'sk-test', maxTokens : 64 } );
        expect( adapter ).toBeInstanceOf( OpenAIBatchAdapter );

        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'f-2' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'b-2', status : 'in_progress' } ) );

        await adapter.submit( [
            {
                customId : 'c1',
                request  : { messages : [ { role : 'user', content : 'hi' } ], toolChoice : 'auto' }
            }
        ] );

        const form = vi.mocked( fetch ).mock.calls[0][1]?.body as FormData;
        const parsedLine = JSON.parse( await ( form.get( 'file' ) as Blob ).text() );
        expect( parsedLine.body.max_tokens ).toBe( 64 );
        expect( parsedLine.body.tool_choice ).toBe( 'auto' );

        const ndjson =
            [
                JSON.stringify( {
                    custom_id : 's1',
                    response :
                        {
                            status_code : 200,
                            body :
                                {
                                    choices : [ { message : { content : 'a', reasoning : 'r' }, finish_reason : 'stop' } ],
                                    usage   : { prompt_tokens : 4, completion_tokens : 2 }
                                }
                        }
                } ),
                JSON.stringify( {
                    custom_id : 's2',
                    response :
                        {
                            status_code : 200,
                            body        : { choices : [ { message : { content : 'b' }, finish_reason : 'content_filter' } ] }
                        }
                } ),
                JSON.stringify( {
                    custom_id : 's3',
                    response :
                        {
                            status_code : 200,
                            body        : { choices : [ { message : {}, finish_reason : 'weird' } ] }
                        }
                } ),
                JSON.stringify( { custom_id : 'e1', error : {} } ),
                JSON.stringify( { custom_id : 'e2', response : { status_code : 500, body : {} } } ),
                JSON.stringify( { custom_id : 'e3' } )
            ].join( '\n' );

        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { id : 'b-2', status : 'completed', output_file_id : 'f-2' } ) )
            .mockResolvedValueOnce( streamResponse( chunkedStream( ndjson + '\n', [ 20 ] ), { contentType : 'application/jsonl' } ) );

        const out = await collect( adapter.results( { id : 'b-2', provider : 'openai', model : 'gpt-4o', status : 'completed' } ) );
        expect( out[0].response?.finishReason ).toBe( 'stop' );
        expect( out[0].response?.reasoningContent ).toBe( 'r' );
        expect( out[0].response?.usage?.totalTokens ).toBe( 6 );
        expect( out[1].response?.finishReason ).toBe( 'content_filter' );
        expect( out[2].response?.finishReason ).toBe( 'other' );
        expect( out[3].error?.message ).toBe( 'Batch request failed' );
        expect( out[4].error?.message ).toBe( 'HTTP 500' );
        expect( out[4].error?.code ).toBe( 500 );
        expect( out[5].error?.message ).toBe( 'HTTP 500' );
    } );
} );

describe( 'AnthropicBatchAdapter', () =>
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

    it( 'submits, checks status, streams results_url JSONL, and cancels', async () =>
    {
        // Arrange
        const ndjson =
            [
                JSON.stringify( {
                    custom_id : 'a-1',
                    result :
                        {
                            type : 'succeeded',
                            message :
                                {
                                    model       : 'claude-sonnet-4-5',
                                    stop_reason : 'end_turn',
                                    content :
                                        [
                                            { type : 'thinking', thinking : 'plan' },
                                            { type : 'text', text : 'answer' },
                                            { type : 'tool_use', id : 'u1', name : 'fn', input : { k : 'v' } }
                                        ],
                                    usage : { input_tokens : 20, output_tokens : 10, cache_read_input_tokens : 5, cache_creation_input_tokens : 3 }
                                }
                        }
                } ),
                JSON.stringify( {
                    custom_id : 'a-2',
                    result    : { type : 'errored', error : { error : { type : 'invalid_request_error', message : 'bad' } } }
                } ),
                JSON.stringify( {
                    custom_id : 'a-3',
                    result    : { type : 'canceled' }
                } )
            ].join( '\n' );

        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                id                : 'msgbatch_1',
                processing_status : 'in_progress',
                request_counts    : { processing : 2, succeeded : 0, errored : 0, canceled : 0, expired : 0 }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                id                : 'msgbatch_1',
                processing_status : 'ended',
                results_url       : 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results',
                request_counts    : { processing : 0, succeeded : 1, errored : 1, canceled : 1, expired : 0 }
            } ) )
            .mockResolvedValueOnce( textResponse( ndjson ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'msgbatch_1', processing_status : 'canceling' } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'msgbatch_2', processing_status : 'ended', request_counts : { expired : 2 } } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'msgbatch_3', processing_status : 'ended', request_counts : { canceled : 1 } } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'msgbatch_4', processing_status : 'ended', request_counts : { errored : 1 } } ) )
            .mockResolvedValueOnce( jsonResponse( { id : 'msgbatch_5', processing_status : 'ended' } ) );

        const adapter = new AnthropicBatchAdapter( {
            provider    : 'anthropic',
            model       : 'claude-sonnet-4-5',
            apiKey      : 'sk-ant',
            temperature : 0.3,
            topP        : 0.8
        } );

        // Empty submit throws
        await expect( adapter.submit( [] ) ).rejects.toBeInstanceOf( InvalidInputError );

        // Act
        const submitted = await adapter.submit( [
            {
                customId : 'a-1',
                request :
                    {
                        systemPrompt : 'sys',
                        messages :
                            [
                                { role : 'system', content : 'extra' },
                                { role : 'user', content : 'hi' },
                                { role : 'assistant', content : 'calling', toolCalls : [ { id : 'u1', name : 'fn', arguments : { a : 1 } } ] },
                                { role : 'tool', toolCallId : 'u1', content : 'ok' },
                                { role : 'user', content : 'img', attachments : [ { type : 'image', mimeType : 'image/png', url : 'https://example.com/a.png' } ] }
                            ],
                        tools : [ { name : 'fn', description : 'd', parameters : { type : 'object' } } ]
                    }
            }
        ] );
        const items = await collect( adapter.results( 'msgbatch_1' ) );
        const cancelled = await adapter.cancel( 'msgbatch_1' );
        const expired = await adapter.status( 'msgbatch_2' );
        const endedCanceled = await adapter.status( 'msgbatch_3' );
        const failed = await adapter.status( 'msgbatch_4' );

        // Assert
        expect( submitted.status ).toBe( 'running' );
        expect( items ).toHaveLength( 3 );
        expect( items[0].response?.content ).toBe( 'answer' );
        expect( items[0].response?.reasoningContent ).toBe( 'plan' );
        expect( items[0].response?.finishReason ).toBe( 'stop' );
        expect( items[0].response?.toolCalls?.[0].name ).toBe( 'fn' );
        expect( items[0].response?.usage?.promptTokensInclusiveOfCacheRead ).toBe( false );
        expect( items[1].error ).toMatchObject( { code : 'invalid_request_error', message : 'bad' } );
        expect( items[2].error?.code ).toBe( 'canceled' );
        expect( cancelled.status ).toBe( 'cancelled' );
        expect( expired.status ).toBe( 'expired' );
        expect( endedCanceled.status ).toBe( 'cancelled' );
        expect( failed.status ).toBe( 'failed' );
        await expect( collect( adapter.results( 'msgbatch_5' ) ) ).rejects.toBeInstanceOf( ProviderError );
    } );

    it( 'covers vendorOptions/rawOptions, finish reasons, missing usage, direct resultsUrl, and factory', async () =>
    {
        const adapter = createAnthropicBatchModel( {
            provider      : 'anthropic',
            model         : 'claude-sonnet-4-5',
            apiKey        : 'sk-ant',
            vendorOptions : { metadata : { a : '1' } }
        } );
        expect( adapter ).toBeInstanceOf( AnthropicBatchAdapter );

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( {
            id                : 'mb-x',
            processing_status : 'ended',
            ended_at          : '2026-01-01T00:00:00Z'
        } ) );
        const sub = await adapter.submit( [
            { customId : '1', request : { messages : [ { role : 'user', content : 'hi' } ], rawOptions : { stop_sequences : [ 'END' ] } } }
        ] );
        expect( sub.completedAt ).toBe( '2026-01-01T00:00:00Z' );
        const sent = JSON.parse( vi.mocked( fetch ).mock.calls[0][1]?.body as string );
        expect( sent.requests[0].params.metadata ).toEqual( { a : '1' } );
        expect( sent.requests[0].params.stop_sequences ).toEqual( [ 'END' ] );

        const ndjson =
            [
                JSON.stringify( { custom_id : 'u1', result : { type : 'succeeded', message : { stop_reason : 'tool_use', content : [] } } } ),
                JSON.stringify( { custom_id : 'u2', result : { type : 'succeeded', message : { stop_reason : 'max_tokens', content : [] } } } ),
                JSON.stringify( { custom_id : 'u3', result : { type : 'succeeded', message : { stop_reason : 'other_reason', content : [] } } } ),
                JSON.stringify( { custom_id : 'u4' } )
            ].join( '\n' );

        vi.mocked( fetch ).mockResolvedValueOnce( textResponse( ndjson ) );
        const items = await collect( adapter.results( {
            id         : 'mb-x',
            provider   : 'anthropic',
            model      : 'claude-sonnet-4-5',
            status     : 'completed',
            resultsUrl : 'https://api.anthropic.com/v1/messages/batches/mb-x/results'
        } ) );
        expect( items[0].response?.finishReason ).toBe( 'tool_calls' );
        expect( items[0].response?.usageMissing ).toBe( true );
        expect( items[1].response?.finishReason ).toBe( 'length' );
        expect( items[2].response?.finishReason ).toBe( 'other' );
        expect( items[3].error?.message ).toContain( 'unknown' );
    } );
} );

describe( 'GeminiBatchAdapter', () =>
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

    it( 'submits inline requests, checks status, yields inlinedResponses, and cancels', async () =>
    {
        // Arrange
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                name     : 'batches/123',
                metadata : { state : 'JOB_STATE_PENDING', batchStats : { requestCount : '2', successfulRequestCount : '0', failedRequestCount : '0' } }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                name     : 'batches/123',
                done     : true,
                metadata : { state : 'JOB_STATE_SUCCEEDED' },
                response :
                    {
                        inlinedResponses :
                            {
                                inlinedResponses :
                                    [
                                        {
                                            metadata : { key : 'g-1' },
                                            response :
                                                {
                                                    modelVersion : 'gemini-2.5-flash',
                                                    candidates :
                                                        [
                                                            {
                                                                content :
                                                                    {
                                                                        parts :
                                                                            [
                                                                                { thought : true, text : 'thinking' },
                                                                                { text : 'hello gemini' },
                                                                                { functionCall : { name : 'calc', args : { x : 2 } } }
                                                                            ]
                                                                    },
                                                                finishReason : 'STOP'
                                                            }
                                                        ],
                                                    usageMetadata :
                                                        {
                                                            promptTokenCount        : 30,
                                                            candidatesTokenCount    : 12,
                                                            totalTokenCount         : 42,
                                                            cachedContentTokenCount : 10,
                                                            thoughtsTokenCount      : 5,
                                                            serviceTier             : 'batch'
                                                        }
                                                }
                                        },
                                        {
                                            metadata : { key : 'g-2' },
                                            error    : { code : 400, message : 'bad item' }
                                        }
                                    ]
                            }
                    }
            } ) )
            .mockResolvedValueOnce( new Response( '', { status : 200 } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'batches/err', done : true, error : { message : 'failed' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'batches/exp', done : true, metadata : { state : 'JOB_STATE_EXPIRED' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'batches/can', done : true, metadata : { state : 'JOB_STATE_CANCELLED' } } ) );

        const adapter = new GeminiBatchAdapter( {
            provider    : 'gemini',
            model       : 'gemini-2.5-flash',
            apiKey      : 'g-key',
            temperature : 0.1,
            topP        : 0.9,
            maxTokens   : 256
        } );

        // Empty submit throws
        await expect( adapter.submit( [] ) ).rejects.toBeInstanceOf( InvalidInputError );

        // Act
        const submitted = await adapter.submit(
            [
                {
                    customId : 'g-1',
                    request :
                        {
                            systemPrompt : 'sys',
                            messages :
                                [
                                    { role : 'system', content : 'extra' },
                                    { role : 'user', content : 'hi' },
                                    { role : 'tool', name : 'calc', content : '4' },
                                    { role : 'assistant', content : 'done' }
                                ],
                            tools : [ { name : 'calc', description : 'math', parameters : { type : 'object' } } ]
                        }
                }
            ],
            { metadata : { displayName : 'test-batch' } }
        );
        const items = await collect( adapter.results( 'batches/123' ) );
        const cancelled = await adapter.cancel( 'batches/123' );
        const failed = await adapter.status( 'batches/err' );
        const expired = await adapter.status( 'batches/exp' );
        const doneCancelled = await adapter.status( 'batches/can' );

        // Assert
        expect( submitted.id ).toBe( 'batches/123' );
        expect( submitted.status ).toBe( 'pending' );
        expect( submitted.requestCounts ).toEqual( { total : 2, completed : 0, failed : 0 } );

        const [ submitUrl, submitInit ] = vi.mocked( fetch ).mock.calls[0];
        expect( submitUrl ).toContain( '/models/gemini-2.5-flash:batchGenerateContent' );
        const sent = JSON.parse( submitInit?.body as string );
        expect( sent.batch.inputConfig.requests.requests ).toHaveLength( 1 );
        expect( sent.batch.displayName ).toBe( 'test-batch' );

        expect( items ).toHaveLength( 2 );
        expect( items[0].customId ).toBe( 'g-1' );
        expect( items[0].response?.content ).toBe( 'hello gemini' );
        expect( items[0].response?.reasoningContent ).toBe( 'thinking' );
        expect( items[0].response?.toolCalls?.[0].name ).toBe( 'calc' );
        expect( items[0].response?.usage?.promptTokensInclusiveOfCacheRead ).toBe( true );
        expect( items[0].response?.usage?.reasoningTokens ).toBe( 5 );
        expect( items[1].error ).toMatchObject( { code : 400, message : 'bad item' } );

        expect( cancelled.status ).toBe( 'cancelled' );
        expect( failed.status ).toBe( 'failed' );
        expect( expired.status ).toBe( 'expired' );
        expect( doneCancelled.status ).toBe( 'cancelled' );
    } );

    it( 'covers all status variants, flat/metadata inlinedResponses, finish reasons, attachments, and factory', async () =>
    {
        const adapter = createGeminiBatchModel( {
            provider      : 'gemini',
            model         : 'gemini-2.5-flash',
            apiKey        : 'g-key',
            vendorOptions : { safetySettings : [] }
        } );
        expect( adapter ).toBeInstanceOf( GeminiBatchAdapter );

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( { name : 'batches/v', metadata : { state : 'JOB_STATE_QUEUED' } } ) );
        await adapter.submit( [
            {
                customId : 'a',
                request :
                    {
                        messages :
                            [
                                { role : 'user', content : 'img', attachments : [ { type : 'image', mimeType : 'image/png', data : 'AAAA' } ] },
                                { role : 'tool', toolCallId : 'tc-1', content : 'res' }
                            ],
                        rawOptions : { cachedContent : 'c1' }
                    }
            }
        ] );
        const sent = JSON.parse( vi.mocked( fetch ).mock.calls[0][1]?.body as string );
        expect( sent.batch.inputConfig.requests.requests[0].request.safetySettings ).toEqual( [] );
        expect( sent.batch.inputConfig.requests.requests[0].request.cachedContent ).toBe( 'c1' );

        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( { name : 'b1', metadata : { state : 'JOB_STATE_SUCCEEDED' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'b2', metadata : { state : 'JOB_STATE_FAILED' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'b3', metadata : { state : 'JOB_STATE_CANCELLED' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'b4', metadata : { state : 'JOB_STATE_EXPIRED' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'b5', metadata : { state : 'JOB_STATE_OTHER' } } ) )
            .mockResolvedValueOnce( jsonResponse( { name : 'b6', done : true, metadata : { state : 'JOB_STATE_SUCCEEDED' } } ) );

        expect( ( await adapter.status( 'b1' ) ).status ).toBe( 'completed' );
        expect( ( await adapter.status( 'b2' ) ).status ).toBe( 'failed' );
        expect( ( await adapter.status( 'b3' ) ).status ).toBe( 'cancelled' );
        expect( ( await adapter.status( 'b4' ) ).status ).toBe( 'expired' );
        expect( ( await adapter.status( 'b5' ) ).status ).toBe( 'running' );
        expect( ( await adapter.cancel( 'b6' ) ).status ).toBe( 'completed' );

        // Flat array inlinedResponses directly on job.raw
        const flatJob: BatchJob =
            {
                id       : 'b-flat',
                provider : 'gemini',
                model    : 'gemini-2.5-flash',
                status   : 'completed',
                raw :
                    {
                        response :
                            {
                                inlinedResponses :
                                    [
                                        { response : { candidates : [ { finishReason : 'MAX_TOKENS', content : { parts : [] } } ], usageMetadata : { promptTokenCount : 3, candidatesTokenCount : 4, cacheCreationTokenCount : 1 } } },
                                        { response : { candidates : [ { finishReason : 'SAFETY', content : { parts : [] } } ] } },
                                        { response : { candidates : [ { finishReason : 'OTHER', content : { parts : [] } } ] } },
                                        { error : {} }
                                    ]
                            }
                    }
            };
        const flatItems = await collect( adapter.results( flatJob ) );
        expect( flatItems ).toHaveLength( 4 );
        expect( flatItems[0].customId ).toBe( '0' );
        expect( flatItems[0].response?.finishReason ).toBe( 'length' );
        expect( flatItems[0].response?.usage?.totalTokens ).toBe( 7 );
        expect( flatItems[0].response?.usage?.cachedPromptWriteTokens ).toBe( 1 );
        expect( flatItems[1].response?.finishReason ).toBe( 'content_filter' );
        expect( flatItems[1].response?.usageMissing ).toBe( true );
        expect( flatItems[2].response?.finishReason ).toBe( 'other' );
        expect( flatItems[3].error?.message ).toBe( 'Gemini batch item failed' );

        // metadata.output.inlinedResponses path
        const metaJob: BatchJob =
            {
                id       : 'b-meta',
                provider : 'gemini',
                model    : 'gemini-2.5-flash',
                status   : 'completed',
                raw :
                    {
                        metadata :
                            {
                                output : { inlinedResponses : { inlinedResponses : [ { metadata : { key : 'mk' }, response : { candidates : [ { content : { parts : [ { text : 'ok' } ] } } ] } } ] } }
                            }
                    }
            };
        const metaItems = await collect( adapter.results( metaJob ) );
        expect( metaItems[0].customId ).toBe( 'mk' );
        expect( metaItems[0].response?.content ).toBe( 'ok' );
    } );
} );

describe( 'MeteredBatchModel and BatchRegistry', () =>
{
    it( 'preflights submit, applies 0.5x batch discount, registers redirect, and records missing-usage gap', async () =>
    {
        // Arrange
        const tracker = new SpendTracker( { categoryBudgets : { model : 0.05 } } );
        const warnings: string[] = [];
        tracker.on( 'warning', ( e ) => {warnings.push( e.code );} );

        const mockJob: BatchJob = { id : 'j1', provider : 'openai', model : 'gpt-6.2-sol', status : 'completed' };
        const resultItems: BatchResultItem[] =
            [
                {
                    customId : 'item-1',
                    response :
                        {
                            content      : 'ok',
                            role         : 'assistant',
                            model        : 'gpt-6.2-sol-2026-01-01',
                            finishReason : 'stop',
                            usage        : { promptTokens : 100_000, completionTokens : 0, totalTokens : 100_000 },
                            raw          : {}
                        }
                },
                {
                    customId : 'item-2',
                    response :
                        {
                            content      : 'no usage',
                            role         : 'assistant',
                            usageMissing : true,
                            finishReason : 'stop',
                            raw          : {}
                        }
                },
                {
                    customId : 'item-3',
                    error    : { message : 'failed item' }
                }
            ];

        const inner: BatchProtocol =
            {
                provider : 'openai',
                model    : 'gpt-6.2-sol',
                submit   : vi.fn( async () => {return mockJob;} ),
                status   : vi.fn( async () => {return mockJob;} ),
                cancel   : vi.fn( async () => {return { ...mockJob, status : 'cancelled' as const };} ),
                wait     : vi.fn( async () => {return mockJob;} ),
                results  : async function* ()
                {
                    for( const item of resultItems )
                    {
                        yield item;
                    }
                }
            };

        // Act
        const metered = createMeteredBatchModel( inner, { tracker } );
        expect( metered ).toBeInstanceOf( MeteredBatchModel );
        expect( metered.inner ).toBe( inner );

        const submitted = await metered.submit( [ { customId : 'item-1', request : { messages : [ { role : 'user', content : 'hi' } ] } } ] );
        expect( submitted.id ).toBe( 'j1' );
        expect( ( await metered.status( 'j1' ) ).id ).toBe( 'j1' );
        expect( ( await metered.cancel( 'j1' ) ).status ).toBe( 'cancelled' );
        expect( ( await metered.wait( 'j1' ) ).id ).toBe( 'j1' );

        const out = await collect( metered.results( 'j1' ) );

        // Assert - gpt-6.2-sol base tier (<= 272k) is $2.00 / 1M -> $0.20 standard, 0.5x batch => $0.10
        expect( out ).toHaveLength( 3 );
        expect( tracker.records ).toHaveLength( 1 );
        expect( tracker.records[0].totalCost ).toBeCloseTo( 0.1, 5 );
        expect( warnings ).toContain( 'spend_gap' );

        // Next submit is refused because budget ($0.05) is exhausted ($0.10 spent)
        await expect( metered.submit( [ { customId : 'item-4', request : { messages : [ { role : 'user', content : 'hi' } ] } } ] ) )
            .rejects.toBeInstanceOf( BudgetRefusedError );
    } );

    it( 'registers, caches, resolves, and rejects unknown providers in BatchRegistry', () =>
    {
        const registry = new BatchRegistry();

        expect( registry.has( 'openai' ) ).toBe( true );
        expect( registry.has( 'anthropic' ) ).toBe( true );
        expect( registry.has( 'gemini' ) ).toBe( true );
        expect( registry.has( 'nope' ) ).toBe( false );

        const a = registry.create( { provider : 'openai', model : 'gpt-4o' } );
        const b = registry.create( { provider : 'openai', model : 'gpt-4o' } );
        expect( a ).toBe( b );

        registry.clearCache();
        const c = registry.create( { provider : 'openai', model : 'gpt-4o' } );
        expect( c ).not.toBe( a );

        expect( () => {return registry.create( { provider : 'nope', model : 'x' } );} ).toThrow( ProviderError );

        const fromDefault = createBatchModel( { provider : 'anthropic', model : 'claude-sonnet-4-5' } );
        expect( fromDefault.provider ).toBe( 'anthropic' );
    } );

    it( 'distinguishes nested vendorOptions keys in BatchRegistry cache', () =>
    {
        const registry = new BatchRegistry();
        const a = registry.create( { provider : 'openai', model : 'gpt-4o', vendorOptions : { a : 1, b : 2 } } );
        const b = registry.create( { provider : 'openai', model : 'gpt-4o', vendorOptions : { b : 2, a : 1 } } );
        const c = registry.create( { provider : 'openai', model : 'gpt-4o', vendorOptions : { a : 1, b : 3 } } );

        expect( a ).toBe( b );
        expect( a ).not.toBe( c );
    } );
} );
